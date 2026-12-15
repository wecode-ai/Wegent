// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

const PRUNE_GATE_REGISTRY_WATERMARK: usize = 64;

fn gate_registry() -> &'static Mutex<HashMap<PathBuf, Weak<tokio::sync::RwLock<()>>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<PathBuf, Weak<tokio::sync::RwLock<()>>>>> =
        OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalized_codex_home_key(codex_home: &Path) -> PathBuf {
    fs::canonicalize(codex_home).unwrap_or_else(|_| codex_home.to_path_buf())
}

/// Coordinates host-side `config.toml` reads with `codex app-server` RPCs that
/// rewrite `CODEX_HOME/config.toml` in place using non-atomic truncation.
pub(crate) fn codex_config_file_gate(codex_home: &Path) -> Arc<tokio::sync::RwLock<()>> {
    let key = normalized_codex_home_key(codex_home);
    let mut registry = gate_registry()
        .lock()
        .expect("Codex config file gate registry should not be poisoned");
    if let Some(existing) = registry.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    if registry.len() >= PRUNE_GATE_REGISTRY_WATERMARK {
        registry.retain(|_, weak| weak.strong_count() > 0);
    }
    let gate = Arc::new(tokio::sync::RwLock::new(()));
    registry.insert(key, Arc::downgrade(&gate));
    gate
}

pub(crate) async fn read_codex_config_file_gate(
    codex_home: &Path,
) -> tokio::sync::OwnedRwLockReadGuard<()> {
    codex_config_file_gate(codex_home).read_owned().await
}

