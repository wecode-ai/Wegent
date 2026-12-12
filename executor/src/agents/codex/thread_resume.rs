// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexConfigAccess {
    Read,
    Write,
    None,
}

#[allow(dead_code)]
pub(super) enum CodexConfigMutationGuard {
    Read(tokio::sync::OwnedRwLockReadGuard<()>),
    Write(tokio::sync::OwnedRwLockWriteGuard<()>),
    None,
}

fn codex_config_access_for_request(method: &str, params: &Value) -> CodexConfigAccess {
    match method {
        // Reload-only batch writes (`edits: []`) read user config without mutating disk.
        "config/batchWrite"
            if params
                .get("edits")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty) =>
        {
            CodexConfigAccess::Read
        }
        "config/value/write"
        | "config/batchWrite"
        | "skills/config/write"
        | "marketplace/add"
        | "marketplace/remove"
        | "marketplace/upgrade"
        | "plugin/install"
        | "plugin/uninstall" => CodexConfigAccess::Write,
        "thread/start" | "thread/resume" | "thread/fork" | "config/read" | "model/list"
        | "plugin/list" | "plugin/installed" | "plugin/read" | "skills/list" | "app/list" => {
            CodexConfigAccess::Read
        }
        _ => CodexConfigAccess::None,
    }
}

impl CodexAppServerClient {
    #[cfg(test)]
    pub(super) async fn acquire_config_mutation_guard(
        &self,
        method: &str,
    ) -> CodexConfigMutationGuard {
        self.acquire_config_mutation_guard_for_request(method, &Value::Null)
            .await
    }

    pub(super) async fn acquire_config_mutation_guard_for_request(
        &self,
        method: &str,
        params: &Value,
    ) -> CodexConfigMutationGuard {
        match codex_config_access_for_request(method, params) {
            CodexConfigAccess::None => CodexConfigMutationGuard::None,
            CodexConfigAccess::Read => {
                let gate = Arc::clone(&self.state.lock().await.config_mutation_gate);
                CodexConfigMutationGuard::Read(gate.read_owned().await)
            }
            CodexConfigAccess::Write => {
                let gate = Arc::clone(&self.state.lock().await.config_mutation_gate);
                CodexConfigMutationGuard::Write(gate.write_owned().await)
            }
        }
    }

    // Nested transcript reads must not inline the complete admission state machine.
    pub(super) fn request_with_thread_admission<'a>(
        &'a self,
        method: &'a str,
        params: Value,
        launch_config: Option<&'a CodexLaunchConfig>,
        admission: Option<&'a CodexScopedInputAdmission>,
    ) -> BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let timeout_seconds = codex_rpc_timeout_seconds();
            let shutdown_requested = self.state.shutdown_flag();
            let deadline = Instant::now() + Duration::from_secs(timeout_seconds);
            with_thread_resume_barrier(
                method,
                &params,
                timeout_seconds,
                &shutdown_requested,
                || async {
                    with_rpc_timeout_or_shutdown(
                        method,
                        timeout_seconds,
                        &shutdown_requested,
                        async {
                            let (request_id, handle, response_rx, _config_read_guard) = self
                                .prepare_request_with_process_and_guard(
                                    true,
                                    launch_config,
                                    method,
                                    &params,
                                )
                                .await?;
                            Self::send_request_and_wait_inner(
                                method,
                                params.clone(),
                                request_id,
                                handle,
                                response_rx,
                                admission,
                                deadline,
                            )
                            .await
                        },
                    )
                    .await
                },
            )
            .await
        })
    }
}

