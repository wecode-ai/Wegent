use super::*;
use crate::runtime_work::handler::tests::{install_native_history, ScalarEnv};

#[test]
fn native_task_lookup_does_not_recover_a_codex_conversation() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env: Vec<_> = ["WEGENT_EXECUTOR_HOME", "CODEX_HOME", "WEGENT_CODEX_HOME"]
                .into_iter()
                .map(|key| ScalarEnv::set(key, root.path().to_str().unwrap()))
                .collect();
            let mut handler = RuntimeWorkRpcHandler::new("catalog-device", "/bin/false");
            install_native_history(&mut handler, root.path(), vec![], None);
            let thread = "019f933f-bf0d-72e3-b366-a6539ab00bcf";
            fs::write(
                root.path().join("thread_list.json"),
                json!({"data":[{"id":thread,"cwd":"/tmp/project"}]}).to_string(),
            )
            .unwrap();

            let request =
                json!({"address":{"taskId":thread,"runtime":"acp","workspacePath":"/tmp/project"}});
            let missing = handler
                .task_link_from_payload(&request, false)
                .await
                .unwrap_err();
            assert_eq!(missing.code, "not_found");
            assert!(handler
                .recover_send_task_link(&request, thread, None)
                .await
                .is_none());

            let link = handler
                .task_link_from_payload(&json!({"taskId":thread}), false)
                .await
                .unwrap();
            assert_eq!(link.thread_id.as_deref(), Some(thread));
            assert_eq!(link.runtime, "codex");
            handler.codex_app_server.restart().await;
        });
}

#[test]
fn control_catalog_follows_every_page_beyond_the_sidebar_limit() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env: Vec<_> = ["WEGENT_EXECUTOR_HOME", "CODEX_HOME", "WEGENT_CODEX_HOME"]
                .into_iter()
                .map(|key| ScalarEnv::set(key, root.path().to_str().unwrap()))
                .collect();
            let mut handler = RuntimeWorkRpcHandler::new("catalog-device", "/bin/false");
            handler.store = RuntimeWorkStore::new(root.path().join("pagination-index.json"));
            install_native_history(&mut handler, root.path(), vec![], None);
            let first: Vec<_> = (0..CODEX_THREAD_LIST_MAX_ITEMS)
                .map(|id| json!({"id":format!("thread-{id}")}))
                .collect();
            fs::write(
                root.path().join("thread_list.json"),
                json!({"data":first,"nextCursor":"page-2"}).to_string(),
            )
            .unwrap();
            fs::write(
                root.path().join("thread_list_page2.json"),
                json!({"data":[{"id":"old-conversation"}],"nextCursor":null}).to_string(),
            )
            .unwrap();
            let (sidebar, complete) = handler
                .read_codex_catalog(false, Some(CODEX_THREAD_LIST_MAX_ITEMS))
                .await;
            assert_eq!(sidebar.len(), CODEX_THREAD_LIST_MAX_ITEMS);
            assert!(!complete);
            let (all, complete) = handler.read_codex_catalog(false, None).await;
            assert_eq!(all.len(), CODEX_THREAD_LIST_MAX_ITEMS + 1);
            assert_eq!(all.last().unwrap()["id"], "old-conversation");
            assert!(complete);
            let (selected, complete) = handler
                .collect_links_catalog(false, None, |link| link.local_task_id == "old-conversation")
                .await;
            assert!(complete);
            assert_eq!(selected.len(), 1);
            assert_eq!(selected[0].local_task_id, "old-conversation");
            let desktop = handler.list_tasks(&json!({})).await.unwrap();
            let visible: Vec<_> = desktop["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().unwrap())
                .collect();
            assert_eq!(visible.len(), CODEX_THREAD_LIST_MAX_ITEMS + 1);
            assert!(visible
                .iter()
                .any(|item| item["threadId"] == "old-conversation"));
            assert_eq!(desktop["coverage"]["authorized_index_complete"], true);

            // A confirmed native archive can resolve a task not in the bounded sidebar page.
            let native = "01900000-0000-7000-8000-000000000001";
            fs::write(
                root.path().join("thread_read.json"),
                json!({"thread":{"id":native,"cwd":"/tmp/project"}}).to_string(),
            )
            .unwrap();
            let mut payload = json!({"taskId":native,"confirmedArchive":{"threadId":native}});
            let link = handler.archive_link_from_payload(&payload).await.unwrap();
            assert_eq!(link.thread_id.as_deref(), Some(native));
            assert_eq!(link.workspace_path, "/tmp/project");
            payload["confirmedArchive"]["threadId"] = json!("changed");
            assert!(handler.archive_link_from_payload(&payload).await.is_err());
            handler.store = crate::runtime_work::store::RuntimeWorkStore::open_device(
                root.path().join("catalog-index.json"),
                &root.path().join("catalog-tasks.sqlite"),
                true,
            );
            let mut restored = RuntimeTaskLink::new_pending(
                "restored".into(),
                "/tmp/project".into(),
                "Private history".into(),
            );
            restored.thread_id = Some("thread-0".into());
            handler
                .store
                .commit_scoped_native_restore(
                    restored,
                    None,
                    &crate::runtime_work::store::NativeRestoreBinding {
                        task_id: "restored".into(),
                        thread_id: "thread-0".into(),
                        account_scope: "a".repeat(64),
                        transcript_id: "archive".into(),
                        sequence: 1,
                    },
                )
                .unwrap();
            let (bounded, complete) = handler
                .read_codex_catalog(false, Some(CODEX_THREAD_LIST_MAX_ITEMS))
                .await;
            assert_eq!(bounded.len(), CODEX_THREAD_LIST_MAX_ITEMS - 1);
            assert!(!complete);
            assert!(bounded
                .iter()
                .all(|entry| entry["id"] != "old-conversation"));
            handler.codex_app_server.restart().await;
        });
}

