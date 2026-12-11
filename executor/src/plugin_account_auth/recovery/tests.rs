//! Recovery claims must not replay provider operations or cross owners.
use super::super::transport::PluginAuthFuture;
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::Notify;

#[derive(Clone)]
struct Transport {
    claim: Value,
    claims: Arc<AtomicUsize>,
    requests: Arc<AtomicUsize>,
    request_payloads: Arc<Mutex<Vec<Value>>>,
    finishes: Arc<Mutex<Vec<Value>>>,
    blocked: bool,
    started: Arc<Notify>,
    pending: Option<Value>,
    pending_release: Arc<Notify>,
}

impl Transport {
    fn new(claim: Value) -> Self {
        Self {
            claim,
            claims: Arc::default(),
            requests: Arc::default(),
            request_payloads: Arc::default(),
            finishes: Arc::default(),
            blocked: false,
            started: Arc::default(),
            pending: None,
            pending_release: Arc::default(),
        }
    }
}

impl PluginAuthTransport for Transport {
    fn exchange<'a>(
        &'a self,
        operation: &'a str,
        payload: Value,
        _: Duration,
    ) -> PluginAuthFuture<'a> {
        assert_eq!(operation, "plugin.auth.recovery");
        Box::pin(async move {
            match payload["action"].as_str().unwrap() {
                "pending" => {
                    self.started.notify_one();
                    self.pending_release.notified().await;
                    Ok(self.pending.clone().expect("pending response"))
                }
                "request" => {
                    self.requests.fetch_add(1, Ordering::SeqCst);
                    self.request_payloads.lock().unwrap().push(payload);
                    self.started.notify_one();
                    if self.blocked {
                        std::future::pending::<()>().await;
                    }
                    Ok(json!({"success":true,"state":"pending"}))
                }
                "claim" => {
                    self.claims.fetch_add(1, Ordering::SeqCst);
                    self.started.notify_one();
                    if self.blocked {
                        std::future::pending::<()>().await;
                    }
                    Ok(self.claim.clone())
                }
                "finish" => {
                    self.finishes.lock().unwrap().push(payload);
                    Ok(json!({"success":true}))
                }
                _ => panic!("Unexpected source operation"),
            }
        })
    }
}

fn hint() -> Hint {
    Hint {
        installed_plugin_id: 42,
        connection_id: "a".repeat(64),
        request_id: "b".repeat(64),
    }
}

fn claimed() -> Value {
    json!({"success":true,"owns_claim":true,"installed_plugin_id":42,
        "connector_slug":"mail","account_id":"account-1", "connection_id":"a".repeat(64),
        "request_id":"b".repeat(64),"claim_id":"c".repeat(64),"migration_id":"d".repeat(64),
        "package":{"installed_plugin_id":42,"connector_slug":"mail",
            "checksum":format!("sha256:{}", "e".repeat(64)),
            "auth_definition":{"protocolVersion":1,"credentialType":"oauth2",
                "adapter":"auth.sh","exportMode":"exclusive"}}})
}