/// Native teardown can retain the writer lease after thread/closed is emitted.
/// Only its explicit pre-execution rejection permits resubmitting a resume.
pub(super) async fn with_thread_resume_barrier<F, Fut>(
    method: &str,
    params: &Value,
    timeout_seconds: u64,
    shutdown_requested: &AtomicBool,
    mut request: F,
) -> Result<Value, String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let Some(thread_id) = params["threadId"]
        .as_str()
        .filter(|_| method == "thread/resume")
    else {
        return request().await;
    };
    let closing =
        format!("thread {thread_id} is closing; retry thread/resume after the thread is closed");
    let writer_busy = format!("thread {thread_id} already has an active writer");
    let deadline = Instant::now() + Duration::from_secs(timeout_seconds);
    with_rpc_timeout_or_shutdown(
        "thread/resume admission",
        timeout_seconds,
        shutdown_requested,
        async {
            let mut observed_closing = false;
            loop {
                if shutdown_requested.load(Ordering::Acquire) {
                    return Err(CODEX_APP_SERVER_EXECUTOR_SHUTDOWN.to_owned());
                }
                if Instant::now() >= deadline {
                    return Err(format!(
                        "codex app-server thread/resume admission timed out after {timeout_seconds}s"
                    ));
                }
                let result = request().await;
                if !matches!(result.as_ref().err(), Some(error) if error == &closing || error == &writer_busy) {
                    return result;
                }
                if !observed_closing {
                    log_executor_event(
                        "codex thread resume waiting for native teardown",
                        &[("thread_id", thread_id.to_owned())],
                    );
                    observed_closing = true;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn request_entry_futures_leave_room_for_nested_native_reads() {
        fn future_size<F: Future>(_: impl FnOnce() -> F) -> usize {
            std::mem::size_of::<F>()
        }
        let client = CodexAppServerClient::new("unused-admission-size-binary");
        let launch = CodexLaunchConfig::default();
        for (entry, bytes) in [
            (
                "request",
                future_size(|| client.request_once("thread/read", json!({}))),
            ),
            (
                "launch request",
                future_size(|| {
                    client.request_for_launch_config_once("thread/resume", json!({}), &launch)
                }),
            ),
        ] {
            assert!(
                bytes < 16 * 1024,
                "{entry} future uses {bytes} inline bytes"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn resume_waits_for_the_native_writer_lease_to_be_released() {
        let attempts = AtomicUsize::new(0);
        let shutdown = AtomicBool::new(false);
        let result = with_thread_resume_barrier(
            "thread/resume",
            &json!({"threadId":"thread-1"}),
            1,
            &shutdown,
            || {
                std::future::ready(if attempts.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err("thread thread-1 already has an active writer".to_owned())
                } else {
                    Ok(json!({"thread":{"id":"thread-1"}}))
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(result["thread"]["id"], "thread-1");
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn an_unfinished_native_unload_keeps_the_original_rpc_deadline() {
        let attempts = AtomicUsize::new(0);
        let shutdown = AtomicBool::new(false);
        let error = with_thread_resume_barrier(
            "thread/resume",
            &json!({"threadId":"thread-1"}),
            1,
            &shutdown,
            || {
                attempts.fetch_add(1, Ordering::SeqCst);
                std::future::ready(Err(
                    "thread thread-1 is closing; retry thread/resume after the thread is closed"
                        .into(),
                ))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            "codex app-server thread/resume admission timed out after 1s"
        );
        assert!(attempts.load(Ordering::SeqCst) > 1);
        assert!(attempts.load(Ordering::SeqCst) <= 40);
    }

    #[tokio::test]
    async fn other_errors_and_operations_are_never_replayed() {
        for (method, params, error) in [
            (
                "thread/resume",
                json!({"threadId":"thread-2"}),
                "thread thread-1 already has an active writer",
            ),
            (
                "turn/start",
                json!({"threadId":"thread-1"}),
                "thread thread-1 already has an active writer",
            ),
            (
                "thread/resume",
                json!({"threadId":"thread-1"}),
                "permission denied",
            ),
            (
                "thread/resume",
                json!({"threadId":"thread-2"}),
                "thread thread-1 is closing; retry thread/resume after the thread is closed",
            ),
            (
                "turn/start",
                json!({"threadId":"thread-1"}),
                "thread thread-1 is closing; retry thread/resume after the thread is closed",
            ),
        ] {
            let attempts = AtomicUsize::new(0);
            let shutdown = AtomicBool::new(false);
            let result = with_thread_resume_barrier(method, &params, 1, &shutdown, || {
                attempts.fetch_add(1, Ordering::SeqCst);
                std::future::ready(Err(error.to_owned()))
            })
            .await;
            assert_eq!(result, Err(error.to_owned()));
            assert_eq!(attempts.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn config_mutation_gate_serializes_config_writes_against_thread_start_reads() {
        let client = CodexAppServerClient::new("config-gate-test-binary");
        let write_guard = client
            .acquire_config_mutation_guard("marketplace/add")
            .await;

        let read_client = client.clone();
        let read_task = tokio::spawn(async move {
            let _read_guard = read_client
                .acquire_config_mutation_guard("thread/start")
                .await;
        });

        tokio::task::yield_now().await;
        assert!(
            !read_task.is_finished(),
            "thread/start must wait while marketplace/add is rewriting config.toml"
        );

        drop(write_guard);
        tokio::time::timeout(Duration::from_secs(1), read_task)
            .await
            .expect("thread/start should proceed after config write finishes")
            .expect("read task should not panic");

        // Concurrent config readers (such as parallel thread/start and model/list) must not block each other.
        let read_one = client.acquire_config_mutation_guard("thread/start").await;
        let read_two = tokio::time::timeout(
            Duration::from_secs(1),
            client.acquire_config_mutation_guard("model/list"),
        )
        .await
        .expect("concurrent config readers must not block each other");
        drop(read_two);
        drop(read_one);
    }

    #[tokio::test]
    async fn pending_config_write_keeps_guard_until_response_or_exit_and_wait_counts_toward_timeout(
    ) {
        let client = CodexAppServerClient::new("config-gate-pending-test-binary");
        let mut child = super::super::tests::spawn_nonreading_idle_app_server_child();
        let stdin = child.stdin.take().expect("child stdin");
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let notifications = CodexNotificationHub::new();
        client.state.lock().await.process = Some(CodexAppServerProcess {
            child,
            stdin: Arc::new(Mutex::new(stdin)),
            pending: Arc::clone(&pending),
            notifications,
            reader_task: tokio::spawn(async {}),
        });

        // Dispatch a config/batchWrite with real edits, then drop/cancel the caller
        // before any child response arrives: PendingCodexResponse must keep the write lock.
        let write_params = json!({"edits": [{"keyPath": "a", "value": "b"}]});
        let (request_id, handle, response_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &write_params)
            .await
            .expect("config/batchWrite should register pending response");
        drop(response_rx);

        // A concurrent thread/start must block behind the still-pending write and
        // count the lock wait toward its RPC timeout.
        let shutdown = AtomicBool::new(false);
        let timed_out = with_rpc_timeout_or_shutdown("thread/start", 1, &shutdown, async {
            let _ = client
                .prepare_request_with_process(false, None, "thread/start", &json!({}))
                .await?;
            Ok::<Value, String>(Value::Null)
        })
        .await
        .expect_err("thread/start should time out while config write is still pending");
        assert!(timed_out.contains("timed out after 1s"), "{timed_out}");

        // Once the child responds (removing the pending entry) or exits (fail_all_pending),
        // the write guard releases and thread/start can proceed immediately.
        assert!(handle.pending.lock().await.contains_key(&request_id));
        fail_all_pending(&pending, "child exited".to_owned()).await;

        let (read_id, read_handle, _read_rx) = tokio::time::timeout(
            Duration::from_secs(1),
            client.prepare_request_with_process(false, None, "thread/start", &json!({})),
        )
        .await
        .expect("thread/start should acquire read guard after child exit")
        .expect("thread/start should register");
        read_handle.remove_pending(read_id).await;

        // Cancelling a config write BEFORE it writes to stdin (e.g. while blocked on
        // the stdin lock) must clean up its pending entry and release the write lock
        // instead of deadlocking subsequent requests.
        let stdin_lock = read_handle.stdin.lock().await;
        let (pre_id, pre_handle, pre_rx) = client
            .prepare_request_with_process(false, None, "config/batchWrite", &write_params)
            .await
            .expect("second config/batchWrite should register pending response");
        let cancelled = tokio::time::timeout(
            Duration::from_millis(25),
            CodexAppServerClient::send_request_and_wait_inner(
                "config/batchWrite",
                write_params.clone(),
                pre_id,
                pre_handle.clone(),
                pre_rx,
                None,
                Instant::now() + Duration::from_millis(25),
            ),
        )
        .await;
        assert!(
            cancelled.is_err(),
            "write blocked on stdin lock should time out before dispatch"
        );
        drop(stdin_lock);

        // The pre-dispatch drop guard must have removed the pending entry and released the write lock.
        let (next_id, next_handle, _next_rx) = tokio::time::timeout(
            Duration::from_secs(1),
            client.prepare_request_with_process(false, None, "thread/start", &json!({})),
        )
        .await
        .expect("thread/start should not deadlock after pre-dispatch config write cancellation")
        .expect("thread/start should register");
        assert!(!pending.lock().await.contains_key(&pre_id));
        next_handle.remove_pending(next_id).await;
    }
}
