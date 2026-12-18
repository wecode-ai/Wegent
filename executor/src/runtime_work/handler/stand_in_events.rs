//! Wework forwards received assignment notifications through the existing local RPC.
use super::stand_in::settings_error;
use super::*;
use crate::task_runtime::personal_stand_in::IssueIntakeTrigger;

impl RuntimeWorkRpcHandler {
    pub(super) async fn handle_stand_in_assignment(
        &self,
        payload: Value,
    ) -> Result<(), AppIpcError> {
        let connection = self.backend_connection_snapshot()?.ok_or_else(|| {
            AppIpcError::new("cloud_unavailable", "Cloud connection is unavailable")
        })?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let id = store
            .queue_stand_in_dispatch(&json!({
                "backendUrl":connection.backend_url,"deviceId":self.device_id,
                "userId":payload["recipientUserId"],"notification":payload
            }))
            .map_err(settings_error)?;
        let result = self.process_stand_in_assignment(payload).await;
        self.settle_stand_in_dispatches(&[id], result.as_ref().err());
        result
    }

    pub(super) async fn process_stand_in_assignment(
        &self,
        payload: Value,
    ) -> Result<(), AppIpcError> {
        if payload["commentId"].is_string() {
            return self.process_stand_in_issue_mention(payload).await;
        }
        if let Some(issue_id) = payload["personalIssueId"].as_str() {
            return self
                .process_personal_issue_assignment(&payload, issue_id)
                .await;
        }
        let (Some(project), Some(issue_id), Some(assignment)) = (
            payload["projectId"].as_str(),
            payload["itemId"].as_str(),
            payload["assignmentId"].as_str(),
        ) else {
            self.log_stand_in_decision(&json!({}), &json!({}), "notification_identity_missing", json!({"hasProjectId":payload["projectId"].is_string(),"hasItemId":payload["itemId"].is_string(),"hasAssignmentId":payload["assignmentId"].is_string()}));
            return Ok(());
        };
        let context = json!({"projectId":project,"userId":payload["recipientUserId"]});
        let event_issue = json!({"id":issue_id,"human_task_binding":{"assignmentId":assignment}});
        self.log_stand_in_decision(&context, &event_issue, "notification_received", json!({}));
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let personal = store
            .all_personal_stand_ins(&self.device_id)
            .map_err(settings_error)?;
        let Some(user) = payload["recipientUserId"].as_i64() else {
            return Ok(());
        };
        let account = self.cloud_assistant_account().await?;
        let project_configs = self
            .cloud_issue_intake_configs_with_account(
                &personal,
                user,
                project,
                issue_id,
                IssueIntakeTrigger::Assignment,
                account.as_ref(),
            )
            .await?;
        let configs: Vec<Value> = project_configs
            .iter()
            .filter(|config| {
                config["enabled"] == true
                    && config["handlingPolicy"]["automatic"] != false
                    && config["userId"] == payload["recipientUserId"]
            })
            .cloned()
            .collect();
        if configs.is_empty() {
            if account
                .as_ref()
                .is_some_and(|account| !self.cloud_account_has_any_role_here(account))
            {
                self.log_stand_in_decision(
                    &context,
                    &event_issue,
                    "device_not_authorized_by_account",
                    json!({}),
                );
                return Ok(());
            }
            self.record_assignment_policy_block(
                &context,
                issue_id,
                assignment,
                "no_authorized_assistant",
            )
            .await?;
            self.log_stand_in_decision(
                &context,
                &event_issue,
                "no_automatic_project_role",
                json!({"personalSettingsCount":personal.len(),"projectRoles":project_configs.iter().map(|role|json!({"roleId":role["id"],"userId":role["userId"],"enabled":role["enabled"],"automatic":role["handlingPolicy"]["automatic"]})).collect::<Vec<_>>()}),
            );
            return Ok(());
        }
        self.verify_runtime_user(&configs[0]).await?;
        let issue = self
            .runtime_http(
                reqwest::Method::GET,
                &format!("/v1/loop-items/{issue_id}"),
                None,
            )
            .await?;
        // An event is a hint, never authority to run a stale or reassigned Issue.
        if issue["cloud_project_id"] != project
            || issue["human_task_binding"]["assignmentId"] != assignment
        {
            self.log_stand_in_decision(&context, &issue, "notification_assignment_mismatch", json!({
                "notificationAssignmentId":assignment,"actualProjectId":issue["cloud_project_id"]
            }));
            return Ok(());
        }
        let matched = super::personal_stand_in::match_personal_roles(&configs, &issue);
        if matched.automatic_role.is_none() {
            self.record_assignment_policy_block(&context, issue_id, assignment, "tag_mismatch")
                .await?;
            self.log_stand_in_decision(&context, &issue, "no_matching_role_tags", json!({}));
            return Ok(());
        }
        let binding = &issue["human_task_binding"];
        let already_handled = if matched.roles.len() > 1 {
            self.store
                .accepted_matching_role(&matched.roles, &issue, binding)
                .is_some()
        } else {
            matched.automatic_role.is_some_and(|role| {
                self.stand_in_assignment_is_handled(
                    role,
                    &self.stand_in_task_id(role, &issue),
                    binding,
                )
            })
        };
        if already_handled {
            self.log_stand_in_decision(&context, &issue, "assignment_already_handled", json!({}));
            return Ok(());
        }

        // Explicit assignments use the existing native dispatch lifecycle, including
        // devices without a DSH host. Ordinary source events remain plugin-routed.
        self.start_cloud_stand_in_with_roles(&configs, &issue)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};
    use std::sync::atomic::AtomicUsize;