#[tokio::test(start_paused = true)]
async fn busy_recovery_resumes_on_release_without_reserving_foreground_or_source_capacity() {
    let logins = Arc::new(PendingLogins::default());
    let gate = logins.action_gate(0, 42).unwrap();
    let background = gate.lock().await;
    let permits = Semaphore::new(SOURCE_CONCURRENCY);
    let waiting = recovery_turn(&permits, &gate);
    tokio::pin!(waiting);
    assert!(futures_util::poll!(&mut waiting).is_pending());
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY);

    let foreground = gate.lock();
    tokio::pin!(foreground);
    assert!(futures_util::poll!(&mut foreground).is_pending());
    drop(background);
    assert!(futures_util::poll!(&mut waiting).is_pending());
    let foreground = foreground.await;
    let other_gate = logins.action_gate(0, 43).unwrap();
    let independent = recovery_turn(&permits, &other_gate).await.unwrap();
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY - 1);
    drop(independent);
    assert!(futures_util::poll!(&mut waiting).is_pending());
    drop(foreground);

    let recovered = tokio::time::timeout(Duration::from_secs(1), waiting)
        .await
        .expect("source recovery must resume from the gate release alone")
        .unwrap();
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY - 1);
    drop(recovered);
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY);

    let background = gate.lock().await;
    let mut cancelled_foreground = Box::pin(gate.lock());
    assert!(futures_util::poll!(&mut cancelled_foreground).is_pending());
    let mut waiting = Box::pin(recovery_turn(&permits, &gate));
    assert!(futures_util::poll!(&mut waiting).is_pending());
    drop(background);
    assert!(futures_util::poll!(&mut waiting).is_pending());
    drop(cancelled_foreground);
    let recovered = tokio::time::timeout(Duration::from_secs(1), waiting)
        .await
        .expect("cancelling a queued foreground login must wake source recovery")
        .unwrap();
    drop(recovered);
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY);
}

#[tokio::test(start_paused = true)]
async fn running_source_yields_to_foreground_and_cancelled_waiters_release_priority() {
    let logins = Arc::new(PendingLogins::default());
    let gate = logins.action_gate(0, 42).unwrap();
    let permits = Semaphore::new(SOURCE_CONCURRENCY);
    let (permit, installation) = recovery_turn(&permits, &gate).await.unwrap();
    let work = until_foreground(&gate, std::future::pending::<Result<(), AuthError>>());
    tokio::pin!(work);
    assert!(futures_util::poll!(&mut work).is_pending());

    let mut cancelled = Box::pin(gate.lock());
    assert!(futures_util::poll!(&mut cancelled).is_pending());
    let mut foreground = Box::pin(gate.lock());
    assert!(futures_util::poll!(&mut foreground).is_pending());
    drop(cancelled);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), work)
            .await
            .expect("a foreground login must interrupt an active background source"),
        Err(AuthError("plugin_auth_background_deferred"))
    );
    drop(installation);
    drop(permit);
    let foreground = tokio::time::timeout(Duration::from_secs(1), foreground)
        .await
        .expect("the foreground connector must acquire the released installation");
    drop(foreground);
    assert_eq!(permits.available_permits(), SOURCE_CONCURRENCY);

    let installation = gate.try_lock().unwrap();
    let mut cancelled = Box::pin(gate.lock());
    assert!(futures_util::poll!(&mut cancelled).is_pending());
    drop(installation);
    // The cancelled future may already own the mutex handoff permit.
    drop(cancelled);
    let mut priority = Box::pin(gate.foreground_requested());
    assert!(futures_util::poll!(&mut priority).is_pending());
    assert!(gate.try_lock().is_ok());
}