#[test]
fn control_catalog_failure_keeps_known_conversations_and_reports_the_gap() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env: Vec<_> = ["WEGENT_EXECUTOR_HOME", "CODEX_HOME", "WEGENT_CODEX_HOME"]
                .into_iter()
                .map(|key| ScalarEnv::set(key, root.path().to_str().unwrap()))
                .collect();
            let mut handler = RuntimeWorkRpcHandler::new("catalog-device", "/bin/false");
            install_native_history(&mut handler, root.path(), vec![], None);
            fs::write(root.path().join("thread_list.json"), "{}").unwrap();
            handler.store.upsert_task(RuntimeTaskLink::new_pending(
                "known-conversation".into(),
                "/tmp/known".into(),
                "known title".into(),
            ));
            let result = handler.list_tasks(&json!({})).await.unwrap();
            assert!(result["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().unwrap())
                .any(|item| item["taskId"] == "known-conversation"));
            assert_eq!(result["coverage"]["authorized_index_complete"], false);
            assert_eq!(
                result["coverage"]["unavailable_reasons"]["native_catalog_unavailable"],
                1
            );
            handler.codex_app_server.restart().await;
        });
}

#[test]
fn absent_codex_preserves_the_complete_catalog_of_other_local_providers() {
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let root = tempfile::tempdir().unwrap();
            let _env: Vec<_> = ["WEGENT_EXECUTOR_HOME", "CODEX_HOME", "WEGENT_CODEX_HOME"]
                .into_iter()
                .map(|key| ScalarEnv::set(key, root.path().to_str().unwrap()))
                .collect();
            let missing = root.path().join("missing-codex");
            let mut handler = RuntimeWorkRpcHandler::new("catalog-device", "/bin/false");
            handler.codex_app_server = CodexAppServerClient::isolated_for_test(
                missing.to_str().unwrap(),
                root.path().join("codex-home"),
            );
            for (task_id, runtime) in [("claude-task", "claude_code"), ("acp-task", "acp")] {
                let mut link = RuntimeTaskLink::new_pending(
                    task_id.into(),
                    "/tmp/known".into(),
                    "Known task".into(),
                );
                link.runtime = runtime.into();
                handler.store.upsert_task(link);
            }

            for error in [
                handler.ensure_codex_started().await.unwrap_err(),
                handler.list_codex_models(json!({})).await.unwrap_err(),
                handler.read_codex_rate_limits().await.unwrap_err(),
            ] {
                assert_eq!(error.code, "codex_not_installed");
            }
            handler.ensure_notification_router().await;
            let result = handler.list_tasks(&json!({})).await.unwrap();

            assert!(handler.notification_router.lock().unwrap().is_none());
            assert!(!root.path().join("codex-home").exists());
            assert_eq!(result["coverage"]["authorized_index_complete"], true);
            let task_ids: HashSet<_> = result["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|workspace| workspace["tasks"].as_array().unwrap())
                .filter_map(|task| task["taskId"].as_str())
                .collect();
            assert_eq!(task_ids, HashSet::from(["claude-task", "acp-task"]));
        });
}

#[tokio::test]
async fn local_catalog_omits_tombstones_and_native_threads_already_listed() {
    let root = tempfile::tempdir().unwrap();
    let mut handler = RuntimeWorkRpcHandler::new("catalog-device", "/bin/false");
    handler.store = RuntimeWorkStore::new(root.path().join("runtime-index.json"));
    for (id, thread) in [
        ("kept", None),
        ("deleted-by-task", None),
        ("deleted-by-thread", Some("gone-thread")),
        ("discovered", Some("native-thread")),
    ] {
        let mut link = RuntimeTaskLink::new_pending(id.into(), "/tmp/project".into(), id.into());
        link.thread_id = thread.map(str::to_owned);
        handler.upsert_local_task(link);
    }
    handler
        .store
        .mark_deleted_archived_task_ids(["deleted-by-task".into(), "gone-thread".into()])
        .unwrap();

    let mut links = Vec::new();
    handler
        .merge_local_task_links(
            false,
            |_| true,
            &mut links,
            (&HashSet::from(["native-thread".into()]), &HashSet::new()),
            Instant::now(),
            RuntimeTaskLink::indexed_overview,
        )
        .unwrap();
    assert_eq!(
        links
            .iter()
            .map(|link| link.local_task_id.as_str())
            .collect::<Vec<_>>(),
        ["kept"]
    );
}
