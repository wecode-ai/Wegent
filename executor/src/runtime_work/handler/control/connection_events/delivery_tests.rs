//! Busy conversations accept source input into the ordinary durable queue.
use super::super::tests::{context, seed, EnvGuard};
use super::*;

#[test]
fn repeated_event_reuses_guidance_receipt_after_the_conversation_is_idle() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            let mut link = seed(&handler, "caller");
            link.runtime_handle["executionRequest"]["user_id"] = json!(7);
            handler.store.upsert_task(link.clone());
            let key = "a".repeat(64);
            let event = json!({"id":"ci-terminal","topicId":"pr","at":chrono::Utc::now().to_rfc3339()});
            let subscription_id = handler.subscription_id("caller", "repeat");
            let pending = json!({
                "subscription_key":"repeat","task_id":"caller","device_id":"control-test-device",
                "session":session::binding(&link).unwrap(),"source":{"name":"Repository","enabledAfter":"2026-01-01T00:00:00Z"},
                "status":"pending","continuation":"Inspect the CI result","events":[event],
                "resource_event_keys":[key],"observation_id":"observation"
            });
            let mut original = pending.clone();
            original["subscription_key"] = json!("original");
            original["status"] = json!("delivered");
            original["operation_id"] = json!("original-operation");
            original["native_guidance"] = json!("accepted");
            let original_id = handler.subscription_id("caller", "original");
            handler.save_event_subscription(&original_id, &original).unwrap();
            handler.save_event_subscription(&subscription_id, &pending).unwrap();
            event_store::transact(&handler.event_subscription_path(), |state| {
                state["observations"]["observation"] = json!({
                    "source":pending["source"],"checkpoint":{},
                    "sequence":1,"events":[{"key":key,"sequence":1,"event":event}]
                });
                Ok(())
            }).unwrap();

            assert!(!handler.is_busy_local_task("caller"));
            handler.collect_conversation_subscription(&subscription_id, pending, None, &mut None).await.unwrap();

            let saved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &subscription_id),
                |state| Ok(state["operations"][&subscription_id].clone()),
            ).unwrap();
            let projected = public_subscription(&saved);
            assert_eq!(projected["status"], "delivered");
            assert_eq!(saved["reused_operation_id"], "original-operation");
            let admission_operation = super::super::execution::continuation_operation_id(
                "control-test-device", "caller", &format!("connection-event:{subscription_id}"),
            );
            assert_eq!(projected["operation_id"], admission_operation);
            let receipt = handler.control_get_operation(
                &context("caller"), &json!({"operation_id":admission_operation}),
            ).await.unwrap();
            assert_eq!(receipt["operation"]["delivery_status"], "accepted");
            assert_eq!(receipt["operation"]["result"]["commandId"], "original-operation");
            assert!(projected["error_code"].is_null());
            assert!(handler.command_journal.lock().unwrap().is_empty());
            assert!(handler.turn_scheduler.lock().unwrap().queued_turns.is_empty());
        });
}

#[test]
fn received_event_enters_the_message_queue_while_the_conversation_is_busy() {
    verify_queued_event_cancellation(false);
}

#[test]
fn cancelled_event_is_removed_from_a_bound_stand_in_issue_queue() {
    verify_queued_event_cancellation(true);
}

fn verify_queued_event_cancellation(stand_in_issue: bool) {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: "http://127.0.0.1:1".into(),
            auth_token: "test-session".into(),
            ..Default::default()
        });
        let mut link = seed(&handler,"caller");
        link.runtime_handle["executionRequest"]["user_id"] = json!(7);
        if stand_in_issue {
            let origin = json!({
                "type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "runtimeTaskId":"caller","userId":7,"deviceId":"control-test-device",
                "standInId":"reviewer","projectStore":"cloud","cloudProjectId":"project",
                "loopItemId":"issue","dispatchId":"direct-human:assignment","roundId":"direct",
                "assignmentId":"assignment","humanAssignmentId":"human"
            });
            let identity = crate::runtime_work::handler::stand_in_task_permissions::issue_conversation_identity(&origin);
            handler.store.bind_issue_conversation(&identity, "caller").unwrap();
            link.runtime_handle["origin"] = origin;
            handler.backend_connection.lock().unwrap().as_mut().unwrap().authenticated_user_id = Some(7);
        }
        handler.store.upsert_task(link.clone());
        handler.preparing_turns.lock().unwrap().insert("caller".into(), PreparingTurn { client_user_message_id:None,owner_request:None,quota_recheck:None,reservation_owner:None,issue_grant_owner:None,cancellation_requested:false });
        handler.turn_scheduler.lock().unwrap().active_task_ids.insert("caller".into(), RuntimeTaskKind::Personal.into());
        let key = "a".repeat(64);
        let subscription_key = "busy-event";
        let id = &handler.subscription_id("caller", subscription_key);
        let operation = super::super::execution::continuation_operation_id("control-test-device","caller",&format!("connection-event:{id}"));
        if stand_in_issue {
            cancel_queued_issue_event(&handler, &link, subscription_key, &operation).await;
            return;
        }
        let event = json!({"id":"ci-terminal","topicId":"pr","text":"Checks failed","at":chrono::Utc::now().to_rfc3339()});
        let record = json!({"subscription_key":subscription_key,"task_id":"caller","device_id":"control-test-device",
            "session":session::binding(&link).unwrap(),"source":{"name":"Repository","enabledAfter":"2026-01-01T00:00:00Z"},
            "status":"pending","operation_id":operation,"continuation":"Inspect the CI failure","events":[event],
            "resource_event_keys":[key],"observation_id":"observation"});
        handler.save_event_subscription(id,&record).unwrap();
        event_store::transact(&handler.event_subscription_path(),|state| {
            state["observations"]["observation"] = json!({"events":[{"key":key,"sequence":1,"event":event}]}); Ok(())
        }).unwrap();
        assert!(handler.is_busy_local_task("caller"));
        handler.collect_conversation_subscription(id,record,None, &mut None).await.unwrap();
        let saved = event_store::transact(&handler.event_subscription_path(),|state|Ok(state["operations"][id].clone())).unwrap();
        assert_eq!(saved["status"], "delivered", "{saved}");
        let receipt = handler.control_get_operation(&context("caller"),&json!({"operation_id":operation})).await.unwrap();
        assert_eq!(receipt["operation"]["delivery_status"],"accepted", "{receipt}");
        let queued = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
        assert_eq!(queued.len(),1);
        assert_eq!(queued[0].request.extra["resource_event_keys"],json!([key]));
        handler.collect_conversation_subscription(id,saved,None, &mut None).await.unwrap();
        assert_eq!(handler.turn_scheduler.lock().unwrap().queued_turns.snapshot().len(),1,"The accepted event must not be enqueued twice");
        let unrelated = handler.control_continue(
            &context("caller"), link, json!({
                "conversation_id":workbench_control::conversation_id("control-test-device", "caller"),
                "request_key":"unrelated",
                "message":"Keep the unrelated queued continuation",
                "queue_if_busy":true,
            }),
        ).await.unwrap();
        assert_eq!(unrelated["operation"]["delivery_status"], "accepted");
        let unrelated_operation = unrelated["operation"]["operation_id"].as_str().unwrap();
        // A rejected write must restore the original FIFO position and command.
        let mut unavailable = handler.clone();
        unavailable.queue_restore_failed = true;
        let error = unavailable.remove_queued_event_turn("caller", &operation).await.unwrap_err();
        assert_eq!(error.code, "runtime_queue_failed");
        let restored = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].request.extra["runtime_command_id"], operation);
        assert_eq!(restored[1].request.extra["client_user_message_id"], unrelated_operation);
        let cancelled = handler.control_operation(
            &context("caller"), "cancel_connection_event_subscription",
            json!({"subscription_key":subscription_key}),
        ).await.unwrap();
        assert_eq!(cancelled["subscription"]["status"], "cancelled");
        let admit = handler.automatic_input_admission("caller", &queued[0].request).unwrap();
        assert_eq!(admit().unwrap_err(), CODEX_APP_SERVER_TURN_CANCELLED);
        let turns = super::super::super::turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
        assert_eq!(turns.queued_turns.len(), 1);
        assert_eq!(turns.queued_turns[0].request.extra["client_user_message_id"], unrelated_operation);
        assert_eq!(
            turns.commands[&command_journal::key("caller", &operation)].state,
            command_journal::CommandState::Cancelled,
        );
    });
}

async fn cancel_queued_issue_event(
    handler: &RuntimeWorkRpcHandler,
    link: &RuntimeTaskLink,
    subscription_key: &str,
    operation: &str,
) {
    let app = axum::Router::new().route(
        "/api/v1/runtime-tasks/cloud-context",
        axum::routing::get(|| async {
            axum::Json(json!({"task_id":"caller","loop_item_id":"issue","loop_item":{"can_view_detail":true}}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .backend_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut request = runtime_event_request_from_link(link);
    crate::runtime_work::api_context::inject_current_session(
        &mut request,
        "control-test-device",
        "caller",
    );
    let scoped = ControlContext::for_connection_events(&request).unwrap();
    assert!(scoped.ci_only());
    // A bound Issue can queue its own timer. Git waits must yield until idle.
    let resources = handler
        .control_operation(
            &scoped,
            "list_connection_event_resources",
            json!({"provider_id":timer::ID,"kind":"delay","query":"0.05"}),
        )
        .await
        .unwrap();
    let wait = handler
        .control_operation(
            &scoped,
            "subscribe_connection_events",
            json!({
                "subscription_key":subscription_key,"source":resources["items"][0],
                "continuation":"Continue after timer"
            }),
        )
        .await
        .unwrap();
    assert_eq!(wait["subscription"]["status"], "armed");
    let id = handler.subscription_id("caller", subscription_key);
    let mut record = event_store::read(
        &handler.event_subscription_path(),
        event_store::Scope::Row("operations", &id),
        |state| Ok(state["operations"][&id].clone()),
    )
    .unwrap();
    record["source"]["enabledAfter"] = json!("2020-01-01T00:00:00Z");
    handler.save_event_subscription(&id, &record).unwrap();
    assert!(handler.is_busy_local_task("caller"));
    Box::pin(handler.poll_conversation_subscription(&id, record))
        .await
        .unwrap();
    let saved = event_store::read(
        &handler.event_subscription_path(),
        event_store::Scope::Row("operations", &id),
        |state| Ok(state["operations"][&id].clone()),
    )
    .unwrap();
    assert_eq!(saved["status"], "delivered", "{saved}");
    assert_eq!(saved["operation_id"], operation);
    let queued = handler
        .turn_scheduler
        .lock()
        .unwrap()
        .queued_turns
        .snapshot();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].request.extra["client_user_message_id"], operation);
    assert_eq!(queued[0].request.extra["runtime_command_id"], operation);
    assert_eq!(queued[0].request.extra[ci::TIMER_EVENT_MARKER], true);
    let result = handler
        .control_operation(
            &scoped,
            "cancel_connection_event_subscription",
            json!({"subscription_key":subscription_key}),
        )
        .await
        .unwrap();
    server.abort();
    assert_eq!(result["subscription"]["status"], "cancelled");
    let turns =
        super::super::super::turns::read_runtime_turn_state(&handler.turn_queue_path).unwrap();
    assert!(
        turns.queued_turns.is_empty(),
        "Cancelled event {operation} still queued as {}",
        queued[0].request.extra["runtime_command_id"]
    );
    assert!(!handler.is_queued_local_task("caller"));
    assert_eq!(
        turns.commands[&command_journal::key("caller", operation)].state,
        command_journal::CommandState::Cancelled
    );
}

#[test]
fn already_failed_pr_status_starts_one_turn_in_the_original_conversation() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime().block_on(Box::pin(verify_preexisting_pr_failure_delivery(
        Value::Null,
        DeliveryAction::Run,
    )));
}

#[test]
fn cancelled_event_during_resume_releases_the_conversation_before_turn_start() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime().block_on(Box::pin(verify_preexisting_pr_failure_delivery(
        Value::Null,
        DeliveryAction::CancelResume,
    )));
}

#[test]
fn personal_issue_conversation_receives_pr_status_in_its_existing_session() {
    let _lock = crate::test_env::lock();
    let origin = json!({
        "type": "issue_dispatch", "projectStore": "local",
        "cloudProjectId": "project", "loopItemId": "issue",
        "dispatchId": "direct-human:assignment", "roundId": "direct",
        "assignmentId": "assignment", "humanAssignmentId": "human"
    });
    crate::test_env::runtime().block_on(Box::pin(verify_preexisting_pr_failure_delivery(
        origin,
        DeliveryAction::Run,
    )));
}

#[test]
fn assignment_wait_survives_a_comment_but_not_reassignment() {
    let mut link = RuntimeTaskLink {
        runtime_handle: json!({"origin":{
            "type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
            "userId":0,"deviceId":"desktop","runtimeTaskId":"task","standInId":"developer",
            "projectStore":"local","cloudProjectId":"project","loopItemId":"issue",
            "trigger":"assignment","humanAssignmentId":"initial"
        }}),
        ..Default::default()
    };
    let record = json!({"ci_binding":ci::binding(&link).unwrap()});
    link.runtime_handle["origin"]["trigger"] = json!("mention");
    link.runtime_handle["origin"]["triggerCommentId"] = json!("comment");
    link.runtime_handle["origin"]["coordinationAssignmentId"] = json!("initial");
    assert!(ci::same_scope(&record, &link));
    link.runtime_handle["origin"]["coordinationAssignmentId"] = json!("replacement");
    assert!(!ci::same_scope(&record, &link));
}

#[test]
fn delegated_ci_delivers_once_in_the_original_session_without_personal_control() {
    verify_delegated_ci(None, DeliveryAction::Run);
}

const GITLAB_MR: &str = "https://git.example/group/sub/repo/-/merge_requests/1";
const GITHUB_PR: &str = "https://github.com/org/repo/pull/1";

#[test]
fn event_targets_follow_owner_binding_changes_across_live_stores() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let database = root.path().join("runtime.sqlite");
    let legacy = root.path().join("runtime/index.json");
    let mut owner = RuntimeWorkRpcHandler::new("control-test-device", "unused");
    owner.store = RuntimeWorkStore::open_device(legacy.clone(), &database, true);
    seed(&owner, "caller");
    let mut link = seed(&owner, "target");
    link.runtime_handle["origin"] = json!({"type":"stand_in_task","sourceTaskId":"caller",
        "deviceId":owner.device_id, "initiatedBy":"stand_in"});
    owner.store.upsert_task(link);
    let mut peer = RuntimeWorkRpcHandler::new("control-test-device", "unused");
    peer.store = RuntimeWorkStore::open_device(legacy, &database, false);
    let source = json!({"providerId":"@wegent/dsh-connection-git/github","kind":"repository",
        "name":"Org/Repo","profile":"[\"https://github.com\",\"7\"]",
        "monitoredObjects":[{"entityKind":"change_request","number":1}]});
    let id = workbench_control::conversation_id(&owner.device_id, "target");
    let runtime = crate::test_env::runtime();
    for remove in [false, true, false, true] {
        let before = peer
            .store
            .read_task("target", RuntimeTaskLink::event_identity_snapshot)
            .unwrap();
        assert_eq!(ci::check_repository(&before, &source).is_ok(), remove);
        runtime
            .block_on(owner.control_operation(
                &context("caller"),
                "bind_change_request",
                json!({"conversation_id":id, "url":GITHUB_PR, "remove":remove}),
            ))
            .unwrap();
        assert!(peer.check_current_ci_binding(&before).is_err());
        for handler in [&owner, &peer] {
            let after = handler
                .store
                .read_task("target", RuntimeTaskLink::event_identity_snapshot)
                .unwrap();
            handler.check_current_ci_binding(&after).unwrap();
            assert_eq!(ci::check_repository(&after, &source).is_ok(), !remove);
        }
    }
}