#[tokio::test]
async fn nonowner_claim_never_resolves_or_exports_a_source() {
    let transport = Transport::new(json!({"success":true,"owns_claim":false}));
    let home = tempfile::tempdir().unwrap();
    recover(transport.clone(), home.path(), None, &hint())
        .await
        .unwrap();
    assert_eq!(transport.claims.load(Ordering::SeqCst), 1);
    assert!(transport.finishes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn oauth_claim_needs_auth_without_invoking_or_detaching_provider() {
    let home = tempfile::tempdir().unwrap();
    let package_root = home
        .path()
        .join("workbench/shared/plugins")
        .join("e".repeat(64));
    std::fs::create_dir_all(package_root.join(".codex-plugin")).unwrap();
    let mut response = claimed();
    response["package"]["auth_definition"]
        .as_object_mut()
        .unwrap()
        .remove("exportMode");
    std::fs::write(
        package_root.join(".codex-plugin/plugin.json"),
        json!({"connectors":[{
        "slug":"mail","accountAuth":response["package"]["auth_definition"]}]})
        .to_string(),
    )
    .unwrap();
    // An accidental export would launch this unsupported body and fail the test.
    std::fs::write(package_root.join("auth.sh"), "exit 97\n").unwrap();
    let entry = json!({"installed_plugin_id":42,"managed":true,"enabled":true,
        "checksum":response["package"]["checksum"], "store_path":package_root});
    let transport = Transport::new(response);
    recover(transport.clone(), home.path(), Some(&entry), &hint())
        .await
        .unwrap();
    let finishes = transport.finishes.lock().unwrap();
    assert_eq!(finishes.len(), 1);
    assert_eq!(finishes[0]["state"], "needs_auth");
    assert_eq!(finishes[0]["reason"], "plugin_auth_reconnect_required");
}

#[tokio::test]
async fn duplicate_events_share_one_claim_and_owner_change_cancels_inflight_work() {
    let mut transport = Transport::new(claimed());
    transport.blocked = true;
    let home = tempfile::tempdir().unwrap();
    let logins = Arc::new(PendingLogins::default());
    let mut coordinator = Coordinator::new(logins.revision());
    for _ in 0..CAPACITY {
        coordinator.enqueue(
            transport.clone(),
            home.path(),
            None,
            logins.clone(),
            hint(),
            crate::services::capability_activation::inventory_revision(),
        );
    }
    tokio::time::timeout(Duration::from_secs(2), transport.started.notified())
        .await
        .unwrap();
    assert_eq!(coordinator.active.len(), 1);
    assert_eq!(transport.claims.load(Ordering::SeqCst), 1);
    logins.clear_owner();
    tokio::time::timeout(Duration::from_secs(2), coordinator.completed())
        .await
        .unwrap();
    assert!(coordinator.active.is_empty());
    assert!(transport.finishes.lock().unwrap().is_empty());
}

#[test]
fn transient_source_failure_remains_retryable_and_revocation_stays_terminal() {
    for code in [
        "plugin_auth_package_sync_required",
        "plugin_auth_invalid_package",
        "plugin_auth_definition_mismatch",
        "plugin_auth_plugin_not_found",
    ] {
        assert_eq!(failure_state(AuthError(code)), "pending");
    }
    assert_eq!(
        failure_state(AuthError("plugin_auth_provider_unavailable")),
        "pending"
    );
    assert_eq!(
        failure_state(AuthError("plugin_auth_transport_unavailable")),
        "pending"
    );
    assert_eq!(
        failure_state(AuthError("plugin_auth_source_missing")),
        "needs_auth"
    );
    assert_eq!(
        failure_state(AuthError("plugin_auth_revocation_pending")),
        "unavailable"
    );
}

#[tokio::test]
async fn a_temporarily_missing_package_retains_the_source_ticket_for_retry() {
    let transport = Transport::new(claimed());
    let home = tempfile::tempdir().unwrap();
    recover(transport.clone(), home.path(), None, &hint())
        .await
        .unwrap();
    let finishes = transport.finishes.lock().unwrap();
    assert_eq!(finishes.len(), 1);
    assert_eq!(finishes[0]["state"], "pending");
    assert_eq!(finishes[0]["request_id"], hint().request_id);
}

#[tokio::test]
async fn audit_resolves_the_inventory_after_the_pending_response_arrives() {
    let _activation = crate::services::capability_activation::activate().await;
    let home = tempfile::tempdir().unwrap();
    let root = home
        .path()
        .join("workbench/shared/plugins")
        .join("e".repeat(64));
    std::fs::create_dir_all(root.join(".codex-plugin")).unwrap();
    let mut claim = claimed();
    claim["package"]["auth_definition"]
        .as_object_mut()
        .unwrap()
        .remove("exportMode");
    std::fs::write(
        root.join(".codex-plugin/plugin.json"),
        json!({"connectors":[{"slug":"mail","accountAuth":claim["package"]["auth_definition"]}]})
            .to_string(),
    )
    .unwrap();
    let entry = json!({"installed_plugin_id":42,"managed":true,"enabled":true,
        "checksum":claim["package"]["checksum"],"store_path":root});
    std::fs::write(root.join("auth.sh"), "exit 97\n").unwrap();
    let mut transport = Transport::new(claim);
    transport.pending = Some(
        json!({"success":true,"requests":[{"installed_plugin_id":42,"connection_id":"a".repeat(64),"request_id":"b".repeat(64)}],"next_cursor":null}),
    );
    let logins = Arc::new(PendingLogins::default());
    let activation = crate::services::capability_activation::inventory_revision();
    let (updates, inventory) =
        tokio::sync::watch::channel(Some((logins.revision(), activation, HashMap::new().into())));
    let mut coordinator = Coordinator::new(logins.revision());
    let change = async {
        transport.started.notified().await;
        updates.send_replace(Some((
            logins.revision(),
            activation,
            HashMap::from([(42, entry)]).into(),
        )));
        transport.pending_release.notify_one();
    };
    let (result, _) = tokio::join!(
        coordinator.audit(transport.clone(), home.path(), &inventory, logins.clone()),
        change
    );
    result.unwrap();
    tokio::time::timeout(Duration::from_secs(2), coordinator.completed())
        .await
        .unwrap();
    assert_eq!(transport.finishes.lock().unwrap()[0]["state"], "needs_auth",
        "the newly installed OAuth package must be recognized instead of retrying a stale missing entry");
}

#[tokio::test]
async fn command_failure_coalesces_recovery_without_waiting_or_replaying_business() {
    let mut transport = Transport::new(Value::Null);
    transport.blocked = true;
    let home = tempfile::tempdir().unwrap();
    let request = ExecutionRequest {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        account_id: Some("account-1".into()),
        args: vec!["update".into()],
        working_directory: None,
    };
    request_after_failure(
        transport.clone(),
        home.path(),
        &request,
        AuthError("plugin_auth_provider_unavailable"),
        None,
    );
    assert_eq!(transport.requests.load(Ordering::SeqCst), 0);
    for _ in 0..CAPACITY {
        request_after_failure(
            transport.clone(),
            home.path(),
            &request,
            AuthError("plugin_auth_reconnect_required"),
            None,
        );
    }
    tokio::time::timeout(Duration::from_secs(2), transport.started.notified())
        .await
        .unwrap();
    assert_eq!(transport.requests.load(Ordering::SeqCst), 1);
    assert_eq!(transport.claims.load(Ordering::SeqCst), 0);
    assert!(transport.finishes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn run_auth_rejection_requests_used_generation_and_permission_failure_does_not_recover() {
    let mut transport = Transport::new(Value::Null);
    transport.blocked = true;
    let home = tempfile::tempdir().unwrap();
    let request = ExecutionRequest {
        installed_plugin_id: 42,
        connector_slug: "mail".into(),
        account_id: None,
        args: vec!["update".into()],
        working_directory: None,
    };
    let generation = super::super::gateway::ExecutionGeneration {
        connection_id: "f".repeat(64),
        credential_generation: 7,
    };
    request_after_failure(
        transport.clone(),
        home.path(),
        &request,
        AuthError("plugin_auth_permission_denied"),
        Some(&generation),
    );
    assert_eq!(transport.requests.load(Ordering::SeqCst), 0);
    request_after_failure(
        transport.clone(),
        home.path(),
        &request,
        AuthError("plugin_auth_reconnect_required"),
        Some(&generation),
    );
    tokio::time::timeout(Duration::from_secs(2), transport.started.notified())
        .await
        .unwrap();
    let payloads = transport.request_payloads.lock().unwrap();
    assert_eq!(payloads.len(), 1);
    assert_eq!(payloads[0]["connection_id"], generation.connection_id);
    assert_eq!(payloads[0]["credential_generation"], 7);
    assert!(
        payloads[0].get("args").is_none(),
        "Recovery never carries or replays the business command"
    );
}