pub(super) fn request_mutates_codex_config_file(method: &str) -> bool {
    matches!(
        method,
        "config/batchWrite"
            | "config/value/write"
            | "marketplace/add"
            | "marketplace/remove"
            | "marketplace/upgrade"
            | "plugin/install"
            | "plugin/uninstall"
            | "skills/config/write"
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::*;
    use super::*;

    async fn client_with_shell_script(home: PathBuf, script: &str) -> CodexAppServerClient {
        let mut command = Command::new("sh");
        command
            .args(["-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        configure_codex_app_server_process_group(&mut command);
        let mut child: CodexAppServerChild =
            command.spawn().expect("spawn fake codex shell").into();
        let mut client =
            CodexAppServerClient::isolated_for_test("config-file-gate-test", home.clone());
        client.detach_shutdown_state_for_test();
        let stdin = Arc::new(tokio::sync::Mutex::new(
            child.stdin.take().expect("child stdin"),
        ));
        let stdout = child.stdout.take().expect("child stdout");
        let mut state = client.state.lock().await;
        state.auth_mode = CodexAuthMode::WeworkRouter;
        state.process_environment = client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        state.next_id = 2;
        let pending = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let notifications = CodexNotificationHub::for_runtime(
            Arc::clone(&state.runtime_notifications),
            Arc::clone(&state.thread_activity_changed),
            Arc::clone(&state.executor_shutdown_requested),
        )
        .with_config_file_gate(codex_config_file_gate(&home));
        state.process = Some(CodexAppServerProcess {
            child,
            stdin: Arc::clone(&stdin),
            pending: Arc::clone(&pending),
            notifications: notifications.clone(),
            reader_task: tokio::spawn(read_persistent_codex_app_server_stdout(
                CodexStdout::new(stdout, None),
                CodexAppServerHandle {
                    stdin,
                    pending,
                    notifications,
                },
            )),
        });
        drop(state);
        client
    }

    #[tokio::test]
    async fn config_mutating_app_server_rpc_blocks_concurrent_endpoint_config_reads() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let expected_url = "http://127.0.0.1:43123/backend-api/codex";
        fs::write(
            &config_path,
            format!("openai_base_url = \"{expected_url}\"\nmodel = \"gpt-6.2-sol\"\n"),
        )
        .expect("seed config.toml");

        let truncated_marker = dir.path().join("truncated");
        let release_marker = dir.path().join("release");
        let script = format!(
            "while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"config/batchWrite\"'*)\n\
                   id=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   : > '{}'\n\
                   : > '{}'\n\
                   while [ ! -f '{}' ]; do sleep 0.01; done\n\
                   printf 'openai_base_url = \"%s\"\\nmodel = \"gpt-6.2-sol\"\\n' '{}' > '{}'\n\
                   printf '{{\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                   ;;\n\
               esac\n\
             done\n",
            config_path.display(),
            truncated_marker.display(),
            release_marker.display(),
            expected_url,
            config_path.display(),
        );

        let client = client_with_shell_script(home.clone(), &script).await;
        let write_client = client.clone();
        let write_task = tokio::spawn(async move {
            write_client
                .request(
                    "config/batchWrite",
                    json!({"edits": [], "reloadUserConfig": true}),
                )
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            while !truncated_marker.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake app-server should truncate config.toml during batchWrite");
        assert_eq!(
            fs::metadata(&config_path)
                .expect("truncated metadata")
                .len(),
            0,
            "fixture must observe the in-flight 0-byte truncation window"
        );

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_codex_config_file_gate(&reader_home).await;
            native_provider::official_codex_base_url(&reader_home)
        });

        tokio::task::yield_now().await;
        assert!(
            !read_task.is_finished(),
            "endpoint configuration read must wait while config/batchWrite holds the gate"
        );

        fs::write(&release_marker, "ok").expect("release batchWrite");
        write_task
            .await
            .expect("join write task")
            .expect("batchWrite succeeds");
        let resolved_official_url = read_task
            .await
            .expect("join read task")
            .expect("read config succeeds");
        assert_eq!(
            resolved_official_url.as_deref(),
            Some(expected_url),
            "local mock openai_base_url must not fall back to official ChatGPT endpoint"
        );
        client.restart().await;
    }

    #[tokio::test]
    async fn config_mutating_rpc_waiting_on_gate_honors_timeout_and_cleans_pending_state() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;

        let _read_guard = read_codex_config_file_gate(&home).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("config write blocked on gate must respect RPC timeout");
        assert!(
            error.contains("timed out"),
            "expected RPC timeout error, got: {error}"
        );
        assert_eq!(
            client.restart_if_idle().await,
            Ok(()),
            "timed-out config write must not leak pending requests or block idle restart"
        );
    }

    #[tokio::test]
    async fn cancelled_config_mutating_requests_waiting_on_gate_do_not_block_idle_restart() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;
        let _read_guard = read_codex_config_file_gate(&home).await;

        let pending_request = Box::pin(client.request(
            "config/batchWrite",
            json!({"edits": [], "reloadUserConfig": true}),
        ));
        let pending_existing = Box::pin(client.request_existing(
            "config/batchWrite",
            json!({"edits": [], "reloadUserConfig": true}),
        ));

        let mut req_fut = pending_request;
        let mut existing_fut = pending_existing;
        tokio::select! {
            result = &mut req_fut => panic!("blocked request completed: {result:?}"),
            result = &mut existing_fut => panic!("blocked request_existing completed: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        assert_eq!(
            client.restart_if_idle().await,
            Err((0, 2)),
            "both in-flight requests should be tracked while still active"
        );

        drop(req_fut);
        drop(existing_fut);
        assert_eq!(
            client.restart_if_idle().await,
            Ok(()),
            "cancelling config-mutating requests waiting on gate must clear pending entries"
        );
    }

    #[tokio::test]
    async fn config_mutating_rpc_waiting_on_gate_aborts_immediately_on_shutdown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let client = client_with_shell_script(home.clone(), "cat >/dev/null").await;
        let _read_guard = read_codex_config_file_gate(&home).await;

        let request_client = client.clone();
        let request_task = tokio::spawn(async move {
            request_client
                .request(
                    "config/batchWrite",
                    json!({"edits": [], "reloadUserConfig": true}),
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        client.state.request_shutdown();
        client
            .state
            .lock()
            .await
            .thread_activity_changed
            .notify_waiters();

        let error = tokio::time::timeout(Duration::from_secs(2), request_task)
            .await
            .expect("shutdown should wake config gate wait promptly")
            .expect("join request task")
            .expect_err("shutdown must fail blocked config write");
        assert_eq!(error, CODEX_APP_SERVER_EXECUTOR_SHUTDOWN);
        assert_eq!(client.restart_if_idle().await, Ok(()));
    }

    #[tokio::test]
    async fn config_mutating_rpc_timeout_keeps_gate_until_server_finishes_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let config_path = home.join("config.toml");
        let expected_url = "http://127.0.0.1:43124/backend-api/codex";
        fs::write(
            &config_path,
            format!("openai_base_url = \"{expected_url}\"\nmodel = \"gpt-6.2-sol\"\n"),
        )
        .expect("seed config.toml");

        let truncated_marker = dir.path().join("truncated-timeout");
        let release_marker = dir.path().join("release-timeout");
        let script = format!(
            "while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 *'\"method\":\"config/batchWrite\"'*)\n\
                   id=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n\
                   : > '{}'\n\
                   : > '{}'\n\
                   while [ ! -f '{}' ]; do sleep 0.01; done\n\
                   printf 'openai_base_url = \"%s\"\\nmodel = \"gpt-6.2-sol\"\\n' '{}' > '{}'\n\
                   printf '{{\"id\":%s,\"result\":{{}}}}\\n' \"$id\"\n\
                   ;;\n\
               esac\n\
             done\n",
            config_path.display(),
            truncated_marker.display(),
            release_marker.display(),
            expected_url,
            config_path.display(),
        );

        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_task = tokio::spawn(CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        ));

        tokio::time::timeout(Duration::from_secs(5), async {
            while !truncated_marker.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fake app-server should truncate config.toml");

        let rpc_error = rpc_task
            .await
            .expect("join timed-out rpc task")
            .expect_err("RPC must time out while server holds config.toml truncated");
        assert!(
            rpc_error.contains("timed out"),
            "expected RPC timeout, got: {rpc_error}"
        );

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_codex_config_file_gate(&reader_home).await;
            native_provider::official_codex_base_url(&reader_home)
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !read_task.is_finished(),
            "config gate must remain held after RPC timeout while server is still rewriting config.toml"
        );

        fs::write(&release_marker, "ok").expect("release slow server write");
        let resolved_url = tokio::time::timeout(Duration::from_secs(5), read_task)
            .await
            .expect("reader should unblock once server completes write")
            .expect("join reader")
            .expect("read restored config");
        assert_eq!(resolved_url.as_deref(), Some(expected_url));
        client.restart().await;
    }

    #[tokio::test]
    async fn config_mutating_rpc_releases_gate_when_timed_out_server_is_restarted() {
        let dir = tempfile::tempdir().expect("tempdir");
        let home = dir.path().join("codex-home");
        fs::create_dir_all(&home).expect("create codex home");
        let received_marker = dir.path().join("received-hang");
        let script = format!(
            "while IFS= read -r line; do\n\
               : > '{}'\n\
               sleep 60\n\
             done\n",
            received_marker.display(),
        );
        let client = client_with_shell_script(home.clone(), &script).await;
        let params = json!({"edits": [], "reloadUserConfig": true});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &params)
            .await
            .expect("prepare config/batchWrite");
        let rpc_error = CodexAppServerClient::send_request_and_wait(
            "config/batchWrite",
            params,
            1,
            request_id,
            handle,
            response_rx,
            None,
        )
        .await
        .expect_err("hung server must trigger RPC timeout");
        assert!(rpc_error.contains("timed out"));

        let reader_home = home.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_codex_config_file_gate(&reader_home).await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !read_task.is_finished(),
            "gate must remain held while hung server is still alive"
        );

        client.restart().await;
        tokio::time::timeout(Duration::from_secs(5), read_task)
            .await
            .expect("terminating hung server must release held config gate")
            .expect("join reader");
    }
}
