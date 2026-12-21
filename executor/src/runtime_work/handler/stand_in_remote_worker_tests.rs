//! Protocol integration for the delivered worker, native pipes, and durable work state.
use super::{tests::fixture, *};
use crate::local::app_ipc::AppIpcServer;
use crate::runtime_work::connection_service::{run_delivery, Worker};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};

async fn wait_for_owner_lock(executable: &Path, lock_path: &Path) {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut child = tokio::process::Command::new(executable)
            .args([
                "--workbench-lock",
                &json!([lock_path]).to_string(),
                "--workbench-lock-wait",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&line).unwrap()["locked"],
            true
        );
        assert!(child.wait().await.unwrap().success());
    })
    .await
    .expect("replacement must be able to acquire the same native owner lock");
}

async fn observe<T>(
    worker: &mut tokio::task::JoinHandle<Result<(), String>>,
    stage: &str,
    mut read: impl FnMut() -> Option<T>,
) -> T {
    tokio::select! {
        exit = worker => panic!("packaged coordinator exited during {stage}: {exit:?}"),
        result = tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                if let Some(value) = read() {
                    return value;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }) => result.unwrap_or_else(|_| panic!("packaged coordinator timed out during {stage}")),
    }
}

fn input(id: &str, quoted: Option<&str>) -> Value {
    let mut event = super::tests::connection_event();
    event["message"]["id"] = json!(id);
    event["message"]["conversationId"] = json!("group");
    event["message"]["senderId"] = json!("fixture-staff");
    if let Some(quoted) = quoted {
        event["message"]["quotedMessageId"] = json!(quoted);
    }
    event["message"].take()
}

async fn collect(
    handler: &RuntimeWorkRpcHandler,
    store: &LocalTaskStore,
    role: &Value,
    message: Value,
) -> Value {
    let message_id = message["id"].clone();
    handler
        .collect_connection_page(
            store,
            7,
            &role["connections"][0],
            std::slice::from_ref(role),
            (vec![message], Value::Null),
        )
        .await
        .unwrap();
    store
        .stand_in_events(7)
        .unwrap()
        .into_iter()
        .find(|event| event["kind"] == "connection" && event["message"]["id"] == message_id)
        .expect("provider message should be persisted by Executor")
}