#[tokio::test]
async fn delegated_ci_scope_is_explicit_and_cannot_expand_to_the_workspace() {
    for url in [
        "http://github.com/org/repo/pull/1",
        "https://user@github.com/org/repo/pull/1",
        "https://git.example/org/repo/pull/1",
        "https://github.com/org/repo/-/merge_requests/1",
        "https://git.example/group/sub/repo/-/pipelines/1",
        "https://github.com/org/repo/pull/0",
        "https://github.com/org/repo/pull/9007199254740992",
        "https://github.com/org//repo/pull/1",
    ] {
        assert!(ci::canonical_target(&json!(url)).is_err(), "{url}");
    }
    let project = |len| {
        json!(format!(
            "https://git.example/g/{}/-/merge_requests/1",
            "r".repeat(len)
        ))
    };
    assert!(ci::canonical_target(&project(510)).is_ok());
    assert!(ci::canonical_target(&project(511)).is_err());
    let target =
        ci::canonical_target(&json!("https://github.com/Org/Repo/pull/1?tab=checks#ci")).unwrap();
    assert_eq!(target, GITHUB_PR);
    let mut link = RuntimeTaskLink {
        runtime_handle: json!({"origin":{"type":"stand_in_task","roleDelegation":{}},
        "executionRequest":{"message":GITHUB_PR}}),
        ..Default::default()
    };
    let source = json!({"providerId":"@wegent/dsh-connection-git/github","kind":"repository",
        "name":"org/repo","profile":"[\"https://github.com\",\"7\"]",
        "monitoredObjects":[{"entityKind":"change_request","number":1}]});
    assert!(ci::check_repository(&link, &source).is_err());
    // Listing mixed providers must apply the same case rules as a single delivery.
    {
        let mut scoped = link.clone();
        scoped.local_task_id = "caller".into();
        scoped.runtime_handle["origin"]["deviceId"] = json!("device");
        scoped.runtime_handle["changeRequests"] = json!([GITHUB_PR, GITLAB_MR]);
        let access = ci::SubscriptionAccess::new(&scoped);
        let mut wait = json!({"task_id":"caller","device_id":"device",
            "ci_binding":ci::binding(&scoped),"source":source});
        for (provider, instance, repo, expected) in [
            ("github", "github.com", "Org/Repo", true),
            ("gitlab", "git.example", "Group/sub/repo", false),
            ("gitlab", "git.example", "group/sub/repo", true),
            ("github", "github.com", "other/repo", false),
        ] {
            wait["source"]["providerId"] = json!(format!("@wegent/dsh-connection-git/{provider}"));
            wait["source"]["profile"] =
                json!(json!([format!("https://{instance}"), "7"]).to_string());
            wait["source"]["name"] = json!(repo);
            assert_eq!(access.can_read(&wait), expected);
            assert_eq!(ci::can_read_subscription(&wait, &scoped), expected);
        }
        wait["source"] = source.clone();
        wait["device_id"] = json!("other");
        assert!(!access.can_read(&wait));
    }
    let root = tempfile::tempdir().unwrap();
    let config = root.path().join(".git/config");
    std::fs::create_dir(config.parent().unwrap()).unwrap();
    let mut execution = ExecutionRequest::default();
    execution.extra.insert(
        "origin".into(),
        json!({"initiatedBy":"stand_in","type":"stand_in_task"}),
    );
    execution
        .runtime_workspace_roots
        .push(root.path().to_string_lossy().into_owned());
    for (remote, host, platform, allowed) in [
        ("git@github.com:org/repo.git", "github.com", "github", true),
        (
            "git@git.example:org/repo.git",
            "git.example",
            "gitlab",
            false,
        ),
        (
            "ssh://git@git.example:2222/org/repo.git",
            "git.example",
            "gitlab",
            false,
        ),
        (
            "https://git.example:8443/org/repo.git",
            "git.example:8443",
            "gitlab",
            false,
        ),
    ] {
        std::fs::write(&config, format!("[remote \"origin\"]\nurl = {remote}\n")).unwrap();
        link.runtime_handle[ci::REPOSITORIES] = ci::workspace_repositories(&execution)
            .await
            .unwrap()
            .unwrap();
        let mut discovered = source.clone();
        discovered["providerId"] = json!(format!("@wegent/dsh-connection-git/{platform}"));
        discovered["profile"] = json!(json!([format!("https://{host}"), "7"]).to_string());
        assert!(ci::check_repository(&link, &discovered).is_ok());
        if platform == "gitlab" {
            let mut other = discovered.clone();
            other["profile"] = json!(json!(["https://git.example:2222", "7"]).to_string());
            assert!(ci::check_repository(&link, &other).is_err());
        }
        discovered["name"] = json!("Org/Repo");
        assert_eq!(ci::check_repository(&link, &discovered).is_ok(), allowed);
        discovered["name"] = json!("other/repo");
        assert!(ci::check_repository(&link, &discovered).is_err());
    }
    execution.extra.insert(
        "origin".into(),
        json!({"initiatedBy":"stand_in","type":"issue_dispatch"}),
    );
    std::fs::write(
        &config,
        r#"[remote "origin"]
url = ssh://git@git.example:2222/group/internal.git
[remote "github"]
url = https://github.com/org/cleared.git
[remote "github"]
url =
url = https://github.com/org/repo.git
pushurl = https://github.com/org/push.git
[remote "github"]
url = https://github.com/org/secondary.git
"#,
    )
    .unwrap();
    link.runtime_handle[ci::REPOSITORIES] = ci::workspace_repositories(&execution)
        .await
        .unwrap()
        .unwrap();
    std::fs::write(
        &config,
        "[remote \"late\"]\nurl = https://github.com/org/late.git\n",
    )
    .unwrap();
    assert!(ci::check_repository(&link, &source).is_ok());
    let mut internal = source.clone();
    internal["providerId"] = json!("@wegent/dsh-connection-git/gitlab");
    internal["profile"] = json!(json!(["https://git.example", "7"]).to_string());
    internal["name"] = json!("group/internal");
    assert!(ci::check_repository(&link, &internal).is_ok());
    for repo in ["org/cleared", "org/push", "org/secondary", "org/late"] {
        let mut other = source.clone();
        other["name"] = json!(repo);
        assert!(ci::check_repository(&link, &other).is_err());
    }
    link.runtime_handle["origin"]["roleDelegation"][ci::TARGET] = json!(target);
    assert!(ci::check_repository(&link, &source).is_ok());
    let wait = json!({"ci_binding":ci::binding(&link).unwrap()});
    link.runtime_handle["changeRequests"] = json!([GITHUB_PR]);
    link.runtime_handle["origin"]["roleDelegation"][ci::TARGET] = json!(GITLAB_MR);
    assert!(!ci::same_scope(&wait, &link));
    assert!(ci::check_repository(&link, &source).is_err());
}

#[test]
fn gitlab_mr_without_workspace_delivers_only_the_delegated_target() {
    verify_delegated_ci(Some(GITLAB_MR), DeliveryAction::Run);
}

#[test]
fn github_pr_without_workspace_delivers_only_the_delegated_target() {
    verify_delegated_ci(Some(GITHUB_PR), DeliveryAction::Run);
}

#[test]
fn delegated_ci_cancellation_retires_only_its_queued_delivery_before_admission() {
    verify_delegated_ci(Some(GITHUB_PR), DeliveryAction::CancelQueued);
}

#[test]
fn role_stop_retires_a_queued_ci_command_after_an_interrupted_receipt() {
    verify_delegated_ci(Some(GITHUB_PR), DeliveryAction::StopRole);
}

#[test]
fn role_stop_preserves_a_late_async_question_after_queued_ci_cancellation() {
    verify_delegated_ci(Some(GITHUB_PR), DeliveryAction::StopWithQuestion);
}

mod git_arguments;

enum DeliveryAction {
    Run,
    CancelResume,
    CancelQueued,
    StopRole,
    StopWithQuestion,
}

fn verify_delegated_ci(target: Option<&str>, action: DeliveryAction) {
    let _lock = crate::test_env::lock();
    let mut origin = json!({"type":"stand_in_task","initiatedBy":"stand_in","userId":0,
        "deviceId":"control-test-device","sourceTaskId":"parent","standInId":"developer","askBeforeAct":true,
        "roleDelegation":{"ancestors":["parent"],"root":"caller"}});
    if let Some(url) = target {
        origin["roleDelegation"][ci::TARGET] = json!(url);
    }
    crate::test_env::runtime().block_on(Box::pin(verify_preexisting_pr_failure_delivery(
        origin, action,
    )));
}