    struct Fixture {
        _root: tempfile::TempDir,
        handler: RuntimeWorkRpcHandler,
        server: tokio::task::JoinHandle<()>,
        assignments: Arc<AtomicUsize>,
        bindings: Arc<AtomicUsize>,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    async fn fixture(created_at: &str) -> Fixture {
        let assignments = Arc::new(AtomicUsize::new(0));
        let bindings = Arc::new(AtomicUsize::new(0));
        let assignment_calls = assignments.clone();
        let binding_calls = bindings.clone();
        let created_at = created_at.to_owned();
        let router = Router::new()
            .route("/api/users/me", get(|| async { Json(json!({"id":7})) }))
            .route("/api/v1/loop-items/issue", get(|| async { Json(json!({"id":"issue","cloud_project_id":"project","assignee_user_id":7,"human_task_binding":{"humanAssignmentId":"human","assignmentId":"assignment"}})) }))
            .route("/api/v1/loop-items/issue/assignments", get(move || {
                assignment_calls.fetch_add(1, Ordering::SeqCst);
                let timestamp = created_at.clone();
                async move { Json(json!({"items":[{"id":"assignment","status":"active","created_at":timestamp}]})) }
            }))
            .route("/api/v1/loop-items/issue/tasks", get(move || {
                binding_calls.fetch_add(1, Ordering::SeqCst);
                async { Json(json!([{"human_assignment_id":"human","device_id":"other","task_id":"stand-in-human-default"}])) }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async { axum::serve(listener, router).await.unwrap() });
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime-index.json"));
        handler.worktrees = WorktreeManager::new(root.path().join("worktrees.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        handler.backend_connection = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: url,
            auth_token: "test".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        })));
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store.save_stand_in_settings("project", 7, json!({"projectStore":"cloud","enabled":true,"prompt":"Review","executionDeviceId":"mac","version":0})).unwrap();
        Fixture {
            _root: root,
            handler,
            server,
            assignments,
            bindings,
        }
    }

    fn notification() -> Value {
        json!({"method":"runtime.stand_in.assignment","payload":{"projectId":"project","itemId":"issue","assignmentId":"assignment","recipientUserId":7}})
    }

    #[tokio::test]
    async fn explicit_assignment_cannot_overwrite_a_binding_on_another_device() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 1);
        let store = LocalTaskStore::open(fixture.handler.task_store_path.as_ref()).unwrap();
        assert!(store.stand_in_events(7).unwrap().is_empty());
        assert!(fixture.handler.local_task_links(true).is_empty());