#[tokio::test]
#[ignore = "requires the platform connection-runtime delivery; run in Test Executor CI"]
#[allow(clippy::await_holding_lock)] // Isolate native model discovery and command persistence.
async fn packaged_worker_routes_personal_events_once_and_queues_during_original_approval() {
    use super::super::tests::{install_native_history, ScalarEnv};

    let executable = PathBuf::from(
        std::env::var_os("WEGENT_TEST_COORDINATION_EXECUTOR").expect("packaged Executor path"),
    );
    assert!(executable.is_file(), "native Executor must be built");
    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let _home = ScalarEnv::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
    let _workspace = ScalarEnv::set(
        "WEGENT_STANDALONE_WORKSPACE_ROOT",
        root.path().to_str().unwrap(),
    );
    let (mut handler, store, mut settings) = fixture(root.path());
    install_native_history(&mut handler, root.path(), vec![], None);
    handler.worktrees = WorktreeManager::new(root.path().join("worktrees.json"));
    handler.turn_scheduler = Arc::new(Mutex::new(RuntimeTurnScheduler::new(
        RuntimeSettings {
            max_concurrent_tasks: 0,
            max_concurrent_stand_in_tasks: 0,
            max_concurrent_agent_tasks: 0,
        },
        VecDeque::new(),
    )));
    let connection = ConnectionConfig {
        backend_url: "http://127.0.0.1:1".into(),
        auth_token: "fixture-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    };
    let _relay = super::super::stand_in_lifecycle::fixture_execution_placement_relay(
        &handler,
        connection.backend_url.clone(),
        7,
        "mac",
        &["default"],
        false,
    );
    *handler.backend_connection.lock().unwrap() = Some(connection);
    settings["roles"][0]["prompt"] = json!("Investigate incoming deployment questions");
    settings["roles"][0]["connections"][0]["policy"]["immediate"] = json!(true);
    let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
    let role = &saved["roles"][0];

    // A provider double supplies a page. Executor and the delivered worker
    // then own intake, routing, work creation, and the execution receipt.
    let original = input("request", None);
    let event = collect(&handler, &store, role, original.clone()).await;
    let server = AppIpcServer::new().with_runtime_work_handler(handler.clone());
    let spawn_worker = || {
        let executable = executable.clone();
        let data = root.path().join("connections");
        let server = server.clone();
        tokio::spawn(async move {
            run_delivery(&server, &executable, &data, 7, Worker::Coordinator).await
        })
    };
    let mut worker = spawn_worker();
    let work_id = observe(&mut worker, "first dispatch", || {
        let actions = store.stand_in_actions(7).unwrap();
        let action = actions.first()?;
        assert_ne!(action["status"], "failed", "{action}");
        (action["status"] == "succeeded").then(|| {
            action["result"]["taskId"]
                .as_str()
                .expect("dispatched work task")
                .to_owned()
        })
    })
    .await;
    assert_eq!(store.stand_in_messages(7, &work_id).unwrap().len(), 1);
    let mut work = handler
        .local_task_link(&work_id)
        .expect("task was accepted");
    assert_eq!(work.runtime_handle["origin"]["askBeforeAct"], true);

    // Start a fresh worker after redelivery. A second, quoted provider message
    // gives a positive checkpoint for discovery on the replacement pipe.
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());
    wait_for_owner_lock(
        &executable,
        &root
            .path()
            .join("connections/accounts/7/.personal-coordination.lock"),
    )
    .await;
    // Represent an existing native conversation waiting for approval while
    // admission is paused so both durable commands can be inspected.
    work.thread_id = Some("00000000-0000-4000-8000-000000000001".into());
    work.interaction_status = Some("waitingForApproval".into());
    handler.upsert_local_task(work);
    let duplicate = collect(&handler, &store, role, original).await;
    assert_eq!(duplicate["id"], event["id"]);
    assert_eq!(duplicate["status"], "handled");
    let reply = collect(&handler, &store, role, input("reply", Some("request"))).await;

    let mut worker = spawn_worker();
    observe(&mut worker, "quoted reply waiting for approval", || {
        let actions = store.stand_in_actions(7).unwrap();
        let action = actions
            .iter()
            .find(|action| action["arguments"]["eventIds"] == json!([reply["id"]]))?;
        assert_eq!(action["kind"], "wait_for_work", "{action}");
        assert_eq!(action["arguments"]["taskId"], work_id);
        assert_ne!(action["status"], "failed", "{action}");
        (action["status"] == "succeeded").then_some(())
    })
    .await;
    assert_eq!(store.stand_in_actions(7).unwrap().len(), 2);
    assert_eq!(
        store
            .stand_in_events(7)
            .unwrap()
            .iter()
            .filter(|event| event["kind"] == "connection")
            .count(),
        2
    );
    assert_eq!(
        store
            .stand_in_event(7, reply["id"].as_str().unwrap())
            .unwrap()["status"],
        "handled"
    );
    let messages = store.stand_in_messages(7, &work_id).unwrap();
    assert_eq!(messages.len(), 2);
    assert!(messages
        .iter()
        .any(|message| message["id"] == "reply" && message["dispatchStatus"] == "sent"));
    assert_eq!(handler.local_task_links(true).len(), 1);
    assert_eq!(
        handler
            .local_task_link(&work_id)
            .unwrap()
            .interaction_status
            .as_deref(),
        Some("waitingForApproval")
    );
    let queued =
        super::super::turns::read_runtime_turn_queue(handler.turn_queue_path.as_ref()).unwrap();
    assert_eq!(
        queued.len(),
        2,
        "the original event and its reply must each have one durable command"
    );
    for turn in queued {
        assert_eq!(turn.local_task_id, work_id);
        assert_eq!(turn.request.extra["origin"]["askBeforeAct"], true);
    }
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());

    tokio::time::timeout(
        Duration::from_secs(3),
        handler.codex_app_server.request("test/stop", json!({})),
    )
    .await
    .expect("model fixture must stop")
    .unwrap();
}