async fn verify_preexisting_pr_failure_delivery(origin: Value, action: DeliveryAction) {
    use crate::runtime_work::handler::tests::install_native_history;
    use std::fs;
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let sha = "a".repeat(40);
    let observed_sha = sha.clone();
    let personal = origin.is_null();
    let thread = "c0dd0000-0000-4000-8000-000000000001";
    let delegated = origin["type"] == "stand_in_task";
    let assigned = origin["type"] == "issue_dispatch" && origin["initiatedBy"] == "stand_in";
    let scoped = origin["roleDelegation"].get(ci::TARGET).is_some();
    let gitlab = delegated && origin["roleDelegation"][ci::TARGET] != GITHUB_PR;
    let (topic, instance, repo, provider) = if gitlab {
        (
            GITLAB_MR,
            "https://git.example",
            "group/sub/repo",
            "@wegent/dsh-connection-git/gitlab",
        )
    } else {
        (
            if scoped {
                "https://github.com/Org/Repo/pull/1"
            } else {
                GITHUB_PR
            },
            "https://github.com",
            if scoped { "Org/Repo" } else { "org/repo" },
            "@wegent/dsh-connection-git/github",
        )
    };
    let failed_at = (chrono::Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
    let validated = std::sync::Arc::new(tokio::sync::Notify::new());
    let validation_signal = validated.clone();
    let app = axum::Router::new()
        .route(
            "/api/users/me",
            axum::routing::get(|| async { axum::Json(json!({"id": 7})) }),
        )
        .route(
            "/api/v1/personal-assistant",
            axum::routing::get(|uri: axum::http::Uri| async move {
                if uri.query().is_some() {
                    axum::Json(json!({"roleId":"@primary","taskPermissions":null}))
                } else {
                    axum::Json(json!({"assistant":null}))
                }
            }),
        )
        .route(
            "/api/v1/personal-issues/issue-ind",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "id": "issue-ind",
                    "assignee_id": 7,
                    "status": "in_progress",
                    "metadata": {
                        "archived": false,
                        "assignment_id": "assign-ind",
                        "assigned_at": (chrono::Utc::now() + chrono::Duration::minutes(1)).to_rfc3339()
                    }
                }))
            }),
        )
        .route(
            "/wework/connections/v1/rpc",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let sha = observed_sha.clone();
                let failed_at = failed_at.clone();
                let signal = validation_signal.clone();
                async move {
                    let input = &body["input"];
                    let result = match body["method"].as_str().unwrap() {
                    "listResources" if delegated || assigned => {
                        let query: Value = serde_json::from_str(input["query"].as_str().unwrap()).unwrap();
                        assert_eq!(query["repository"], repo);
                        assert_eq!(query["instance"], instance);
                        assert_eq!(query["monitoredObjects"],json!([{"entityKind":"change_request","number":1}]));
                        json!({"items":[{"providerId":provider,"profile":json!([instance,"7"]).to_string(),
                            "kind":"repository","id":"42","name":repo,"transport":"cli","monitoredObjects":query["monitoredObjects"]}]})
                    }
                        "validate" => {
                            signal.notify_waiters();
                            input.clone()
                        }
                        "initializeObservation" => json!({"checkpoint":{},"source":input}),
                        "collectObservation" => {
                            assert_eq!(input["source"]["observeCurrentStatus"], true);
                            assert!(
                                failed_at.as_str() < input["source"]["enabledAfter"].as_str().unwrap()
                            );
                        let payload = if gitlab {
                            json!({"sha":sha,"head_pipeline":{"status":"failed"},"conclusion":"failure"})
                        } else {
                            json!({"headRefOid":sha,"statusCheckRollup":{"state":"FAILURE"},"ciFailureIdentity":"b".repeat(64),"conclusion":"failure"})
                        };
                            json!({"events":[{
                                "id":"fresh-status-sample","objectId":"pr-status","version":uuid::Uuid::new_v4().to_string(),"eventType":"git.event","topicId":topic,
                                "at":chrono::Utc::now().to_rfc3339(),
                                "external":{"eventType":"tracked.status","headSha":sha,
                                    "payload":payload}
                            }],"nextCheckpoint":{}})
                        }
                        method => panic!("Unexpected connection method: {method}"),
                    };
                    axum::Json(json!({"ok":true,"result":result}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
    let database = root.path().join("runtime.sqlite");
    if delegated && !scoped {
        handler.store =
            RuntimeWorkStore::open_device(root.path().join("runtime/index.json"), &database, true);
    }
    install_native_history(&mut handler, root.path(), vec![], None);
    let mut resumed = json!({"thread":{"id":thread,"modelProvider":"~"}});
    if origin.is_object() {
        let stand_in = origin["initiatedBy"] == "stand_in";
        resumed["activePermissionProfile"] = json!({
            "id": if stand_in {
                "wework-source-read"
            } else {
                "wework-source-project"
            }
        });
        resumed["approvalsReviewer"] = json!(if delegated { "user" } else { "auto_review" });
    }
    for (method, response) in [
        ("thread_goal_get", json!({"goal":null})),
        ("thread_resume", resumed),
        ("turn_start", json!({"turn":{"id":"resumed"}})),
    ] {
        fs::write(
            root.path().join(format!("{method}.json")),
            response.to_string(),
        )
        .unwrap();
    }
    let notifications = ["started", "completed"].map(|phase| {
        json!({"method":format!("turn/{phase}"),"params":{
            "threadId":thread,"turn":{"id":"resumed",
                "status":if phase == "started" { "inProgress" } else { "completed" }}
        }})
        .to_string()
    });
    fs::write(
        root.path().join("turn_start.notifications.jsonl"),
        notifications.join("\n") + "\n",
    )
    .unwrap();
    handler
        .configure_connection_host(json!({
            "url":format!("http://{address}/wework/connections/v1/rpc"),
            "token":"a".repeat(64)
        }))
        .unwrap();
    let mut origin = origin;
    if assigned {
        origin["deviceId"] = json!(handler.device_id);
        origin["trigger"] = json!("assignment");
        origin["askBeforeAct"] = json!(false);
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "control-test-device").unwrap();
        settings["primary"] = json!({
            "enabled": true,
            "prompt": "Review",
            "preferences": "",
            "independentIssuesEnabledAfter": "2026-01-01T00:00:00Z",
            "collaboration": {
                "enabled": true,
                "allProjects": true,
                "includeIndependentIssues": true,
                "projects": [],
                "excludedProjects": [],
                "tags": [],
                "policy": {"automatic": true, "askBeforeAct": true}
            }
        });
        store
            .save_personal_stand_in(7, "control-test-device", settings)
            .unwrap();

        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: format!("http://{address}"),
            auth_token: "test-session".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        if origin["projectStore"] == "independent" {
            origin["backendUrl"] = json!(format!("http://{address}"));
        } else if origin["projectStore"] == "local" {
            let project = store
                .create_project(serde_json::from_value(json!({"name": "Local Review"})).unwrap())
                .unwrap();
            let issue = store
                .create_task(
                    &project.id,
                    serde_json::from_value(json!({"title": "PR Watch", "assignee_user_id": 7}))
                        .unwrap(),
                )
                .unwrap();
            origin["cloudProjectId"] = json!(project.id);
            origin["loopItemId"] = json!(issue.id);
            origin["humanAssignmentId"] = json!(format!(
                "{}-{}",
                issue.id,
                issue.metadata["assignment_history"]
                    .as_array()
                    .unwrap()
                    .len()
            ));
        }
    }
    let mut link = seed(&handler, "caller");
    link.thread_id = Some(thread.into());
    link.workspace_path = root.path().to_string_lossy().into_owned();
    link.runtime_handle = json!({"runtime":"codex","executionRequest":{"user_id":7,
        "bot":[{"shell_type":"Codex"}],"model_config":{"model_id":"gpt-test","api_key":"synthetic-key"}}});
    if delegated {
        workbench_control::register(&handler.device_id, std::sync::Arc::new(handler.clone()));
        let mut parent = seed(&handler, "parent");
        parent.runtime_handle = json!({"origin":{"type":"stand_in_identity","userId":0,"deviceId":"control-test-device","standInId":"@primary"},
            "executionRequest":{"user_id":0}});
        handler.store.upsert_task(parent);
        link.runtime_handle["executionRequest"]["user_id"] = json!(0);
        link.runtime_handle["taskPermissions"] = json!({"permissionMode":"workspace-write"});
        link.runtime_handle["executionRequest"]["standInDelegation"] = json!({"userId":0,"sourceTaskId":"parent","readSources":[],"attempt":0,
                "roleDelegation":origin["roleDelegation"]});
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(0, &handler.device_id).unwrap();
        settings["roles"] = json!([{"id":"developer","name":"Developer","enabled":true,
            "prompt":"Check CI","executionDeviceId":handler.device_id,
            "collaboration":{"enabled":false,"allProjects":true,"projects":[],"excludedProjects":[],"tags":[]}}]);
        store
            .save_personal_stand_in(0, &handler.device_id, settings)
            .unwrap();
        let intent = json!({"requestId":"initial","roleId":"developer","sourceDevice":handler.device_id,
            "targetDevice":handler.device_id,"sourceTaskId":"parent","message":"Check CI",
            "roleDelegation":origin["roleDelegation"]});
        let reservation = store
            .reserve_stand_in_role_request("caller", 0, "caller", &intent, 16)
            .unwrap();
        assert!(reservation.get("attempt").is_none());
        store
            .record_stand_in_role_task_address("caller", 0, 0, &handler.device_id)
            .unwrap();
    }
    if delegated && !scoped {
        fs::create_dir(root.path().join(".git")).unwrap();
        fs::write(
            root.path().join(".git/config"),
            "[remote \"origin\"]
url = git@git.example:group/sub/repo.git
",
        )
        .unwrap();
    }
    if assigned {
        link.runtime_handle["changeRequests"] = json!([GITHUB_PR]);
    }
    link.runtime_handle["origin"] = origin;
    let mut execution = runtime_event_request_from_link(&link);
    crate::runtime_work::api_context::inject_current_session(
        &mut execution,
        "control-test-device",
        "caller",
    );
    if delegated {
        link.runtime_handle[ci::REPOSITORIES] = ci::workspace_repositories(&execution)
            .await
            .unwrap()
            .unwrap();
        if scoped {
            assert_eq!(link.runtime_handle[ci::REPOSITORIES], json!({}));
            assert!(link.runtime_handle["changeRequests"].is_null());
        } else {
            fs::write(
                root.path().join(".git/config"),
                "[remote \"origin\"]
url = git@git.example:other/repo.git
",
            )
            .unwrap();
        }
        assert!(ControlContext::from_request(&execution).is_none());
    }
    let control = ControlContext::for_connection_events(&execution)
        .expect("The existing conversation must have connection event control");
    handler.store.upsert_task(link);
    if assigned {
        use crate::runtime_work::handler::stand_in_task_permissions::issue_conversation_identity;
        let identity = issue_conversation_identity(&execution.extra["origin"]);
        handler
            .store
            .bind_issue_conversation(&identity, "caller")
            .unwrap();
        let mut stricter = execution.clone();
        stricter.extra.get_mut("origin").unwrap()["askBeforeAct"] = json!(true);
        let stricter = ControlContext::for_connection_events(&stricter).unwrap();
        let saved = handler.store.get_task("caller").unwrap();
        handler.check_ci_caller(&stricter, &saved).unwrap();
        let mut changed = saved.clone();
        changed.runtime_handle["origin"]["askBeforeAct"] = json!(true);
        assert_eq!(
            handler
                .check_ci_caller(&control, &changed)
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }
    if delegated || assigned {
        assert!(control.ci_only());
        let mut stale = execution.clone();
        stale
            .extra
            .insert("origin".into(), json!({"type":"project_automation"}));
        stale.extra.remove("standInDelegation");
        let stale = ControlContext::for_connection_events(&stale).unwrap();
        let denied = handler
            .control_operation(
                &stale,
                "list_connection_event_providers",
                json!({"provider_id":"wework/timer"}),
            )
            .await
            .unwrap_err();
        assert_eq!(denied.code, "permission_denied");
    }

    let goal = handler
        .get_task_goal(json!({"taskId":"caller"}))
        .await
        .unwrap();
    assert_eq!(goal["accepted"], true, "{goal}");
    let mut request = json!({
        "subscription_key":"failed-pr", "git_wait":"merge", "head_sha":sha, "wait_for_event":true,
        "source":{"providerId":"@wegent/dsh-connection-git/github","profile":"[\"https://github.com\",\"7\"]",
            "kind":"repository","id":"42","name":"org/repo","transport":"cli",
            "monitoredObjects":[{"entityKind":"change_request","number":1}]},
        "continuation":"Inspect the CI failure"
    });
    if delegated {
        let discover = |number| {
            json!({
                "provider_id":provider, "kind":"repository",
                "query":json!({"instance":instance,"repository":repo,
                    "monitoredObjects":[{"entityKind":"change_request","number":number}]}).to_string()
            })
        };
        if scoped && matches!(action, DeliveryAction::Run) {
            git_arguments::discovery(&control, discover(1)).await;
        }
        let resource =
            workbench_control::call(&control, "list_connection_event_resources", discover(1)).await;
        assert_eq!(resource["isError"], false, "{resource}");
        request["source"] = resource["structuredContent"]["items"][0].clone();
        assert_eq!(request["source"]["providerId"], provider);
        assert_eq!(request["source"]["name"], repo);
        if scoped {
            if matches!(action, DeliveryAction::Run) {
                git_arguments::subscription(&control, &request).await;
            }
            let denied =
                workbench_control::call(&control, "list_connection_event_resources", discover(2))
                    .await;
            git_arguments::denied(&denied);
            let mut other = request.clone();
            other["source"]["monitoredObjects"][0]["number"] = json!(2);
            let denied =
                workbench_control::call(&control, "subscribe_connection_events", other).await;
            git_arguments::denied(&denied);
        }
        for (name, args) in [
            ("get_control_context", json!({})),
            (
                "invoke_capability",
                json!({"name":"list_conversations","arguments":{}}),
            ),
            (
                "list_connection_event_providers",
                json!({"provider_id":"wework/timer"}),
            ),
            (
                "list_connection_event_resources",
                json!({"provider_id":"@wegent/dsh-connection-git/github","kind":"personal","query":"{}"}),
            ),
            (
                "subscribe_connection_events",
                json!({"source":request["source"],"subscription_key":"all","match":{},"continuation":"Inspect"}),
            ),
        ] {
            assert_eq!(
                workbench_control::call(&control, name, args).await["isError"],
                true,
                "{name}"
            );
        }
        let mut foreign = request.clone();
        foreign["source"]["name"] = json!("other/repo");
        git_arguments::denied(
            &workbench_control::call(&control, "subscribe_connection_events", foreign).await,
        );
    }
    let sql = (delegated && !scoped).then(|| rusqlite::Connection::open(&database).unwrap());
    if let Some(sql) = &sql {
        sql.execute_batch(
            "CREATE TRIGGER interrupt_arm BEFORE UPDATE ON runtime_work_tasks
             WHEN NEW.task_id='caller' AND json_type(CAST(NEW.metadata AS TEXT),'$.runtime_handle.delegatedCiWait')='object'
             BEGIN SELECT RAISE(ABORT, 'arm interrupted'); END;"
        ).unwrap();
        let failed = handler
            .control_operation(&control, "subscribe_connection_events", request.clone())
            .await;
        assert_eq!(failed.unwrap_err().code, "control_storage_failed");
        sql.execute_batch("DROP TRIGGER interrupt_arm").unwrap();
    }
    let subscribed = if delegated {
        let result =
            workbench_control::call(&control, "subscribe_connection_events", request.clone()).await;
        assert_eq!(result["isError"], false, "{result}");
        result["structuredContent"].clone()
    } else {
        handler
            .control_operation(&control, "subscribe_connection_events", request.clone())
            .await
            .unwrap()
    };
    assert_eq!(subscribed["subscription"]["status"], "armed");
    assert!(subscribed.get("conflict_subscription").is_none());
    if delegated {
        assert!(ci::waiting(&handler.store.get_task("caller").unwrap()));
    }
    let replay = handler
        .control_operation(&control, "subscribe_connection_events", request.clone())
        .await
        .unwrap();
    assert_eq!(replay, subscribed);
    if delegated && scoped && !gitlab {
        let mut stricter = execution.clone();
        stricter.extra.get_mut("standInDelegation").unwrap()["askBeforeAct"] = json!(true);
        let stricter = ControlContext::for_connection_events(&stricter).unwrap();
        let replay = handler
            .control_operation(&stricter, "subscribe_connection_events", request.clone())
            .await
            .unwrap();
        assert_eq!(replay, subscribed);
    }
    if delegated {
        let mut checks = request.clone();
        checks["git_wait"] = json!("checks");
        checks["subscription_key"] = json!("checks-for-same-head");
        if let Some(sql) = &sql {
            sql.execute_batch(
                "CREATE TRIGGER interrupt_sibling BEFORE UPDATE ON runtime_work_tasks
                 WHEN NEW.task_id='caller' AND json_array_length(CAST(NEW.metadata AS TEXT),
                    '$.runtime_handle.connectionEventSubscriptions')=2
                 BEGIN SELECT RAISE(ABORT, 'sibling interrupted'); END;",
            )
            .unwrap();
            let failed = handler
                .control_operation(&control, "subscribe_connection_events", checks.clone())
                .await;
            assert_eq!(failed.unwrap_err().code, "control_storage_failed");
            sql.execute_batch("DROP TRIGGER interrupt_sibling").unwrap();
        }
        let other = handler
            .control_operation(&control, "subscribe_connection_events", checks)
            .await
            .unwrap();
        assert_eq!(
            other["subscription"]["observation_id"],
            subscribed["subscription"]["observation_id"]
        );
        let (cancel, _cancellation) = tokio::sync::oneshot::channel();
        let (_stop, stopped) = tokio::sync::oneshot::channel();
        let turn = handler.start_local_task_execution("caller".into(), cancel, stopped);
        if matches!(
            action,
            DeliveryAction::StopRole | DeliveryAction::StopWithQuestion
        ) {
            handler.apply_native_lifecycle(
                "caller",
                &execution,
                &json!({
                    "method":"turn/started","params":{"threadId":thread,
                        "turn":{"id":"original","status":"inProgress","agent_path":"/root"}}
                })
                .into(),
            );
        }
        handler
            .poll_conversation_connection_events(true)
            .await
            .unwrap();
        let pending = handler
            .control_operation(&control, "list_connection_event_subscriptions", json!({}))
            .await
            .unwrap();
        assert_eq!(pending["items"].as_array().unwrap().len(), 2);
        assert!(pending["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["status"] == "pending"));
        // A heartbeat can defer both durable wakeups without waiting behind
        // another operation or opening the event journal per subscription.
        let gate = handler.task_send_gate("connection-events:caller");
        let guard = gate.lock().await;
        tokio::time::timeout(
            Duration::from_secs(2),
            Box::pin(handler.dispatch_subscription_operations(false, false)),
        )
        .await
        .expect("Busy CI waits must not queue behind the task gate")
        .unwrap();
        drop(guard);
        assert!(!handler
            .turn_scheduler
            .lock()
            .unwrap()
            .has_queued_task("caller"));
        if matches!(
            action,
            DeliveryAction::StopRole | DeliveryAction::StopWithQuestion
        ) {
            // A stop must not acknowledge an unconfirmed native start. Deliver
            // the original turn's terminal notification before releasing CI.
            handler.apply_native_lifecycle(
                "caller",
                &execution,
                &json!({
                    "method":"turn/completed","params":{"threadId":thread,
                        "turn":{"id":"original","status":"completed","agent_path":"/root"}}
                })
                .into(),
            );
            let original = handler.store.get_task("caller").unwrap();
            assert_eq!(original.status, "done");
            assert_eq!(original.runtime_handle["lastTurnId"], "original");
        }
        let mut released = handler.ci_turn_released.subscribe();
        assert!(handler.finish_local_task("caller", turn, Some(thread.into()), "done"));
        assert_eq!(released.try_recv().unwrap(), "caller");
        let waiting = handler.store.get_task("caller").unwrap();
        assert_eq!(
            waiting.runtime_handle["standInResult"]["status"],
            "waiting_ci"
        );
        assert!(handler.stand_in_result_delivery(&waiting).is_none());
        let id = handler.subscription_id("caller", "checks-for-same-head");
        assert_eq!(waiting.runtime_handle["standInResult"]["ciWaits"][id], true);
        handler
            .set_stand_in_task_permissions(json!({
                "taskId":"caller","userId":0,
                "taskPermissions":{"permissionMode":"read-only","commandApproval":"manual"}
            }))
            .await
            .unwrap();
    }
    if let Some(sql) = &sql {
        sql.execute_batch(
            "CREATE TRIGGER interrupt_projection BEFORE UPDATE ON runtime_work_tasks
             WHEN NEW.task_id='caller' AND
                (SELECT count(*) FROM json_each(CAST(NEW.metadata AS TEXT),'$.runtime_handle.connectionEventSubscriptions')
                 WHERE json_extract(value,'$.status')='pending') <
                (SELECT count(*) FROM json_each(CAST(OLD.metadata AS TEXT),'$.runtime_handle.connectionEventSubscriptions')
                 WHERE json_extract(value,'$.status')='pending')
             BEGIN SELECT RAISE(ABORT, 'delivery projection interrupted'); END;"
        ).unwrap();
    }
    let observer_source = request["source"].clone();
    let observed = handler
        .connection_observer_operation(
            "start",
            json!({"consumerKey":"pr-ui","generation":"1","source":observer_source}),
        )
        .await
        .unwrap();
    assert_eq!(
        observed["observation"]["id"],
        subscribed["subscription"]["observation_id"]
    );

    if matches!(
        action,
        DeliveryAction::CancelQueued | DeliveryAction::StopRole | DeliveryAction::StopWithQuestion
    ) {
        if matches!(action, DeliveryAction::StopWithQuestion) {
            assert!(handler.register_thread_event_route(
                thread,
                "caller".into(),
                execution.clone(),
                false
            ));
        }
        Box::pin(verify_queued_ci_delivery(&handler, &action)).await;
        handler
            .codex_app_server
            .request("test/stop", json!({}))
            .await
            .unwrap();
        server.abort();
        let queue_path = handler.turn_queue_path.clone();
        drop(handler);
        let restored = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
        assert_eq!(queue_path, restored.turn_queue_path);
        assert!(!restored.queue_restore_failed);
        assert!(!restored.drain_queued_turns().await.unwrap());
        assert!(!restored.is_busy_local_task("caller"));
        let child = restored.store.get_task("caller").unwrap();
        assert_eq!(child.runtime_handle["standInResult"]["status"], "cancelled");
        if matches!(action, DeliveryAction::StopWithQuestion) {
            assert_eq!(
                child.interaction_status.as_deref(),
                Some(INTERACTION_AWAITING_USER_REPLY)
            );
            assert!(restored.stand_in_result_delivery(&child).is_none());
            return;
        }
        let report = restored.stand_in_result_delivery(&child).unwrap();
        assert_eq!(report["taskId"], "parent");
        assert!(report["message"]
            .as_str()
            .unwrap()
            .contains("status=cancelled"));
        return;
    }
    let cancel_during_resume = matches!(action, DeliveryAction::CancelResume);
    let hold = root.path().join("thread_resume.hold");
    if cancel_during_resume {
        fs::write(&hold, "").unwrap();
    }
    let interrupt_receipt = delegated && scoped && !gitlab;
    if interrupt_receipt {
        interrupt_delivery_receipt(&handler);
    }
    if delegated {
        // A pending event must start the next turn without a maintenance pass.
        Box::pin(handler.dispatch_released_ci_waits("caller"))
            .await
            .unwrap();
    } else {
        handler
            .poll_conversation_connection_events(true)
            .await
            .unwrap();
        handler
            .poll_conversation_connection_events(true)
            .await
            .unwrap();
    }
    let verify_delivery =
        || async {
            let subscriptions = handler
                .control_operation(&control, "list_connection_event_subscriptions", json!({}))
                .await
                .unwrap();
            let items = subscriptions["items"].as_array().unwrap();
            assert_eq!(
                items.len(),
                if delegated { 2 } else { 1 },
                "{subscriptions}"
            );
            assert!(items
                .iter()
                .any(|item| item["subscription_key"]
                    == subscribed["subscription"]["subscription_key"]));
            assert!(
                items.iter().all(|item| item["status"] == "delivered"),
                "{subscriptions}"
            );
            items[0].clone()
        };
    let requests_path = root.path().join("requests.jsonl");
    if cancel_during_resume {
        cancel_resuming_event(&handler, &control, root.path(), &verify_delivery().await).await;
        let link = handler.local_task_link("caller").unwrap();
        assert_eq!(link.thread_id.as_deref(), Some(thread));
        let next = handler.control_continue(&control, link, json!({
            "conversation_id":workbench_control::conversation_id("control-test-device", "caller"),
            "request_key":"after-cancel", "message":"Continue after cancellation", "queue_if_busy":false
        })).await.unwrap();
        assert_eq!(next["operation"]["delivery_status"], "accepted", "{next}");
    }
    let starts = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let calls: Vec<Value> = fs::read_to_string(&requests_path)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect();
            let starts: Vec<_> = calls
                .into_iter()
                .filter(|call| call["method"] == "turn/start")
                .collect();
            if !starts.is_empty() && !handler.is_busy_local_task("caller") {
                // ScheduledTurnGuard settles the command asynchronously after the
                // local turn releases the task. Keep the same completion deadline.
                if interrupt_receipt {
                    while handler
                        .command_journal
                        .lock()
                        .unwrap()
                        .values()
                        .any(|command| {
                            command.turn.local_task_id == "caller"
                                && matches!(
                                    command.state,
                                    command_journal::CommandState::Dispatching
                                        | command_journal::CommandState::Started
                                )
                        })
                    {
                        tokio::task::yield_now().await;
                    }
                }
                break starts;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let link = handler.store.get_task("caller").unwrap();
        panic!(
            "Expected a completed native turn for {} ({}) but got {}: {}",
            link.runtime_handle["origin"]["type"],
            link.runtime_handle["origin"]["projectStore"],
            link.status,
            link.runtime_handle["lastErrorCode"]
        );
    });
    if interrupt_receipt {
        let pending = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let found = event_store::read(
                    &handler.event_subscription_path(),
                    event_store::Scope::ActiveOperations,
                    |state| {
                        let journal = handler.command_journal.lock().unwrap();
                        Ok(state["operations"]
                            .as_object()
                            .unwrap()
                            .values()
                            .find(|record| {
                                record["status"] == "pending"
                                    && record["operation_id"].as_str().is_some_and(|op| {
                                        journal
                                            .get(&command_journal::key("caller", op))
                                            .is_some_and(|command| {
                                                command.state
                                                    == command_journal::CommandState::Settled
                                            })
                                    })
                            })
                            .map(|record| record["subscription_key"].clone()))
                    },
                )
                .unwrap();
                if let Some(subscription_key) = found {
                    break subscription_key;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("The completed command must still have a pending receipt");
        let rejected = Box::pin(handler.cancel_connection_subscription_from_ui(
            json!({"taskId":"caller", "subscriptionKey":pending}),
        ))
        .await
        .unwrap_err();
        assert_eq!(rejected.code, "invalid_event_subscription");
        rusqlite::Connection::open(handler.event_subscription_path())
            .unwrap()
            .execute_batch("DROP TRIGGER interrupt_receipt")
            .unwrap();
    }
    if let Some(sql) = &sql {
        let interrupted = handler.store.get_task("caller").unwrap();
        assert_eq!(
            interrupted.runtime_handle["standInResult"]["status"],
            "waiting_ci"
        );
        let pending = event_store::read(
            &handler.event_subscription_path(),
            event_store::Scope::ActiveOperations,
            |state| {
                Ok(state["operations"]
                    .as_object()
                    .unwrap()
                    .values()
                    .any(|record| {
                        record["status"] == "delivered"
                            && record["reused_operation_id"].is_null()
                            && record["ci_settlement_pending"] == true
                    }))
            },
        )
        .unwrap();
        assert!(
            pending,
            "The interrupted first delivery must stay in the maintenance queue"
        );
        sql.execute_batch("DROP TRIGGER interrupt_projection")
            .unwrap();
    }
    if delegated {
        handler
            .dispatch_conversation_connection_events(true, false)
            .await
            .unwrap();
        let operations = event_store::read(
            &handler.event_subscription_path(),
            event_store::Scope::Task("caller"),
            |state| Ok(state["operations"].clone()),
        )
        .unwrap();
        assert_eq!(
            operations
                .as_object()
                .unwrap()
                .values()
                .filter(|row| row["reused_operation_id"].is_string())
                .count(),
            1
        );
        assert!(!handler.is_busy_local_task("caller"));
    }
    if !cancel_during_resume {
        verify_delivery().await;
    }
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["params"]["threadId"], thread);
    let input = starts[0]["params"]["input"].to_string();
    if cancel_during_resume {
        assert!(input.contains("Continue after cancellation"));
    } else {
        assert!(input.contains("Inspect the CI failure"));
        assert!(input.contains("fresh-status-sample"));
    }
    if personal && !cancel_during_resume {
        Box::pin(verify_merge_renewal(
            &handler,
            &control,
            request.clone(),
            &validated,
        ))
        .await;
    }
    if assigned && execution.extra["origin"]["projectStore"] == "local" {
        Box::pin(verify_reassigned_issue_listing(
            &handler,
            &control,
            request.clone(),
            &validated,
        ))
        .await;
    }
    if delegated {
        let finished = handler.store.get_task("caller").unwrap();
        assert!(finished.runtime_handle.get("delegatedCiWait").is_none());
        assert_eq!(finished.runtime_handle["standInResult"]["status"], "done");
        if scoped && !gitlab {
            for key in ["failed-pr", "checks-for-same-head"] {
                let rejected = Box::pin(handler.cancel_connection_subscription_from_ui(
                    json!({"taskId":"caller","subscriptionKey":key}),
                ))
                .await
                .unwrap_err();
                assert_eq!(rejected.code, "invalid_event_subscription");
            }
            assert_eq!(
                handler.store.get_task("caller").unwrap().runtime_handle["standInResult"]["status"],
                "done"
            );
        }
        assert_eq!(starts[0]["params"]["permissions"], "wework-source-read");
        assert_eq!(starts[0]["params"]["approvalsReviewer"], "user");

        request["git_wait"] = json!("checks");
        for key in ["first", "second"] {
            request["subscription_key"] = json!(key);
            let result = handler
                .control_operation(&control, "subscribe_connection_events", request.clone())
                .await
                .unwrap();
            assert_eq!(result["subscription"]["status"], "armed");
        }
        if let Some(db) = &sql {
            Box::pin(verify_point_cancellations(
                &handler, &control, &request, db, &database,
            ))
            .await;
        }
        handler.record_stand_in_completion_outbox("caller", "done");
        let interrupt_settlement = || {
            if let Some(sql) = &sql {
                sql.execute_batch(
                    "CREATE TRIGGER interrupt_settlement BEFORE UPDATE ON runtime_work_tasks
                     WHEN NEW.task_id = 'caller' AND json_extract(CAST(NEW.metadata AS TEXT), '$.runtime_handle.standInResult.status') = 'cancelled'
                     BEGIN SELECT RAISE(ABORT, 'settlement interrupted'); END;"
                ).unwrap();
            }
        };
        let resume_settlement = || {
            let interrupted = handler.store.get_task("caller").unwrap();
            assert!(interrupted.runtime_handle.get("delegatedCiWait").is_none());
            assert_eq!(
                interrupted.runtime_handle["standInResult"]["status"],
                "waiting_ci"
            );
            sql.as_ref()
                .unwrap()
                .execute_batch("DROP TRIGGER interrupt_settlement")
                .unwrap();
        };
        interrupt_settlement();
        let mut interrupted = false;
        for (key, expected) in [
            ("first", "waiting_ci"),
            ("second", "cancelled"),
            ("second", "cancelled"),
        ] {
            let result = Box::pin(handler.cancel_connection_subscription_from_ui(
                json!({"taskId":"caller","subscriptionKey":key}),
            ))
            .await;
            if sql.is_some() && key == "second" && !interrupted {
                assert_eq!(result.unwrap_err().code, "control_storage_failed");
                resume_settlement();
                // Repeating a completed cancellation cannot settle the second wait.
                Box::pin(handler.cancel_connection_subscription_from_ui(
                    json!({"taskId":"caller","subscriptionKey":"first"}),
                ))
                .await
                .unwrap();
                assert_eq!(
                    handler.store.get_task("caller").unwrap().runtime_handle["standInResult"]
                        ["status"],
                    "waiting_ci"
                );
                handler
                    .dispatch_conversation_connection_events(true, false)
                    .await
                    .unwrap();
                interrupted = true;
            } else {
                result.unwrap();
            }
            let current = handler.store.get_task("caller").unwrap();
            assert_eq!(current.runtime_handle["standInResult"]["status"], expected);
            assert_eq!(
                crate::runtime_work::handler::stand_in_role_delegation::role_assignment_status(
                    &current
                ),
                if expected == "waiting_ci" {
                    "running"
                } else {
                    "cancelled"
                }
            );
        }
        request["subscription_key"] = json!("branch");
        let active = handler
            .control_operation(&control, "subscribe_connection_events", request)
            .await
            .unwrap();
        assert_eq!(active["subscription"]["status"], "armed");
        handler.record_stand_in_completion_outbox("caller", "done");
        interrupt_settlement();
        handler
            .request_role_cancellation(
                json!({"userId":0,"taskId":"parent","root":"caller","branchTaskId":"caller"}),
            )
            .await
            .unwrap();
        Box::pin(handler.flush_local_role_cancellations())
            .await
            .unwrap();
        if sql.is_some() {
            resume_settlement();
            // Advance only the retry deadline in the isolated store. The failed
            // cancellation must still be unconfirmed and scheduled for recovery.
            let requests = rusqlite::Connection::open(handler.task_store_path.as_ref()).unwrap();
            assert_eq!(
                requests
                    .execute(
                        "UPDATE loop_items SET metadata=json_set(metadata,'$.retryAt',0)
                 WHERE id='caller' AND resource_type='stand_in_role_request'
                   AND json_extract(metadata,'$.resultStatus')='cancelling'
                   AND json_extract(metadata,'$.resultReceipt') IS NULL
                   AND json_extract(metadata,'$.retryAt')>0",
                        []
                    )
                    .unwrap(),
                1
            );
            Box::pin(handler.flush_local_role_cancellations())
                .await
                .unwrap();
        }
        let stopped = handler.store.get_task("caller").unwrap();
        assert_eq!(
            stopped.runtime_handle["standInResult"]["status"],
            "cancelled"
        );
        assert!(stopped.runtime_handle.get("delegatedCiWait").is_none());
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let result = store.stand_in_role_request("caller", 0).unwrap().unwrap();
        assert_eq!(result["resultStatus"], "cancelled", "{result}");
        let active = event_store::read(
            &handler.event_subscription_path(),
            event_store::Scope::ActiveOperations,
            |state| Ok(state["operations"].clone()),
        )
        .unwrap();
        assert_eq!(active, json!({}));
    }
    handler
        .codex_app_server
        .request("test/stop", json!({}))
        .await
        .unwrap();
    server.abort();
}

async fn verify_merge_renewal(
    handler: &RuntimeWorkRpcHandler,
    control: &ControlContext,
    mut request: Value,
    validated: &tokio::sync::Notify,
) {
    let subscribe = "subscribe_connection_events";
    let old = handler
        .control_operation(control, subscribe, request.clone())
        .await
        .unwrap();
    assert_eq!(old["subscription"]["status"], "delivered");
    request["subscription_key"] = json!("renewed");
    // Advance maintenance past the idle deadline between renewal and persistence.
    let activation = handler.connection_observation_activations.write().await;
    let mut subscribing = Box::pin(handler.control_operation(control, subscribe, request.clone()));
    tokio::select! {
        result = &mut subscribing => panic!("Renewal finished before attachment: {result:?}"),
        signal = tokio::time::timeout(Duration::from_secs(5), validated.notified()) => {
            signal.expect("Renewal did not reach provider validation");
        },
    }
    event_store::update(
        &handler.event_subscription_path(),
        event_store::Scope::Maintenance(now_ms() + 7 * 86_400_000, &handler.store),
        |_| Ok(()),
    )
    .unwrap();
    // Ensure maintenance retained the row, then make the local clock see the
    // deadline too, without sleeping or inserting a synthetic receipt.
    let sql = rusqlite::Connection::open(handler.event_subscription_path()).unwrap();
    let expire_idle = || {
        let count = sql.execute(
            "UPDATE records SET expires=?1 WHERE section='merge_failures' AND task='caller' AND active=0",
            [now_ms()],
        ).unwrap();
        assert_eq!(count, 1);
    };
    expire_idle();
    drop(activation);
    let renewal = subscribing.await.unwrap();
    assert_eq!(renewal["subscription"]["status"], "armed");
    assert_eq!(
        handler
            .control_operation(control, subscribe, request.clone())
            .await
            .unwrap(),
        renewal
    );
    for _ in 0..3 {
        let current = handler
            .refresh_connection_observation(json!({"taskId":"caller","subscriptionKey":"renewed"}))
            .await
            .unwrap();
        assert_eq!(current["subscription"]["status"], "armed", "{current}");
    }
    let replay = handler
        .control_operation(control, subscribe, {
            let mut original = request.clone();
            original["subscription_key"] = json!("failed-pr");
            original
        })
        .await
        .unwrap();
    assert_eq!(replay["subscription"]["subscription_key"], "renewed");
    let filter = &renewal["subscription"]["match"];
    let failed = json!({"topicId":GITHUB_PR,"external":{"eventType":"tracked.status","payload":{
        "statusCheckRollup":{"state":"FAILURE"},"ciFailureIdentity":"b".repeat(64)}}});
    assert!(!matches_event(filter, &failed));
    assert!(matches_event(&old["subscription"]["match"], &failed));
    let mut partial = failed.clone();
    partial["external"]["payload"]
        .as_object_mut()
        .unwrap()
        .remove("ciFailureIdentity");
    assert!(matches_event(&old["subscription"]["match"], &partial));
    assert!(!matches_event(filter, &partial));
    assert!(!matches_event(filter, &failed));
    let mut pending = partial.clone();
    pending["external"]["payload"]["statusCheckRollup"] = json!({"state":"PENDING"});
    pending["external"]["payload"]["ciFailureIdentity"] = Value::Null;
    assert!(matches_event(filter, &pending));
    for (field, value) in [
        ("ciFailureIdentity", json!("c".repeat(64))),
        ("statusCheckRollup", json!({"state":"SUCCESS"})),
        ("mergeable", json!("CONFLICTING")),
        ("state", json!("CLOSED")),
    ] {
        let mut event = failed.clone();
        event["external"]["payload"][field] = value;
        assert!(matches_event(filter, &event), "{event}");
    }
    for (kind, payload) in [
        ("tracked.review_feedback", json!({})),
        (
            "tracked.checks",
            json!({"status":"completed","conclusion":"failure"}),
        ),
    ] {
        assert!(matches_event(
            filter,
            &json!({"topicId":GITHUB_PR,"external":{"eventType":kind,"payload":payload}})
        ));
    }
    request["settled_ci_sha"] = request["head_sha"].clone();
    request["subscription_key"] = json!("after-success");
    let updated = handler
        .control_operation(control, subscribe, request.clone())
        .await
        .unwrap();
    let settled = &updated["subscription"]["match"];
    assert!(!matches_event(settled, &failed));
    let mut success = failed.clone();
    success["external"]["payload"]["headRefOid"] = request["head_sha"].clone();
    success["external"]["payload"]["statusCheckRollup"] = json!({"state":"SUCCESS"});
    assert!(!matches_event(settled, &success));
    success["external"]["payload"]["ciSuccessTransition"] = json!(true);
    assert!(matches_event(settled, &success));

    for (old_key, new_key, expired) in [
        ("after-success", "after-cancel", false),
        ("after-cancel", "after-expiry", true),
    ] {
        handler
            .cancel_connection_subscription_from_ui(
                json!({"taskId":"caller","subscriptionKey":old_key}),
            )
            .await
            .unwrap();
        if expired {
            expire_idle();
        }
        request["subscription_key"] = json!(new_key);
        let next = handler
            .control_operation(control, subscribe, request.clone())
            .await
            .unwrap();
        assert_eq!(
            matches_event(&next["subscription"]["match"], &failed),
            expired
        );
    }
    assert_eq!(
        sql.query_row(
            "SELECT count(*) FROM records WHERE section='merge_failures' AND task='caller'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
}

fn interrupt_delivery_receipt(handler: &RuntimeWorkRpcHandler) {
    rusqlite::Connection::open(handler.event_subscription_path())
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER interrupt_receipt BEFORE UPDATE ON records
            WHEN NEW.section='operations' AND NEW.status='delivered'
            BEGIN SELECT RAISE(ABORT, 'interrupt command receipt'); END;",
        )
        .unwrap();
}

async fn stop_queued_role(handler: &RuntimeWorkRpcHandler) {
    let stop = handler
        .request_role_cancellation(
            json!({"userId":0,"taskId":"parent","root":"caller","branchTaskId":"caller"}),
        )
        .await
        .unwrap();
    assert_eq!(stop["taskIds"], json!(["caller"]));
    Box::pin(handler.flush_local_role_cancellations())
        .await
        .unwrap();
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let role = store.stand_in_role_request("caller", 0).unwrap().unwrap();
    assert_eq!(role["resultStatus"], "cancelled");
    assert_eq!(role["resultReceipt"], "local-stop-confirmed");
}

async fn verify_queued_ci_delivery(handler: &RuntimeWorkRpcHandler, action: &DeliveryAction) {
    use crate::runtime_work::handler::{
        concurrency::RuntimeSettings, turns::read_runtime_turn_state,
    };
    {
        let mut scheduler = handler.turn_scheduler.lock().unwrap();
        scheduler.settings = RuntimeSettings::uniform(1);
        scheduler
            .active_task_ids
            .insert("other".into(), RuntimeTaskKind::StandIn.into());
    }
    let stop_role = matches!(action, DeliveryAction::StopRole);
    let stop_with_question = matches!(action, DeliveryAction::StopWithQuestion);
    if stop_role {
        interrupt_delivery_receipt(handler);
    }
    let mut keys = Vec::new();
    for expected in ["waiting_ci", "cancelled"] {
        Box::pin(handler.dispatch_released_ci_waits("caller"))
            .await
            .unwrap();
        let turns = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
        assert_eq!(turns.queued_turns.len(), 1);
        let operation = turns.queued_turns[0].request.extra["runtime_command_id"]
            .as_str()
            .unwrap();
        let command = command_journal::key("caller", operation);
        assert_eq!(
            turns.commands[&command].state,
            command_journal::CommandState::Queued
        );
        let row = event_store::read(
            &handler.event_subscription_path(),
            event_store::Scope::Task("caller"),
            |state| {
                Ok(state["operations"]
                    .as_object()
                    .unwrap()
                    .values()
                    .find(|entry| entry["operation_id"] == operation)
                    .unwrap()
                    .clone())
            },
        )
        .unwrap();
        if stop_role {
            assert_eq!(row["status"], "pending");
            let path = handler.event_subscription_path();
            rusqlite::Connection::open(&path)
                .unwrap()
                .execute_batch("DROP TRIGGER interrupt_receipt")
                .unwrap();
            Box::pin(stop_queued_role(handler)).await;
            let retired = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
            assert!(retired.queued_turns.is_empty());
            assert_eq!(
                retired.commands[&command].state,
                command_journal::CommandState::Cancelled
            );
            assert!(retired.commands[&command].resource_event_keys.is_empty());
            let id = handler.subscription_id("caller", row["subscription_key"].as_str().unwrap());
            event_store::read(&path, event_store::Scope::Row("operations", &id), |state| {
                let current = &state["operations"][&id];
                assert_eq!(current["status"], "cancelled");
                assert_eq!(current["ci_queue_cleaned"], operation);
                Ok(())
            })
            .unwrap();
            break;
        }
        assert_eq!(row["status"], "delivered");
        let next = row["subscription_key"].as_str().unwrap().to_owned();
        assert!(!keys.contains(&next));
        keys.push(next);
        if expected == "cancelled" {
            // A question can arrive between durable admission and native
            // launch, including after redispatch of the same CI command.
            for prepared in [false, true] {
                if stop_with_question && !prepared {
                    continue;
                }
                let guard = handler.turn_queue_operation.lock().await;
                let (previous, turn, queued) = {
                    let mut scheduler = handler.turn_scheduler.lock().unwrap();
                    scheduler.refresh_automatic_waits(&handler.store, None);
                    let previous = scheduler.clone();
                    let turn = scheduler.force_start("caller").unwrap();
                    (previous, turn, scheduler.queued_turns.snapshot_with_seq())
                };
                handler
                    .persist_turn_queue(queued, Some(&previous), std::slice::from_ref(&turn))
                    .await
                    .unwrap();
                handler.reserve_turn_preparation(&turn);
                drop(guard);
                let admitted = handler.store.get_task("caller").unwrap();
                assert_eq!(
                    admitted.runtime_handle["executionRequest"]["runtime_command_id"],
                    operation
                );
                assert_ne!(
                    admitted.runtime_handle["standInResult"]["generation"]["commandId"],
                    operation
                );
                if prepared {
                    let (cancel, _cancelled) = tokio::sync::oneshot::channel();
                    let (_stop, stopped) = tokio::sync::oneshot::channel();
                    let execution =
                        handler.start_local_task_execution("caller".into(), cancel, stopped);
                    if stop_with_question {
                        // The original turn has already completed. Its question
                        // arrives before the automatic input reaches the model.
                        handler.route_codex_notification(json!({
                            "method":"item/completed",
                            "params":{"threadId":admitted.thread_id,"turnId":"original",
                                "item":{"id":"question","type":"agentMessage",
                                    "questions":[{"title":"Continue?","options":["Yes","No"]}]}}
                        }));
                        assert!(handler.current_async_question_seq("caller") > 0);
                    } else {
                        handler.set_interaction_status("caller", Some("waitingForApproval"));
                    }
                    let admit = handler
                        .automatic_input_admission("caller", &turn.request)
                        .unwrap();
                    assert_eq!(
                        admit().unwrap_err(),
                        crate::agents::AUTOMATIC_INPUT_WAITING_FOR_HUMAN
                    );
                    assert!(Box::pin(handler.defer_automatic_input(
                        "caller",
                        &turn.request,
                        execution
                    ))
                    .await
                    .unwrap());
                    let parked = handler.store.get_task("caller").unwrap();
                    assert_eq!(parked.status, "queued");
                    assert_eq!(parked.runtime_handle["queuePosition"], 1);
                } else {
                    handler.set_interaction_status("caller", Some("waitingForApproval"));
                    assert!(!Box::pin(handler.launch_turn_with_restore_permit(turn, None)).await);
                    handler.set_interaction_status("caller", None);
                }
                let parked = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
                assert_eq!(
                    parked.commands[&command].state,
                    command_journal::CommandState::Queued
                );
                assert!(parked.commands[&command].native.is_none());
            }
        }
        for key in &keys {
            if stop_with_question && row["subscription_key"] != *key {
                continue;
            }
            let result = Box::pin(handler.cancel_connection_subscription_from_ui(
                json!({"taskId":"caller","subscriptionKey":key}),
            ))
            .await
            .unwrap();
            assert_eq!(result["subscription"]["status"], "cancelled");
            if row["subscription_key"] != *key {
                // A damaged cancellation can name its same-task sibling's
                // command. Recovery must not retire the real queued owner.
                let path = handler.event_subscription_path();
                let id = handler.subscription_id("caller", key);
                event_store::update(&path, event_store::Scope::Row("operations", &id), |state| {
                    let sibling = &mut state["operations"][&id];
                    assert_eq!(sibling["status"], "cancelled");
                    assert_eq!(sibling["task_id"], "caller");
                    assert_ne!(sibling["operation_id"], operation);
                    sibling["operation_id"] = json!(operation);
                    assert!(ci::queue_cleanup_pending(sibling));
                    Ok(())
                })
                .unwrap();
                Box::pin(handler.dispatch_subscription_operations(true, false))
                    .await
                    .unwrap();
                let kept = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
                assert_eq!(kept.queued_turns.len(), 1);
                assert_eq!(
                    kept.queued_turns[0].request.extra["runtime_command_id"],
                    operation
                );
                assert_eq!(
                    kept.commands[&command].state,
                    command_journal::CommandState::Queued
                );
                assert_eq!(
                    kept.commands[&command].resource_event_keys,
                    turns.commands[&command].resource_event_keys
                );
                assert!(event_store::read(
                    &path,
                    event_store::Scope::Row("operations", &id),
                    |state| { Ok(ci::queue_cleanup_pending(&state["operations"][&id])) }
                )
                .unwrap());
                let current = handler.store.get_task("caller").unwrap();
                assert_eq!(
                    current.runtime_handle["standInResult"]["status"],
                    "waiting_ci"
                );
                assert_eq!(
                    current.runtime_handle["executionRequest"]["runtime_command_id"],
                    operation
                );
                assert!(handler
                    .turn_scheduler
                    .lock()
                    .unwrap()
                    .has_queued_task("caller"));
            }
        }
        let turns = read_runtime_turn_state(&handler.turn_queue_path).unwrap();
        assert!(turns.queued_turns.is_empty());
        assert_eq!(
            turns.commands[&command].state,
            command_journal::CommandState::Cancelled
        );
        assert!(turns.commands[&command].resource_event_keys.is_empty());
        if expected == "cancelled" {
            let waiting = handler.store.get_task("caller").unwrap();
            let interaction = if stop_with_question {
                INTERACTION_AWAITING_USER_REPLY
            } else {
                "waitingForApproval"
            };
            assert_eq!(waiting.interaction_status.as_deref(), Some(interaction));
            assert!(!waiting.running);
            assert_eq!(waiting.status, "done");
            assert!(waiting.runtime_handle.get("queuePosition").is_none());
            assert!(handler.stand_in_result_delivery(&waiting).is_none());
            let stopped_result = if stop_with_question {
                assert_eq!(
                    waiting.runtime_handle["standInResult"]["status"],
                    "waiting_ci"
                );
                Box::pin(stop_queued_role(handler)).await;
                let stopped = handler.store.get_task("caller").unwrap();
                assert_eq!(
                    stopped.runtime_handle["standInResult"]["status"],
                    "cancelled"
                );
                assert!(handler.stand_in_result_delivery(&stopped).is_none());
                Some(stopped.runtime_handle["standInResult"].clone())
            } else {
                handler.set_interaction_status("caller", None);
                None
            };
            Box::pin(handler.dispatch_subscription_operations(true, false))
                .await
                .unwrap();
            let settled = handler.store.get_task("caller").unwrap();
            if let Some(stopped_result) = stopped_result {
                assert_eq!(settled.runtime_handle["standInResult"], stopped_result);
                assert_eq!(settled.interaction_status, waiting.interaction_status);
                assert_eq!(
                    settled.runtime_handle["pendingAsyncQuestions"],
                    waiting.runtime_handle["pendingAsyncQuestions"]
                );
                assert_eq!(
                    settled.runtime_handle["standInResult"]["generation"],
                    waiting.runtime_handle["standInResult"]["generation"]
                );
                assert!(handler.stand_in_result_delivery(&settled).is_none());
            }
            assert_eq!(
                crate::runtime_work::handler::stand_in_role_delegation::role_assignment_status(
                    &settled
                ),
                "cancelled"
            );
        }
        assert_eq!(
            handler.store.get_task("caller").unwrap().runtime_handle["standInResult"]["status"],
            expected
        );
    }
    handler
        .turn_scheduler
        .lock()
        .unwrap()
        .release_session("other");
    assert!(!handler.drain_queued_turns().await.unwrap());
    assert!(!handler.is_busy_local_task("caller"));
}

async fn cancel_resuming_event(
    handler: &RuntimeWorkRpcHandler,
    control: &ControlContext,
    root: &std::path::Path,
    subscription: &Value,
) {
    use std::fs;
    let requests_path = root.join("requests.jsonl");
    // Dequeue has won the race. Cancel before the final native input check.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !fs::read_to_string(&requests_path)
            .unwrap_or_default()
            .contains("thread/resume")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The accepted event must reach thread/resume");
    assert!(handler.is_active_local_task("caller"));
    let cancelled = handler
        .control_operation(
            control,
            "cancel_connection_event_subscription",
            json!({"subscription_key":subscription["subscription_key"]}),
        )
        .await
        .unwrap();
    assert_eq!(cancelled["subscription"]["status"], "cancelled");
    fs::remove_file(root.join("thread_resume.hold")).unwrap();
    let key = command_journal::key("caller", subscription["operation_id"].as_str().unwrap());
    tokio::time::timeout(Duration::from_secs(10), async {
        while handler.command_journal.lock().unwrap()[&key].state
            != command_journal::CommandState::Cancelled
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The executor must acknowledge cancellation without an explicit stop");
    assert!(!fs::read_to_string(&requests_path)
        .unwrap()
        .contains("turn/start"));
    let link = handler.local_task_link("caller").unwrap();
    assert!(
        !handler.is_busy_local_task("caller"),
        "Cancelled command still owns the conversation: {:?}",
        link.execution_state
    );
    let state = link.execution_state.unwrap();
    assert_eq!(
        state.phase,
        crate::runtime_work::lifecycle::NativeExecutionPhase::Idle
    );
    assert_eq!(state.execution_outcome.as_deref(), Some("cancelled"));
}

async fn verify_point_cancellations(
    handler: &RuntimeWorkRpcHandler,
    control: &ControlContext,
    request: &Value,
    db: &rusqlite::Connection,
    database: &std::path::Path,
) {
    // Both armed waits share the observation collected earlier. Publish the
    // current health for both in one task update, without launching a turn.
    db.execute_batch(
        "CREATE TABLE observation_writes (task TEXT);
         CREATE TRIGGER count_observations AFTER UPDATE OF metadata ON runtime_work_tasks
         WHEN NEW.task_id='caller' BEGIN INSERT INTO observation_writes VALUES (NEW.task_id); END;",
    )
    .unwrap();
    Box::pin(handler.dispatch_conversation_connection_events(true, false))
        .await
        .unwrap();
    let observed = handler.store.get_task_summary("caller").unwrap();
    let armed: Vec<_> = observed.runtime_handle["connectionEventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["status"] == "armed")
        .collect();
    assert_eq!(armed.len(), 2);
    assert!(armed.iter().all(|item| item["observed_events"].is_u64()));
    assert_eq!(
        db.query_row("SELECT count(*) FROM observation_writes", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    db.execute_batch("DROP TRIGGER count_observations; DROP TABLE observation_writes;")
        .unwrap();

    // A previous release had the two recovery indexes only. Live operations
    // must still work before and during an interrupted maintenance pass.
    let path = handler.event_subscription_path();
    let events = rusqlite::Connection::open(&path).unwrap();
    events
        .execute_batch(
            "DROP INDEX records_task_active;
         DROP INDEX records_task_binding;
         DROP INDEX records_ci_settlement;
         DROP INDEX records_task_ci_waits;
         CREATE TABLE records_task_ci_waits (id INTEGER);",
        )
        .unwrap();
    handler.schedule_connection_event_indexes();
    let pending = || {
        handler
            .connection_event_store_preparation_pending
            .load(Ordering::Acquire)
    };
    assert!(pending());
    assert!(event_store::needs_preparation(&path).unwrap());
    let early = handler
        .control_operation(control, "list_connection_event_subscriptions", json!({}))
        .await
        .unwrap();
    assert_eq!(
        early["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["status"] == "armed")
            .count(),
        2
    );
    let arm = |key: &str| {
        let mut args = request.clone();
        args["subscription_key"] = json!(key);
        handler.control_operation(control, "subscribe_connection_events", args)
    };
    for key in ["third", "fourth", "fifth", "sixth"] {
        assert_eq!(arm(key).await.unwrap()["subscription"]["status"], "armed");
    }
    handler.record_stand_in_completion_outbox("caller", "done");
    Box::pin(handler.dispatch_conversation_connection_events(true, false))
        .await
        .unwrap();
    assert!(pending());
    events
        .execute_batch("DROP TABLE records_task_ci_waits;")
        .unwrap();
    let open =
        || RuntimeWorkStore::open_device(handler.store.index_path().to_owned(), database, false);
    let peer = open();
    let visible = |store: &RuntimeWorkStore| {
        let task = store.get_task_summary("caller").unwrap();
        let handle = &task.runtime_handle;
        assert_eq!(handle["standInResult"]["status"], "waiting_ci");
        assert_eq!(
            handle["standInResult"]["ciWaits"]
                .as_object()
                .unwrap()
                .len(),
            6
        );
        let items = handle["connectionEventSubscriptions"].as_array().unwrap();
        assert!(items.iter().all(Value::is_object));
        let keys = items
            .iter()
            .filter(|item| item["status"] == "armed")
            .map(|item| item["subscription_key"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            ci::wait_ids(&task).unwrap().as_object().unwrap().len(),
            keys.len()
        );
        for key in &keys {
            assert_eq!(
                ci::wait_ids(&task).unwrap()[handler.subscription_id("caller", key)],
                true
            );
        }
        (keys, task.snapshot_revision)
    };
    let (mut remaining, mut revision) = visible(&handler.store);
    assert_eq!(remaining.len(), 6);
    let cancel = |key: &str| {
        handler.control_operation(
            control,
            "cancel_connection_event_subscription",
            json!({"subscription_key":key}),
        )
    };
    // Even with the task metadata write blocked, non-final cancellations must
    // be durable, keep the original observation set and retain display order.
    db.execute_batch(
        "CREATE TRIGGER prevent_rewrite BEFORE UPDATE OF metadata ON runtime_work_tasks
        WHEN NEW.task_id='caller' BEGIN SELECT RAISE(ABORT,'task rewrite'); END;",
    )
    .unwrap();
    // Interrupt only the receipt acknowledgement, after the point removal
    // committed. Recovery must acknowledge it without projecting siblings.
    events
        .execute_batch(
            "CREATE TRIGGER interrupt_ack BEFORE UPDATE ON records
         WHEN NEW.section='operations' AND NEW.status='cancelled'
           AND json_extract(OLD.value,'$.ci_settlement_pending')=1
           AND json_extract(NEW.value,'$.ci_settlement_pending') IS NULL
         BEGIN SELECT RAISE(ABORT,'receipt interrupted'); END;",
        )
        .unwrap();
    assert_eq!(
        cancel("sixth").await.unwrap_err().code,
        "control_storage_failed"
    );
    events.execute_batch("DROP TRIGGER interrupt_ack").unwrap();
    assert!(event_store::has_pending_ci_settlement(&path, "caller").unwrap());
    Box::pin(handler.dispatch_conversation_connection_events(true, false))
        .await
        .unwrap();
    assert!(!event_store::has_pending_ci_settlement(&path, "caller").unwrap());
    for key in ["sixth", "fourth", "third"] {
        assert_eq!(
            cancel(key).await.unwrap()["subscription"]["status"],
            "cancelled"
        );
        if key == "sixth" {
            handler.prepare_connection_event_store();
            assert!(!pending());
            assert!(!event_store::needs_preparation(&path).unwrap());
        }
        // An unchanged maintenance pass must not invalidate the point index.
        let slots = || {
            handler
                .store
                .read_loaded_task("caller", |link| {
                    link.task_list_connection_events
                        .slots
                        .get()
                        .cloned()
                        .flatten()
                })
                .unwrap()
                .unwrap()
        };
        let before = slots();
        handler
            .store
            .append_codex_platform_input("caller", json!({"role":"user","content":key}))
            .unwrap();
        assert!(std::sync::Arc::ptr_eq(&before, &slots()));
        Box::pin(handler.dispatch_conversation_connection_events(true, false))
            .await
            .unwrap();
        assert!(std::sync::Arc::ptr_eq(&before, &slots()));
        remaining.retain(|other| other != key);
        let current = visible(&handler.store);
        assert_eq!(current.0, remaining);
        assert_ne!(current.1, revision);
        revision = current.1.clone();
        assert_eq!(visible(&peer), current);
        cancel(key).await.unwrap();
        assert_eq!(visible(&handler.store), current);
    }
    // A failed shutdown write must leave the removals available on restart.
    let checkpoint =
        || peer.checkpoint_ci_waits(std::time::Instant::now() + Duration::from_secs(5));
    assert!(checkpoint().is_err());
    assert_eq!(visible(&open()), visible(&handler.store));
    db.execute_batch(
        "DROP TRIGGER prevent_rewrite;
        CREATE TRIGGER interrupt_point_cancel BEFORE INSERT ON runtime_work_ci_wait_removals
        BEGIN SELECT RAISE(ABORT,'interrupted removal'); END;",
    )
    .unwrap();
    checkpoint().unwrap();
    // A reader that knows nothing about the side table sees the surviving
    // subscriptions after shutdown, even if the task is still waiting.
    let base: Vec<u8> = db
        .query_row(
            "SELECT metadata FROM runtime_work_tasks WHERE task_id='caller'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let saved: Value = serde_json::from_slice(&base).unwrap();
    assert_eq!(
        saved["runtime_handle"]["connectionEventSubscriptions"],
        handler
            .store
            .get_task_summary("caller")
            .unwrap()
            .runtime_handle["connectionEventSubscriptions"]
    );
    assert_eq!(visible(&open()), visible(&handler.store));
    assert_eq!(
        cancel("fifth").await.unwrap_err().code,
        "control_storage_failed"
    );
    assert_eq!(visible(&handler.store).0, remaining);
    db.execute_batch("DROP TRIGGER interrupt_point_cancel")
        .unwrap();
    cancel("fifth").await.unwrap();
    remaining.retain(|key| key != "fifth");
    assert_eq!(visible(&open()).0, remaining);
    assert_eq!(visible(&peer), visible(&handler.store));
}

async fn verify_reassigned_issue_listing(
    handler: &RuntimeWorkRpcHandler,
    control: &ControlContext,
    mut request: Value,
    validated: &tokio::sync::Notify,
) {
    request["git_wait"] = json!("checks");
    request["subscription_key"] = json!("active-checks");
    let armed = handler
        .control_operation(control, "subscribe_connection_events", request.clone())
        .await
        .unwrap();
    assert_eq!(armed["subscription"]["status"], "armed");
    let timer = handler
        .control_operation(
            control,
            "list_connection_event_resources",
            json!({"provider_id":timer::ID,"kind":"delay","query":"5"}),
        )
        .await
        .unwrap();
    handler
        .control_operation(
            control,
            "subscribe_connection_events",
            json!({"subscription_key":"reminder","source":timer["items"][0],"continuation":"Remind me"}),
        )
        .await
        .unwrap();
    let list =
        || handler.control_operation(control, "list_connection_event_subscriptions", json!({}));
    let before = list().await.unwrap();
    assert_eq!(before["items"].as_array().unwrap().len(), 3, "{before}");

    let origin = &control.request.extra["origin"];
    let project = origin["cloudProjectId"].as_str().unwrap();
    let id = origin["loopItemId"].as_str().unwrap();
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    // Pause activation after provider validation and start a listing behind
    // the same task gate. Neither can use the original assignment afterwards.
    request["subscription_key"] = json!("during-reassignment");
    let activation = handler.connection_observation_activations.write().await;
    let mut subscribing =
        Box::pin(handler.control_operation(control, "subscribe_connection_events", request));
    tokio::select! {
        result = &mut subscribing => panic!("Subscribe finished before activation: {result:?}"),
        signal = tokio::time::timeout(Duration::from_secs(5), validated.notified()) => {
            signal.expect("Subscription did not reach provider validation");
        },
    }
    let mut queued_list = Box::pin(list());
    assert!(futures_util::poll!(queued_list.as_mut()).is_pending());
    // Reassigning back to the same person must not revive the old assignment.
    let reassign = |assignee: i64| {
        let version = store.get_task(project, id).unwrap().version;
        store
            .update_task(
                project,
                id,
                serde_json::from_value(json!({"version":version,"assignee_user_id":assignee}))
                    .unwrap(),
            )
            .unwrap();
    };
    reassign(8);
    drop(activation);
    assert_eq!(subscribing.await.unwrap_err().code, "permission_denied");
    let id = handler.subscription_id("caller", "during-reassignment");
    event_store::read(
        &handler.event_subscription_path(),
        event_store::Scope::Row("operations", &id),
        |state| {
            assert!(state["operations"].get(&id).is_none());
            Ok(())
        },
    )
    .unwrap();
    let after_move = queued_list.await.unwrap();
    reassign(7);
    for after in [after_move, list().await.unwrap()] {
        assert_eq!(after["items"].as_array().unwrap().len(), 1, "{after}");
        assert_eq!(after["items"][0]["subscription_key"], "reminder");
    }
    for key in ["active-checks", "reminder"] {
        let result = handler
            .control_operation(
                control,
                "cancel_connection_event_subscription",
                json!({"subscription_key":key}),
            )
            .await
            .unwrap();
        assert_eq!(result["subscription"]["status"], "cancelled");
        if key == "active-checks" {
            assert_eq!(
                result["subscription"],
                json!({"subscription_key":key,"status":"cancelled"})
            );
        }
    }
}

#[test]
fn merge_subscription_replaces_legacy_heads_and_reuses_the_pr_wait() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            let link = seed(&handler, "caller");
            let app = axum::Router::new().route(
                "/wework/connections/v1/rpc",
                axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                    let result = match body["method"].as_str().unwrap() {
                        "validate" => body["input"].clone(),
                        "initializeObservation" => json!({"source":body["input"],"checkpoint":{}}),
                        method => panic!("Unexpected connection method: {method}"),
                    };
                    axum::Json(json!({"ok":true,"result":result}))
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            handler
                .configure_connection_host(json!({
                    "url":format!("http://{address}/wework/connections/v1/rpc"),
                    "token":"a".repeat(64)
                }))
                .unwrap();

            let mut request = json!({
                "subscription_key":"legacy-a", "git_wait":"merge",
                "source":{"providerId":"@wegent/dsh-connection-git/github",
                    "profile":"[\"https://github.com\",\"7\"]", "kind":"repository","id":"42",
                    "name":"org/repo","monitoredObjects":[{"entityKind":"change_request","number":1}]},
                "continuation":"Check whether the PR can be merged"
            });
            let mut source = request["source"].clone();
            source["observeCurrentStatus"] = json!(true);
            let session = session::binding(&link).unwrap();
            for (key, sha) in [("legacy-a", "a".repeat(40)), ("legacy-b", "b".repeat(40))] {
                let mut filter = conditions::resolve(&request).unwrap();
                filter["/external/payload/headRefOid"] = json!(sha);
                handler.save_event_subscription(&handler.subscription_id("caller", key), &json!({
                    "subscription_key":key, "task_id":"caller", "session":session, "source":source,
                    "match":filter, "status":"armed",
                    "intent":{"source":source,"match":filter,"continuation":request["continuation"],"wait_for_event":false},
                    "cloud_registration":{"subscription_id":key}
                })).unwrap();
            }
            let mut checks = request.clone();
            checks["subscription_key"] = json!("checks");
            checks["git_wait"] = json!("checks");
            checks["head_sha"] = json!("b".repeat(40));
            handler.control_operation(&context("caller"), "subscribe_connection_events", checks)
                .await.unwrap();

            let first = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(first["subscription"]["status"], "armed");
            assert_ne!(first["subscription"]["subscription_key"], "legacy-a");
            let retry = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(retry, first);
            request["subscription_key"] = json!("another-key");
            request["head_sha"] = json!("c".repeat(40));
            let reused = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(reused, first);

            // Repeated SHA changes using the original key must replace the active wait.
            request["subscription_key"] = json!("legacy-a");
            let mut last = first.clone();
            for sha in ["a".repeat(40), "b".repeat(40)] {
                request["settled_ci_sha"] = json!(sha);
                let next = handler.control_operation(&context("caller"), "subscribe_connection_events", request.clone()).await.unwrap();
                assert_eq!(next["subscription"]["status"], "armed");
                assert_ne!(next["subscription"]["subscription_key"], last["subscription"]["subscription_key"]);
                let retry = handler.control_operation(&context("caller"), "subscribe_connection_events", request.clone()).await.unwrap();
                assert_eq!(retry, next);
                last = next;
            }
            request["subscription_key"] = json!("another-key");
            request.as_object_mut().unwrap().remove("settled_ci_sha");
            request["continuation"] = json!("Report results without merging");
            let updated = handler.control_operation(
                &context("caller"), "subscribe_connection_events", request.clone()
            ).await.unwrap();
            assert_eq!(updated["subscription"]["continuation"], "Report results without merging");
            assert_eq!(updated["subscription"]["status"], "armed");

            let states = event_store::read(
                &handler.event_subscription_path(), event_store::Scope::Task("caller"),
                |state| Ok(state["operations"].clone()),
            ).unwrap();
            assert_eq!(states.as_object().unwrap().len(), 7);
            let first_key = first["subscription"]["subscription_key"].as_str().unwrap();
            assert_eq!(states[&handler.subscription_id("caller", first_key)]["status"], "cancelled");
            for key in ["legacy-a", "legacy-b"] {
                let retired = &states[&handler.subscription_id("caller", key)];
                assert_eq!(retired["status"], "cancelled");
                assert_eq!(retired["cloud_cancel_pending"], true);
            }
            assert_eq!(states[&handler.subscription_id("caller", "checks")]["status"], "armed");

            // The same PR and session can be used in two distinct manager decisions.
            let mut manager = link.clone();
            manager.runtime_handle["collaborationDispatchTaskId"] = json!("codex-queue-1");
            manager.runtime_handle["origin"] = json!({"dispatchRole":"manager","dispatch_kind":"collaboration_group",
                "dispatch_protocol_version":2,"cloudProjectId":"7","loopItemId":"issue","dispatchId":"d"});
            let mut caller = context("caller");
            for (turn,key) in [("caller-initial","first"),("caller-execution-783","second")] {
                caller.request.subtask_id = turn.to_owned();
                let waits = event_store::read(&handler.event_subscription_path(), event_store::Scope::Task("caller"),
                    |state| Ok(state["operations"].as_object().unwrap().clone())).unwrap();
                let wait = handler.arm_event_subscription(&caller,&manager,&waits,&request,key,
                    conditions::resolve(&request).unwrap()).await.unwrap();
                assert_eq!(wait["subscription_key"],key);
                assert_eq!(wait["status"],"armed");
                let id = handler.subscription_id("caller",key);
                let saved = event_store::read(&handler.event_subscription_path(),event_store::Scope::Row("operations",&id),
                    |state| Ok(state["operations"][&id]["manager_binding"]["event_turn"].clone())).unwrap();
                assert_eq!(saved,turn);
            }
            server.abort();
        });
}

#[test]
fn restricted_issue_and_dispatch_conversations_watch_prs_without_personal_control() {
    let _lock = crate::test_env::lock();
    let origins = [
        json!({
            "type": "issue_dispatch", "projectStore": "independent",
            "initiatedBy": "stand_in", "standInId": "@primary", "userId": 7,
            "runtimeTaskId": "caller", "publicConversation": true, "loopItemId": "issue-ind",
            "assignmentId": "assign-ind", "humanAssignmentId": "assign-ind"
        }),
        json!({
            "type": "issue_dispatch", "projectStore": "local",
            "initiatedBy": "stand_in", "standInId": "@primary", "userId": 7,
            "runtimeTaskId": "caller", "publicConversation": true, "cloudProjectId": "project", "loopItemId": "issue-1"
        }),
        json!({
            "type": "issue_dispatch", "projectStore": "local",
            "dispatchRole": "executor", "dispatchId": "dispatch-1",
            "cloudProjectId": "project", "loopItemId": "issue-2"
        }),
        json!({
            "type": "project_automation", "projectStore": "local", "executionId": 9
        }),
    ];
    for origin in origins {
        crate::test_env::runtime()
            .block_on(async {
                Box::pin(verify_preexisting_pr_failure_delivery(origin.clone(), DeliveryAction::Run)).await;

                // Confirm personal and configuration operations remain denied.
                let root = tempfile::tempdir().unwrap();
                let _env = EnvGuard::home(root.path().to_str().unwrap());
                let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
                let mut link = seed(&handler, "restricted");
                link.runtime_handle["origin"] = origin.clone();
                let mut execution = runtime_event_request_from_link(&link);
                crate::runtime_work::api_context::inject_current_session(
                    &mut execution,
                    "control-test-device",
                    "restricted",
                );
                handler.store.upsert_task(link);
                assert!(ControlContext::from_request(&execution).is_none());
                let scoped = ControlContext::for_connection_events(&execution).unwrap();
                assert!(!scoped.allows_personal_control());
                for (op, args) in [
                    ("list_conversations", json!({})),
                    (
                        "continue_conversation",
                        json!({
                            "conversation_id": workbench_control::conversation_id("control-test-device", "restricted"),
                            "message": "hijack",
                            "request_key": "k"
                        }),
                    ),
                    ("create_conversation", json!({"message": "new"})),
                    ("list_assistants", json!({})),
                    ("list_assistant_schedules", json!({"role_id": "assistant"})),
                ] {
                    let denied = handler
                        .control_operation(&scoped, op, args)
                        .await
                        .unwrap_err();
                    assert_eq!(denied.code, "permission_denied", "{origin} -> {op}");
                }
            });
    }
}

#[test]
fn antigravity_acp_conversation_arms_pr_wait_and_enqueues_wakeup_in_original_session() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let sha = "b".repeat(40);
            let observed_sha = sha.clone();
            let topic = "https://github.com/org/repo/pull/9";
            let app = axum::Router::new().route(
                "/wework/connections/v1/rpc",
                axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                    let sha = observed_sha.clone();
                    async move {
                        let input = &body["input"];
                        let result = match body["method"].as_str().unwrap() {
                            "validate" => input.clone(),
                            "initializeObservation" => json!({"checkpoint":{},"source":input}),
                            "collectObservation" => json!({"events":[{
                                "id":"acp-ci-failure","eventType":"git.event","topicId":topic,
                                "at":chrono::Utc::now().to_rfc3339(),
                                "external":{"eventType":"tracked.status","headSha":sha,
                                    "payload":{"headRefOid":sha,"statusCheckRollup":{"state":"FAILURE"},"conclusion":"failure"}}
                            }],"nextCheckpoint":{}}),
                            method => panic!("Unexpected connection method: {method}"),
                        };
                        axum::Json(json!({"ok":true,"result":result}))
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            handler
                .configure_connection_host(json!({
                    "url": format!("http://{address}/wework/connections/v1/rpc"),
                    "token": "a".repeat(64)
                }))
                .unwrap();

            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                "acp-task".into(),
                root.path().display().to_string(),
                "Antigravity PR Watch".into(),
                "acp",
            );
            link.runtime_handle = json!({
                "runtime": "acp",
                "providerInstanceId": "antigravity",
                "providerRevision": "rev-1",
                "executorSession": {"sessionId": "ag-session-1", "modelId": "gemini-pro"},
                "modelSelection": {"modelName": "gemini-pro", "modelType": "runtime", "options": {"providerInstanceId": "antigravity", "nativeModelId": "gemini-pro"}},
                "origin": {
                    "type": "issue_dispatch", "projectStore": "local",
                    "dispatchRole": "executor", "dispatchId": "dispatch-acp",
                    "cloudProjectId": "project", "loopItemId": "issue-acp"
                },
                "executionRequest": {
                    "user_id": 7,
                    "model_config": {"model_id": "gemini-pro"}
                }
            });
            let mut execution = runtime_event_request_from_link(&link);
            crate::runtime_work::api_context::inject_current_session(
                &mut execution,
                "control-test-device",
                "acp-task",
            );
            handler.store.upsert_task(link);

            // Simulate busy turn so wakeup enqueues durably without launching the external binary.
            handler.turn_scheduler.lock().unwrap().active_task_ids.insert(
                "acp-task".into(),
                RuntimeTaskKind::Personal.into(),
            );

            let goal = handler
                .get_task_goal(json!({"taskId": "acp-task"}))
                .await
                .unwrap();
            assert_eq!(goal["accepted"], true);
            assert!(goal["goal"].is_null());

            let scoped = ControlContext::for_connection_events(&execution).unwrap();
            assert!(!scoped.allows_personal_control());
            let request = json!({
                "subscription_key": "acp-pr-watch",
                "git_wait": "merge",
                "head_sha": sha,
                "wait_for_event": true,
                "source": {
                    "providerId": "@wegent/dsh-connection-git/github",
                    "profile": "[\"https://github.com\",\"7\"]",
                    "kind": "repository", "id": "42", "name": "org/repo", "transport": "cli",
                    "monitoredObjects": [{"entityKind": "change_request", "number": 9}]
                },
                "continuation": "Fix the failing CI check in Antigravity"
            });
            let subscribed = handler
                .control_operation(&scoped, "subscribe_connection_events", request)
                .await
                .unwrap();
            assert_eq!(subscribed["subscription"]["status"], "armed");

            let id = handler.subscription_id("acp-task", "acp-pr-watch");
            let saved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            assert_eq!(
                saved["session"],
                json!({"engine": "Acp", "id": "ag-session-1"})
            );

            handler
                .poll_conversation_connection_events(true)
                .await
                .unwrap();
            handler
                .poll_conversation_connection_events(true)
                .await
                .unwrap();

            let queued = handler.turn_scheduler.lock().unwrap().queued_turns.snapshot();
            assert_eq!(queued.len(), 1);
            assert_eq!(queued[0].local_task_id, "acp-task");
            assert_eq!(queued[0].runtime, "acp");
            assert_eq!(queued[0].request.extra["origin"]["dispatchRole"], "executor");
            assert!(queued[0]
                .request
                .prompt
                .as_str()
                .unwrap()
                .contains("Fix the failing CI check in Antigravity"));
            assert!(queued[0]
                .request
                .prompt
                .as_str()
                .unwrap()
                .contains("acp-ci-failure"));

            let denied = handler
                .control_operation(&scoped, "list_conversations", json!({}))
                .await
                .unwrap_err();
            assert_eq!(denied.code, "permission_denied");
            server.abort();
        });
}

#[test]
fn reassigned_stand_in_issue_allows_scoped_timer_while_blocking_ci_waits() {
    let _lock = crate::test_env::lock();
    crate::test_env::runtime()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env = EnvGuard::home(root.path().to_str().unwrap());
            let app = axum::Router::new()
                .route(
                    "/api/users/me",
                    axum::routing::get(|| async { axum::Json(json!({"id": 7})) }),
                )
                .route(
                    "/api/v1/runtime-tasks/cloud-context",
                    axum::routing::get(|| async {
                        (
                            axum::http::StatusCode::FORBIDDEN,
                            axum::Json(json!({"detail": "forbidden"})),
                        )
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

            let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
            *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
                backend_url: format!("http://{address}"),
                auth_token: "test-session".into(),
                authenticated_user_id: Some(7),
                ..Default::default()
            });
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let mut settings = store.personal_stand_in(7, "control-test-device").unwrap();
            settings["primary"] = json!({
                "enabled": true,
                "prompt": "Review",
                "preferences": "",
                "collaboration": {
                    "enabled": true,
                    "allProjects": true,
                    "projects": [],
                    "excludedProjects": [],
                    "tags": [],
                    "policy": {"automatic": true, "askBeforeAct": true}
                }
            });
            store
                .save_personal_stand_in(7, "control-test-device", settings)
                .unwrap();
            let project = store
                .create_project(serde_json::from_value(json!({"name": "Local Review"})).unwrap())
                .unwrap();
            let issue = store
                .create_task(
                    &project.id,
                    serde_json::from_value(json!({"title": "Reassigned", "assignee_user_id": 99}))
                        .unwrap(),
                )
                .unwrap();
            let origin = json!({
                "type": "issue_dispatch",
                "projectStore": "local",
                "initiatedBy": "stand_in",
                "standInId": "@primary",
                "userId": 7,
                "deviceId": "control-test-device",
                "runtimeTaskId": "caller",
                "publicConversation": true,
                "trigger": "assignment",
                "cloudProjectId": project.id,
                "loopItemId": issue.id,
                "humanAssignmentId": format!("{}-1", issue.id)
            });
            let mut link = seed(&handler, "caller");
            link.thread_id = Some("c0dd0000-0000-4000-8000-000000000009".into());
            link.runtime_handle = json!({
                "runtime": "codex",
                "origin": origin,
                "changeRequests": [GITHUB_PR],
                "executionRequest": {
                    "user_id": 7,
                    "bot": [{"shell_type": "Codex"}],
                    "model_config": {"model_id": "gpt-test", "api_key": "synthetic-key"}
                }
            });
            let mut execution = runtime_event_request_from_link(&link);
            crate::runtime_work::api_context::inject_current_session(
                &mut execution,
                "control-test-device",
                "caller",
            );
            let control = ControlContext::for_connection_events(&execution).unwrap();
            assert!(control.ci_only());
            handler.store.upsert_task(link);
            let identity =
                crate::runtime_work::handler::stand_in_task_permissions::issue_conversation_identity(
                    &execution.extra["origin"],
                );
            handler
                .store
                .bind_issue_conversation(&identity, "caller")
                .unwrap();

            // Reassigned Issue still exposes wework/timer, but excludes Git CI providers.
            let providers = handler
                .control_operation(&control, "list_connection_event_providers", json!({}))
                .await
                .unwrap();
            assert_eq!(
                providers["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                vec![timer::ID]
            );
            let timer_provider = handler
                .control_operation(
                    &control,
                    "list_connection_event_providers",
                    json!({"provider_id": timer::ID}),
                )
                .await
                .unwrap();
            assert_eq!(timer_provider["items"][0]["id"], timer::ID);

            let ci_denied = handler
                .control_operation(
                    &control,
                    "list_connection_event_resources",
                    json!({
                        "provider_id": "@wegent/dsh-connection-git/github",
                        "kind": "repository",
                        "query": json!({"instance":"https://github.com","repository":"org/repo","monitoredObjects":[{"entityKind":"change_request","number":1}]}).to_string()
                    }),
                )
                .await
                .unwrap_err();
            assert_eq!(ci_denied.code, "permission_denied");
            assert_eq!(ci_denied.message, "Issue is no longer assigned to you");

            let resources = handler
                .control_operation(
                    &control,
                    "list_connection_event_resources",
                    json!({"provider_id": timer::ID, "kind": "delay", "query": "0.05"}),
                )
                .await
                .unwrap();
            let source = resources["items"][0].clone();
            assert_eq!(source["providerId"], timer::ID);

            // Arm two timers: verify listing, cancellation, and busy queueing without ci_binding.
            let armed = handler
                .control_operation(
                    &control,
                    "subscribe_connection_events",
                    json!({
                        "subscription_key": "timer-run",
                        "source": source,
                        "continuation": "Continue after timer"
                    }),
                )
                .await
                .unwrap();
            assert_eq!(armed["subscription"]["status"], "armed");
            assert_eq!(armed["subscription"]["timeout_seconds"], 3);
            let armed_cancel = handler
                .control_operation(
                    &control,
                    "subscribe_connection_events",
                    json!({
                        "subscription_key": "timer-cancel",
                        "source": source,
                        "continuation": "Cancel me"
                    }),
                )
                .await
                .unwrap();
            assert_eq!(armed_cancel["subscription"]["status"], "armed");

            let saved_task = handler.store.get_task("caller").unwrap();
            assert!(!ci::waiting(&saved_task));

            let listed = handler
                .control_operation(&control, "list_connection_event_subscriptions", json!({}))
                .await
                .unwrap();
            let listed_keys: Vec<_> = listed["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["subscription_key"].as_str().unwrap())
                .collect();
            assert!(listed_keys.contains(&"timer-run"));
            assert!(listed_keys.contains(&"timer-cancel"));

            let cancelled = handler
                .control_operation(
                    &control,
                    "cancel_connection_event_subscription",
                    json!({"subscription_key": "timer-cancel"}),
                )
                .await
                .unwrap();
            assert_eq!(cancelled["subscription"]["status"], "cancelled");

            // Expire the timer while the conversation is actively busy and verify delivery queues.
            let id = handler.subscription_id("caller", "timer-run");
            let mut record = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            assert!(record.get("ci_binding").is_none());
            record["source"]["enabledAfter"] = json!("2020-01-01T00:00:00Z");
            handler.save_event_subscription(&id, &record).unwrap();

            handler
                .turn_scheduler
                .lock()
                .unwrap()
                .active_task_ids
                .insert("caller".into(), RuntimeTaskKind::Personal.into());
            let snapshot = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            handler
                .poll_conversation_subscription(&id, snapshot)
                .await
                .unwrap();

            let delivered = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"][&id].clone()),
            )
            .unwrap();
            assert_eq!(delivered["status"], "delivered");
            let op_id = delivered["operation_id"].as_str().unwrap();
            let current_task = handler.store.get_task("caller").unwrap();
            handler
                .validate_event_input_session("caller", Some(op_id), &current_task)
                .unwrap();

            let queued = handler
                .turn_scheduler
                .lock()
                .unwrap()
                .queued_turns
                .snapshot();
            assert_eq!(queued.len(), 1);
            assert_eq!(queued[0].request.extra["runtime_command_id"], json!(op_id));
            assert_eq!(
                queued[0].request.extra.get(ci::TIMER_EVENT_MARKER),
                Some(&json!(true))
            );
            assert!(!ci::is_ci_input(&queued[0].request));

            // Forging TIMER_EVENT_MARKER via payload metadata is stripped, and stand_in_task
            // can never bypass ci::is_ci_input even if the marker were set directly.
            let mut forged = execution.clone();
            forged
                .extra
                .insert(ci::TIMER_EVENT_MARKER.into(), json!(true));
            apply_runtime_payload_metadata(
                &mut forged,
                &json!({"resourceEventKeys": ["a".repeat(64)]}),
            );
            assert!(forged.extra.get(ci::TIMER_EVENT_MARKER).is_none());
            assert!(ci::is_ci_input(&forged));

            let mut stand_in_task = ExecutionRequest::default();
            stand_in_task.extra.insert(
                "origin".into(),
                json!({"type": "stand_in_task", "sourceTaskId": "parent"}),
            );
            stand_in_task
                .extra
                .insert("resource_event_keys".into(), json!(["a".repeat(64)]));
            stand_in_task
                .extra
                .insert(ci::TIMER_EVENT_MARKER.into(), json!(true));
            assert!(ci::is_ci_input(&stand_in_task));

            // Independent-Issue comment conversations (publicConversation: false) also
            // retain scoped wework/timer while denying GitHub/GitLab CI waits.
            let private_issue_origin = json!({
                "type": "issue_dispatch",
                "projectStore": "independent",
                "initiatedBy": "stand_in",
                "standInId": "@primary",
                "userId": 7,
                "deviceId": "control-test-device",
                "runtimeTaskId": "private-issue",
                "publicConversation": false,
                "trigger": "comment",
                "loopItemId": "issue-private-comment"
            });
            let mut private_link = seed(&handler, "private-issue");
            private_link.runtime_handle = json!({
                "runtime": "codex",
                "origin": private_issue_origin,
                "executionRequest": {
                    "user_id": 7,
                    "bot": [{"shell_type": "Codex"}],
                    "model_config": {"model_id": "gpt-test", "api_key": "synthetic-key"}
                }
            });
            let mut private_exec = runtime_event_request_from_link(&private_link);
            crate::runtime_work::api_context::inject_current_session(
                &mut private_exec,
                "control-test-device",
                "private-issue",
            );
            let private_control = ControlContext::for_connection_events(&private_exec).unwrap();
            assert!(private_control.ci_only());
            handler.store.upsert_task(private_link);
            let private_timer = handler
                .control_operation(
                    &private_control,
                    "list_connection_event_resources",
                    json!({"provider_id": timer::ID, "kind": "delay", "query": "0.05"}),
                )
                .await
                .unwrap();
            assert_eq!(private_timer["items"][0]["providerId"], timer::ID);
            let private_ci_denied = handler
                .control_operation(
                    &private_control,
                    "list_connection_event_resources",
                    json!({
                        "provider_id": "@wegent/dsh-connection-git/github",
                        "kind": "repository",
                        "query": json!({"instance":"https://github.com","repository":"org/repo","monitoredObjects":[{"entityKind":"change_request","number":1}]}).to_string()
                    }),
                )
                .await
                .unwrap_err();
            assert_eq!(private_ci_denied.code, "permission_denied");

            // A failed or cancelled prior turn on a stand-in Issue conversation must not
            // trap a wework/timer in an error loop or block UI cancellation of timers/CI waits.
            for prior_status in ["failed", "cancelled"] {
                let timer_key = format!("timer-after-{prior_status}");
                let ci_key = format!("ci-after-{prior_status}");
                handler.store.update_task("caller", |link| {
                    link.status = prior_status.into();
                });
                let armed_after = handler
                    .control_operation(
                        &control,
                        "subscribe_connection_events",
                        json!({
                            "subscription_key": timer_key,
                            "source": source,
                            "continuation": "Timer after prior turn failure"
                        }),
                    )
                    .await
                    .unwrap();
                assert_eq!(armed_after["subscription"]["status"], "armed");
                let ui_cancelled_timer = handler
                    .cancel_connection_subscription_from_ui(json!({
                        "taskId": "caller",
                        "subscriptionKey": timer_key
                    }))
                    .await
                    .unwrap();
                assert_eq!(ui_cancelled_timer["subscription"]["status"], "cancelled");

                let ci_id = handler.subscription_id("caller", &ci_key);
                let saved_link = handler.store.get_task("caller").unwrap();
                handler
                    .save_event_subscription(
                        &ci_id,
                        &json!({
                            "subscription_key": ci_key,
                            "task_id": "caller",
                            "device_id": "control-test-device",
                            "ci_binding": ci::binding(&saved_link).unwrap(),
                            "session": session::binding(&saved_link).unwrap(),
                            "source": {"providerId": "@wegent/dsh-connection-git/github", "name": "org/repo"},
                            "status": "armed",
                            "wait_for_event": true,
                            "continuation": "Check CI"
                        }),
                    )
                    .unwrap();
                let ui_cancelled_ci = handler
                    .cancel_connection_subscription_from_ui(json!({
                        "taskId": "caller",
                        "subscriptionKey": ci_key
                    }))
                    .await
                    .unwrap();
                assert_eq!(ui_cancelled_ci["subscription"]["status"], "cancelled");

                let deliver_key = format!("timer-deliver-{prior_status}");
                handler
                    .control_operation(
                        &control,
                        "subscribe_connection_events",
                        json!({
                            "subscription_key": deliver_key,
                            "source": source,
                            "continuation": "Deliver after failed turn"
                        }),
                    )
                    .await
                    .unwrap();
                let deliver_id = handler.subscription_id("caller", &deliver_key);
                let mut deliver_rec = event_store::read(
                    &handler.event_subscription_path(),
                    event_store::Scope::Row("operations", &deliver_id),
                    |state| Ok(state["operations"][&deliver_id].clone()),
                )
                .unwrap();
                deliver_rec["source"]["enabledAfter"] = json!("2020-01-01T00:00:00Z");
                handler
                    .save_event_subscription(&deliver_id, &deliver_rec)
                    .unwrap();
                let deliver_snap = event_store::read(
                    &handler.event_subscription_path(),
                    event_store::Scope::Row("operations", &deliver_id),
                    |state| Ok(state["operations"][&deliver_id].clone()),
                )
                .unwrap();
                handler
                    .poll_conversation_subscription(&deliver_id, deliver_snap)
                    .await
                    .unwrap();
                let delivered_after = event_store::read(
                    &handler.event_subscription_path(),
                    event_store::Scope::Row("operations", &deliver_id),
                    |state| Ok(state["operations"][&deliver_id].clone()),
                )
                .unwrap();
                assert_eq!(delivered_after["status"], "delivered");
            }

            // A cloud-project stand-in Issue CI wait cannot be cancelled when Backend
            // cloud-context denies access; the armed subscription must remain preserved.
            let cloud_origin = json!({
                "type": "issue_dispatch",
                "projectStore": "cloud",
                "initiatedBy": "stand_in",
                "standInId": "@primary",
                "userId": 7,
                "deviceId": "control-test-device",
                "runtimeTaskId": "cloud-issue",
                "publicConversation": true,
                "trigger": "assignment",
                "cloudProjectId": "cloud-project-1",
                "loopItemId": "cloud-issue-1",
                "humanAssignmentId": "cloud-assign-1"
            });
            let mut cloud_link = seed(&handler, "cloud-issue");
            cloud_link.thread_id = Some("c0dd0000-0000-4000-8000-000000000010".into());
            cloud_link.runtime_handle = json!({
                "runtime": "codex",
                "cloudProjectId": "cloud-project-1",
                "origin": cloud_origin,
                "executionRequest": {
                    "user_id": 7,
                    "backend_url": format!("http://{address}"),
                    "bot": [{"shell_type": "Codex"}],
                    "model_config": {"model_id": "gpt-test", "api_key": "synthetic-key"}
                }
            });
            handler.store.upsert_task(cloud_link.clone());
            let cloud_ci_id = handler.subscription_id("cloud-issue", "cloud-ci");
            handler
                .save_event_subscription(
                    &cloud_ci_id,
                    &json!({
                        "subscription_key": "cloud-ci",
                        "task_id": "cloud-issue",
                        "device_id": "control-test-device",
                        "ci_binding": ci::binding(&cloud_link).unwrap(),
                        "session": session::binding(&cloud_link).unwrap(),
                        "source": {"providerId": "@wegent/dsh-connection-git/github", "name": "org/repo"},
                        "status": "armed",
                        "wait_for_event": true,
                        "continuation": "Check CI"
                    }),
                )
                .unwrap();
            let cloud_cancel_denied = handler
                .cancel_connection_subscription_from_ui(json!({
                    "taskId": "cloud-issue",
                    "subscriptionKey": "cloud-ci"
                }))
                .await
                .unwrap_err();
            assert_eq!(cloud_cancel_denied.code, "permission_denied");
            let preserved = event_store::read(
                &handler.event_subscription_path(),
                event_store::Scope::Row("operations", &cloud_ci_id),
                |state| Ok(state["operations"][&cloud_ci_id].clone()),
            )
            .unwrap();
            assert_eq!(preserved["status"], "armed");
            server.abort();
        });
}

#[test]
fn tightened_source_task_confirmation_preserves_ci_identity_and_blocks_relaxation() {
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _env = EnvGuard::home(root.path().to_str().unwrap());
    let handler = RuntimeWorkRpcHandler::new("control-test-device", "/bin/false");
    let mut link = seed(&handler, "source-worker");
    link.thread_id = Some("c0dd0000-0000-4000-8000-000000000099".into());
    let origin = json!({
        "type": "stand_in_task",
        "initiatedBy": "stand_in",
        "standInId": "@primary",
        "userId": 7,
        "deviceId": "control-test-device",
        "sourceTaskId": "source-parent",
        "askBeforeAct": false
    });
    let delegation = json!({
        "userId": 7,
        "sourceTaskId": "source-parent",
        "sourceMessageId": "msg-1",
        "askBeforeAct": false
    });
    link.runtime_handle = json!({
        "runtime": "codex",
        "origin": origin,
        "executionRequest": {
            "user_id": 7,
            "standInDelegation": delegation,
            "bot": [{"shell_type": "Codex"}]
        }
    });
    handler.store.upsert_task(link.clone());

    let mut tightened = runtime_event_request_from_link(&link);
    crate::runtime_work::api_context::inject_current_session(
        &mut tightened,
        "control-test-device",
        "source-worker",
    );
    tightened.extra.get_mut("origin").unwrap()["askBeforeAct"] = json!(true);
    tightened.extra.get_mut("standInDelegation").unwrap()["askBeforeAct"] = json!(true);
    let context = ControlContext::for_connection_events(&tightened).unwrap();
    handler
        .validate_connection_events_context(&context)
        .unwrap();
    handler.check_ci_identity(&context, &link).unwrap();

    // Altering any other standInDelegation field remains denied.
    let mut forged = tightened.clone();
    forged.extra.get_mut("standInDelegation").unwrap()["sourceMessageId"] = json!("msg-2");
    let forged_ctx = ControlContext::for_connection_events(&forged).unwrap();
    assert_eq!(
        handler
            .validate_connection_events_context(&forged_ctx)
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        handler
            .check_ci_identity(&forged_ctx, &link)
            .unwrap_err()
            .code,
        "permission_denied"
    );

    // Relaxing askBeforeAct from true to false remains denied.
    let mut strict_link = link.clone();
    strict_link.runtime_handle["origin"]["askBeforeAct"] = json!(true);
    strict_link.runtime_handle["executionRequest"]["standInDelegation"]["askBeforeAct"] =
        json!(true);
    handler.store.upsert_task(strict_link.clone());
    let mut relaxed = runtime_event_request_from_link(&strict_link);
    crate::runtime_work::api_context::inject_current_session(
        &mut relaxed,
        "control-test-device",
        "source-worker",
    );
    relaxed.extra.get_mut("standInDelegation").unwrap()["askBeforeAct"] = json!(false);
    let relaxed_ctx = ControlContext::for_connection_events(&relaxed).unwrap();
    assert_eq!(
        handler
            .validate_connection_events_context(&relaxed_ctx)
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        handler
            .check_ci_identity(&relaxed_ctx, &strict_link)
            .unwrap_err()
            .code,
        "permission_denied"
    );
}