        let error = fixture
            .handler
            .handle_runtime_rpc(json!({
                "method": "runtime.stand_in.run",
                "payload": {
                    "projectId": "project", "issueId": "issue", "userId": 7,
                    "projectStore": "cloud", "standInId": "default"
                }
            }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "wrong_device");
        assert_eq!(
            error.message,
            "Open the existing Issue conversation on its owning device"
        );
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 2);
        assert!(fixture.handler.local_task_links(true).is_empty());
    }

    #[tokio::test]
    async fn explicit_assignments_ignore_ordinary_source_delay_without_a_plugin_host() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        let store = LocalTaskStore::open(fixture.handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"][0]["collaboration"]["policy"]["immediate"] = json!(false);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        for _ in 0..2 {
            fixture
                .handler
                .handle_runtime_rpc(notification())
                .await
                .unwrap();
        }
        assert!(store.stand_in_events(7).unwrap().is_empty());
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 2);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 2);
        assert!(fixture.handler.local_task_links(true).is_empty());
    }

    #[tokio::test]
    async fn received_notification_dispatches_once_and_local_discovery_stays_local() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 1);
        assert!(fixture
            .handler
            .local_task_link("stand-in-human-default")
            .is_none());
        // Local discovery cannot issue cloud requests, even with cloud roles enabled.
        for _ in 0..3 {
            assert!(fixture
                .handler
                .local_stand_in_projects()
                .unwrap()
                .is_empty());
        }
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stale_notifications_and_other_accounts_never_query_assignments() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        let mut stale = notification();
        stale["payload"]["assignmentId"] = json!("superseded");
        fixture.handler.handle_runtime_rpc(stale).await.unwrap();
        let mut other_user = notification();
        other_user["payload"]["recipientUserId"] = json!(8);
        fixture
            .handler
            .handle_runtime_rpc(other_user)
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 0);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 0);
        let store = LocalTaskStore::open(fixture.handler.task_store_path.as_ref()).unwrap();
        assert!(store.pending_assignment_receipts().unwrap().is_empty());
        assert!(fixture.handler.local_task_links(true).is_empty());
    }

    #[tokio::test]
    async fn disabled_assistant_records_policy_block_for_its_own_recipient() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        let store = LocalTaskStore::open(fixture.handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"][0]["collaboration"]["enabled"] = json!(false);
        store.save_personal_stand_in(7, "mac", settings).unwrap();

        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();

        let receipts = store.pending_assignment_receipts().unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].1["userId"], 7);
        assert_eq!(receipts[0].1["assignmentId"], "assignment");
        assert_eq!(receipts[0].1["dispatch"]["state"], "blocked_policy");
        assert_eq!(
            receipts[0].1["dispatch"]["reasonCode"],
            "no_authorized_assistant"
        );
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 0);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 0);
        assert!(fixture.handler.local_task_links(true).is_empty());
    }

    #[tokio::test]
    async fn notification_does_not_bypass_enable_time_or_restart_a_local_task() {
        let fixture = fixture("2020-01-01T00:00:00Z").await;
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 0);
        fixture.handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "stand-in-human-default".into(),
            status: "failed".into(),
            runtime_handle: json!({"origin":{"type":"issue_dispatch","initiatedBy":"stand_in","standInId":"default","userId":7,"projectStore":"cloud","cloudProjectId":"project","loopItemId":"issue","humanAssignmentId":"human"}}),
            ..RuntimeTaskLink::default()
        });
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn high_priority_tombstone_does_not_block_eligible_lower_priority_role() {
        let fixture = fixture("2099-01-01T00:00:00Z").await;
        let store = LocalTaskStore::open(fixture.handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let eligible = settings["roles"][0].clone();
        let mut higher = eligible.clone();
        higher["id"] = json!("later");
        higher["name"] = json!("Later");
        settings["roles"] = json!([higher, eligible]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let db = rusqlite::Connection::open(fixture.handler.task_store_path.as_ref()).unwrap();
        assert_eq!(
            db.execute(
                "UPDATE loop_items SET metadata=json_set(metadata,'$.roles[0].enabledAfter',?1,'$.roles[0].projectBoundaries[0].enabledAfter',?1) WHERE resource_type='personal_stand_in'",
                ["2099-06-01T00:00:00Z"],
            )
            .unwrap(),
            1
        );
        fixture
            .handler
            .store
            .mark_deleted_archived_task_ids(["stand-in-human-later".into()])
            .unwrap();

        // A tombstone on an ineligible higher-priority role must not stop the eligible fallback role.
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 1);

        // Once the eligible fallback role itself has a tombstone, stop before querying task bindings.
        fixture
            .handler
            .store
            .mark_deleted_archived_task_ids(["stand-in-human-default".into()])
            .unwrap();
        fixture
            .handler
            .handle_runtime_rpc(notification())
            .await
            .unwrap();
        assert_eq!(fixture.assignments.load(Ordering::SeqCst), 2);
        assert_eq!(fixture.bindings.load(Ordering::SeqCst), 1);
    }
}
