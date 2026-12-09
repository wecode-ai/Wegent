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

fn codex_config_access(method: &str) -> CodexConfigAccess {
    match method {
        "config/value/write"
        | "config/batchWrite"
        | "skills/config/write"
        | "marketplace/add"
        | "marketplace/remove"
        | "marketplace/upgrade"
        | "plugin/install"
        | "plugin/uninstall" => CodexConfigAccess::Write,
        "thread/start" | "thread/resume" | "thread/fork" | "config/read" | "model/list"
        | "plugin/list" | "plugin/installed" | "plugin/read" => CodexConfigAccess::Read,
        _ => CodexConfigAccess::None,
    }
}

impl CodexAppServerClient {
    pub(super) async fn acquire_config_mutation_guard(
        &self,
        method: &str,
    ) -> CodexConfigMutationGuard {
        match codex_config_access(method) {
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
            with_thread_resume_barrier(
                method,
                &params,
                timeout_seconds,
                &shutdown_requested,
                || async {
                    let _config_guard = self.acquire_config_mutation_guard(method).await;
                    let (request_id, handle, response_rx) = self
                        .prepare_request_with_process(true, launch_config, method, &params)
                        .await?;
                    Self::send_request_and_wait(
                        method,
                        params.clone(),
                        timeout_seconds,
                        request_id,
                        handle,
                        response_rx,
                        admission,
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
}
