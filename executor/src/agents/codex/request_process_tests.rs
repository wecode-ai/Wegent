// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::{
    io,
    os::unix::fs::PermissionsExt,
    pin::Pin,
    task::{Context, Poll},
};

struct Fixture {
    client: CodexAppServerClient,
    _directory: tempfile::TempDir,
    _environment: LaunchEnvironment,
}

#[tokio::test]
async fn mcp_startup_failure_preserves_turn_completion() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"mcp-turn","modelProvider":"~"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}\n' "$id"
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"mcp-turn","name":"wework_space","status":"failed","failureReason":"HTTP 401"}}'
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"mcp-turn","name":"connector","status":"failed","failureReason":"TLS error"}}'
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"mcp-turn","turnId":"turn-1","item":{"id":"tool-1","type":"mcpToolCall","server":"connector","tool":"read","arguments":{},"status":"failed","error":{"message":"connection timed out"}}}}'
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"mcp-turn","turnId":"turn-1","item":{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"continued"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"mcp-turn","turn":{"id":"turn-1","status":"completed"}}}' ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
    );
    let result = timeout(Duration::from_secs(5), fixture.client.run_turn_with_cancel(
        ExecutionRequest {
            task_id: "mcp-turn".into(),
            bot: json!([{ "shell_type": "Codex" }]),
            model_config: json!({"model_id":"gpt-test","base_url":"http://synthetic.invalid/v1","api_key":"synthetic-key"}),
            ..ExecutionRequest::default()
        }, CodexAppServerTurnOptions::default()
    )).await;
    fixture.client.restart().await;
    assert_eq!(
        result.unwrap().unwrap().outcome,
        ExecutionOutcome::Completed {
            content: "continued".into()
        }
    );
}

#[tokio::test]
async fn mcp_app_tool_failure_before_dispatch_remains_a_denial() {
    let fixture = Fixture::with_script("#!/bin/sh\nexit 0\n");
    let error = fixture
        .client
        .call_mcp_app_tool(json!({"threadId":"source","server":"test","tool":"write"}))
        .await
        .unwrap_err();
    assert!(matches!(error, CodexAppToolError::NotDispatched(_)));
    fixture.client.restart().await;
}

#[tokio::test]
async fn mcp_app_tool_response_loss_preserves_unknown_outcome_without_replaying() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"mcpServer/tool/call"'*)
      printf '%s\n' "$line" >> "$(dirname "$0")/operations.jsonl"
      exit 0 ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
    );
    let error = fixture
        .client
        .call_mcp_app_tool(json!({"threadId":"source","server":"test","tool":"write"}))
        .await
        .unwrap_err();
    assert!(matches!(error, CodexAppToolError::OutcomeUnknown(_)));
    fixture.client.restart().await;
    let operations =
        fs::read_to_string(fixture._directory.path().join("operations.jsonl")).unwrap();
    assert_eq!(operations.lines().count(), 1);
}

#[tokio::test]
async fn process_catalog_survives_unrelated_runtime_profile_cleanup() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
printf '%s\n' "$@" > "$(dirname "$0")/launch-args"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  printf '{"id":%s,"result":{}}\n' "$id"
done
"#,
    );
    let profile = wegent_runtime_config::paths::default_manifest_path()
        .parent()
        .unwrap()
        .to_owned();
    let executor_home = PathBuf::from(env::var("WEGENT_EXECUTOR_HOME").unwrap());
    assert!(profile.starts_with(executor_home.parent().unwrap()));
    assert!(!profile.starts_with(fixture._directory.path()));
    fs::create_dir_all(&profile).unwrap();
    fixture.client.ensure_started().await.unwrap();
    let args = fs::read_to_string(fixture._directory.path().join("launch-args")).unwrap();
    let path: String = serde_json::from_str(
        args.lines()
            .find_map(|line| line.strip_prefix("model_catalog_json="))
            .unwrap(),
    )
    .unwrap();
    fs::remove_dir_all(profile).unwrap();
    let retained = fs::read(&path);
    fixture.client.restart().await;
    assert!(
        retained.is_ok(),
        "Unrelated profile cleanup removed a live Home's catalog: {retained:?}"
    );
    assert!(!Path::new(&path).exists());
}

#[tokio::test]
async fn cold_goal_activation_can_admit_its_native_resume() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"thread/goal/set"'*)
      printf '{"id":%s,"result":{"goal":{"status":"active"}}}\n' "$id"
      printf '%s\n' '{"method":"thread/goal/updated","params":{"threadId":"cold-goal","goal":{"status":"active"}}}' ;;
    *'"method":"thread/unsubscribe"'*)
      printf '{"id":%s,"result":{"status":"notLoaded"}}\n' "$id" ;;
    *'"method":"thread/resume"'*)
      printf '{"id":%s,"result":{"thread":{"id":"cold-goal","modelProvider":"~"}}}\n' "$id"
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"cold-goal","turn":{"id":"resumed"}}}'
      printf '%s\n' '{"method":"thread/goal/updated","params":{"threadId":"cold-goal","goal":{"status":"complete"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"cold-goal","turn":{"id":"resumed","status":"completed"}}}' ;;
    *'"method":"thread/goal/get"'*)
      printf '{"id":%s,"result":{"goal":{"status":"complete"}}}\n' "$id" ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
    );
    fixture
        .client
        .mutate_thread_goal(
            "thread/goal/set",
            json!({
                "threadId":"cold-goal", "status":"active"
            }),
        )
        .await
        .unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), fixture.client.run_turn_with_cancel(
        ExecutionRequest {
            task_id: "cold-goal-owner".into(),
            bot: json!([{"shell_type":"Codex"}]),
            model_config: json!({"model_id":"gpt-test","base_url":"http://synthetic.invalid/v1","api_key":"synthetic-key"}),
            ..ExecutionRequest::default()
        },
        CodexAppServerTurnOptions {
            resume_thread_id: Some("cold-goal".into()),
            resume_goal_only: true,
            ..CodexAppServerTurnOptions::default()
        }
    )).await;
    fixture.client.restart().await;
    assert!(
        result.as_ref().is_ok_and(|result| result.is_ok()),
        "Cold Goal recovery failed: {result:?}"
    );
}

#[tokio::test]
async fn recovered_goal_route_is_bound_before_native_resume_can_start_model_work() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"thread/unsubscribe"'*)
      printf '{"id":%s,"result":{"status":"notLoaded"}}\n' "$id" ;;
    *'"method":"thread/resume"'*)
      touch "$(dirname "$0")/resume-entered"
      while [ ! -f "$(dirname "$0")/resume-release" ]; do sleep 0.01; done
      printf '{"id":%s,"result":{"thread":{"id":"recovered-goal-route","modelProvider":"~","turns":[]}}}\n' "$id"
      printf '%s\n' '{"method":"thread/goal/updated","params":{"threadId":"recovered-goal-route","goal":{"status":"active"}}}'
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"recovered-goal-route","turn":{"id":"recovered-turn"}}}'
      printf '%s\n' '{"method":"thread/goal/updated","params":{"threadId":"recovered-goal-route","goal":{"status":"complete"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"recovered-goal-route","turn":{"id":"recovered-turn","status":"completed"}}}' ;;
    *'"method":"thread/goal/get"'*)
      printf '{"id":%s,"result":{"goal":{"status":"complete"}}}\n' "$id" ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
    );
    let request = ExecutionRequest {
        task_id: "recovering-goal-owner".into(),
        bot: json!([{"shell_type":"Codex"}]),
        model_config: json!({"model_id":"gpt-test","base_url":"http://synthetic.invalid/v1","api_key":"synthetic-key"}),
        ..ExecutionRequest::default()
    };
    let client = fixture.client.clone();
    let running = tokio::spawn(async move {
        client
            .run_turn_with_cancel(
                request,
                CodexAppServerTurnOptions {
                    resume_thread_id: Some("recovered-goal-route".into()),
                    resume_goal_only: true,
                    ..CodexAppServerTurnOptions::default()
                },
            )
            .await
    });
    let entered = fixture._directory.path().join("resume-entered");
    tokio::time::timeout(Duration::from_secs(5), async {
        while !entered.try_exists().unwrap() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("native resume must reach the observed pre-response checkpoint");
    let bound_before_response = local_model_proxy::thread_has_bound_route("recovered-goal-route");
    fs::write(fixture._directory.path().join("resume-release"), "").unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap();
    fixture.client.restart().await;
    assert!(result.is_ok(), "Goal recovery failed: {result:?}");
    assert!(
        bound_before_response,
        "native resume can start Goal inference before returning its RPC response"
    );
}

impl Fixture {
    async fn resume_work(&self, thread: &str) -> Result<Value, String> {
        self.client.reconcile_mcp_connections(thread, None).await?;
        self.client
            .request("thread/resume", json!({"threadId":thread}))
            .await
    }

    fn new() -> Self {
        Self::with_script(
            r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"thread/goal/set"'*|*'"method":"thread/goal/get"'*)
      printf '{"id":%s,"result":{"goal":{"status":"active"},"pid":%s}}\n' "$id" "$$" ;;
    *'"method":"thread/goal/clear"'*)
      printf '{"id":%s,"result":{"goal":null,"pid":%s}}\n' "$id" "$$" ;;
    *) printf '{"id":%s,"result":{"turnId":"turn-2","status":"unsubscribed","pid":%s}}\n' "$id" "$$" ;;
  esac
done
"#,
        )
    }

    fn with_script(script: &str) -> Self {
        let environment = LaunchEnvironment::new();
        let directory = tempfile::tempdir().unwrap();
        let binary = directory.path().join("codex");
        let script = crate::test_env::with_codex_bundled_catalog(script);
        fs::write(&binary, script).unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let client = CodexAppServerClient::isolated_for_test(
            binary.to_str().unwrap(),
            directory.path().join("native-home"),
        );
        Self {
            client,
            _directory: directory,
            _environment: environment,
        }
    }
}

// Windows ChildStdin acknowledges bytes before its blocking worker returns
// from the pipe write. Model that exact cancellation boundary deterministically.
struct GatedFrameWriter {
    block_before_write: bool,
    entered: Option<oneshot::Sender<()>>,
    release: oneshot::Receiver<()>,
    bytes: Vec<u8>,
}

impl AsyncWrite for GatedFrameWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.block_before_write {
            if let Some(entered) = self.entered.take() {
                let _ = entered.send(());
            }
            return Poll::Pending;
        }
        self.bytes.extend_from_slice(bytes);
        Poll::Ready(Ok(bytes.len()))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if let Some(entered) = self.entered.take() {
            let _ = entered.send(());
        }
        Pin::new(&mut self.release).poll(cx).map(|result| {
            result.map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "flush gate closed"))
        })
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll_flush(cx)
    }
}

#[tokio::test]
async fn cancelling_before_dispatch_or_during_complete_frame_flush_preserves_transport() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let original_pid = pid(client).await;
    let old = client.existing_process().await.unwrap();
    for block_before_write in [true, false] {
        let method = if block_before_write {
            "config/batchWrite"
        } else {
            "thread/read"
        };
        let params = json!({});
        let (request_id, handle, _response) = client
            .prepare_request_with_process(false, None, method, &params)
            .await
            .unwrap();
        let line = CodexAppServerHandle::encode_message(
            json!({"method":method,"id":request_id,"params":params}),
        )
        .unwrap();
        let (entered, entered_rx) = oneshot::channel();
        let (release, release_rx) = oneshot::channel();
        let writer = Arc::new(Mutex::new(GatedFrameWriter {
            block_before_write,
            entered: Some(entered),
            release: release_rx,
            bytes: Vec::new(),
        }));
        let mut write = Box::pin(async {
            let mut pending = PendingCodexRequest::new(request_id, handle.clone());
            handle
                .write_line(
                    writer.clone().lock_owned().await,
                    &line,
                    block_before_write.then_some(&mut pending),
                    Instant::now() + Duration::from_secs(5),
                    false,
                )
                .await
        });
        timeout(Duration::from_secs(5), async {
            tokio::select! {
                result = entered_rx => result.unwrap(),
                result = &mut write => panic!("write did not reach the cancellation boundary: {result:?}"),
            }
        }).await.unwrap();
        drop(write);
        assert!(!old.notifications.is_closed());
        assert!(!old.pending.lock().await.contains_key(&request_id));
        if !block_before_write {
            // A later writer cannot overtake the accepted but unflushed frame.
            assert!(writer.try_lock().is_err());
        }
        let _ = release.send(());
        let written = timeout(Duration::from_secs(5), writer.lock())
            .await
            .unwrap();
        if block_before_write {
            assert!(written.bytes.is_empty());
        } else {
            assert_eq!(written.bytes, line);
        }
        drop(written);
        let response = timeout(
            Duration::from_secs(5),
            client.request("config/read", json!({})),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response["pid"], original_pid);
    }
    client.restart().await;
}

#[tokio::test]
async fn cancelled_complete_frame_flush_recovers_at_the_original_deadline() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let original_pid = pid(client).await;
    let (request_id, old, _response) = client
        .prepare_request_with_process(false, None, "config/batchWrite", &json!({}))
        .await
        .unwrap();
    let mut exit = old.notifications.subscribe_all();
    let (entered, entered_rx) = oneshot::channel();
    let (_release, release_rx) = oneshot::channel();
    let writer = Arc::new(Mutex::new(GatedFrameWriter {
        block_before_write: false,
        entered: Some(entered),
        release: release_rx,
        bytes: Vec::new(),
    }));
    let mut write = Box::pin(async {
        let mut pending = PendingCodexRequest::new(request_id, old.clone());
        old.write_line(
            writer.clone().lock_owned().await,
            b"{}\n",
            Some(&mut pending),
            Instant::now(),
            false,
        )
        .await
    });
    timeout(Duration::from_secs(5), async {
        tokio::select! {
            result = entered_rx => result.unwrap(),
            result = &mut write => panic!("write did not reach the flush boundary: {result:?}"),
        }
    })
    .await
    .unwrap();
    drop(write);
    timeout(Duration::from_secs(5), async {
        loop {
            if exit.recv().await.unwrap()["method"] == "codex/app-server/exited" {
                break;
            }
        }
    })
    .await
    .unwrap();
    let response = timeout(
        Duration::from_secs(5),
        client.request("config/read", json!({})),
    )
    .await
    .unwrap()
    .unwrap();
    assert_ne!(response["pid"], original_pid);
    assert!(old.pending.lock().await.is_empty());
    client.restart().await;
}

#[tokio::test]
async fn cancelling_partial_config_frame_restarts_transport_and_unlocks_config_reads() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
dir=$(dirname "$0")
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialized"'*)
      if [ ! -e "$dir/first-process" ]; then
        touch "$dir/first-process"
        dd bs=1 count=64 of=/dev/null 2>/dev/null
        printf '%s\n' '{"method":"test/frame-prefix-read"}'
        IFS= read -r release < "$dir/hold"
      fi
      continue ;;
  esac
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  printf '{"id":%s,"result":{"pid":%s}}\n' "$id" "$$"
done
"#,
    );
    assert!(std::process::Command::new("mkfifo")
        .arg(fixture._directory.path().join("hold"))
        .status()
        .unwrap()
        .success());
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let old_pid = pid(client).await;
    let old = client.existing_process().await.unwrap();
    let mut notifications = old.notifications.subscribe_all();
    let mut write = Box::pin(client.request(
        "config/batchWrite",
        json!({"edits":[{"keyPath":"test", "value":"x".repeat(2 * 1024 * 1024)}]}),
    ));
    let prefix = timeout(Duration::from_secs(5), async {
        tokio::select! {
            notification = notifications.recv() => Ok(notification.unwrap()),
            result = &mut write => Err(result),
        }
    })
    .await;
    let blocked_on_write = old.stdin.try_lock().is_err();
    // The child acknowledged receiving bytes, then stopped reading. Dropping the
    // caller here is the same cancellation boundary as an RPC deadline.
    drop(write);

    let read = timeout(
        Duration::from_secs(5),
        client.request("config/read", json!({})),
    )
    .await;
    let pending_cleared = old.pending.lock().await.is_empty();
    client.restart().await;

    assert_eq!(prefix.unwrap().unwrap()["method"], "test/frame-prefix-read");
    assert!(blocked_on_write, "the frame was not completely sent");
    let result = read
        .expect("config read must acquire its gate after the interrupted process is stopped")
        .unwrap();
    assert_ne!(result["pid"], old_pid);
    assert!(
        pending_cleared,
        "interrupted process retained pending requests"
    );
}

#[tokio::test]
async fn native_close_notification_does_not_admit_a_resume_before_teardown_finishes() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
attempts=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$(dirname "$0")/requests.jsonl"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"thread/resume"'*)
      attempts=$((attempts + 1))
      if [ "$attempts" -eq 1 ]; then
        printf '%s\n' '{"method":"thread/closed","params":{"threadId":"thread-1"}}'
      fi
      if [ "$attempts" -lt 3 ]; then
        printf '{"id":%s,"error":{"code":-32600,"message":"thread thread-1 is closing; retry thread/resume after the thread is closed"}}\n' "$id"
      else
        printf '{"id":%s,"result":{"thread":{"id":"thread-1"},"pid":%s}}\n' "$id" "$$"
      fi ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
    );
    let params = json!({
        "threadId":"thread-1",
        "permissions":":read-only",
        "approvalsReviewer":"user",
        "config":{"mcp_servers.test.http_headers.context":"current-batch"}
    });
    let result = fixture
        .client
        .request_for_launch_config(
            "thread/resume",
            params.clone(),
            &CodexLaunchConfig::default(),
        )
        .await
        .unwrap();
    assert_eq!(result["thread"]["id"], "thread-1");
    assert_eq!(result["pid"], pid(&fixture.client).await);
    let requests: Vec<Value> = fs::read_to_string(fixture._directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let resumes: Vec<_> = requests
        .iter()
        .filter(|request| request["method"] == "thread/resume")
        .collect();
    assert_eq!(resumes.len(), 3);
    assert!(resumes.iter().all(|request| request["params"] == params));
    assert_eq!(
        requests
            .iter()
            .filter(|request| request["method"] == "initialize")
            .count(),
        1
    );
    assert!(!requests
        .iter()
        .any(|request| request["method"] == "turn/start"));
    fixture.client.restart().await;
}

impl Drop for Fixture {
    fn drop(&mut self) {
        shared_codex_app_server_states()
            .states
            .lock()
            .unwrap()
            .remove(&(self.client.binary.clone(), self.client.home.clone()));
        self.client.state.try_lock().unwrap().process.take();
    }
}

#[tokio::test]
async fn concurrent_work_coalesces_mcp_reload_and_later_work_can_retry() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$(dirname "$0")/requests.jsonl"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"test/fail-mcp"'*)
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"one","name":"calendar","status":"ready"}}'
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"two","name":"mail","status":"failed"}}'
      result='{}' ;;
    *'"method":"mcpServerStatus/list"'*)
      case "$line" in
        *'"serverName":"calendar"'*) result='{"data":[{"name":"calendar","runtimeStatus":"failed"}]}' ;;
        *) result='{"data":[{"name":"mail","runtimeStatus":"failed"}]}' ;;
      esac ;;
    *'"method":"config/mcpServer/reload"'*)
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"one","name":"calendar","status":"starting"}}'
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"one","name":"calendar","status":"failed"}}'
      result='{}' ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#,
    );
    fixture
        .client
        .request("test/fail-mcp", json!({}))
        .await
        .unwrap();
    // Reply prediction may resume the source thread before the next work turn.
    fixture
        .client
        .request("thread/resume", json!({"threadId":"one"}))
        .await
        .unwrap();
    let passive = fs::read_to_string(fixture._directory.path().join("requests.jsonl")).unwrap();
    assert!(!passive.contains("mcpServerStatus/list"));
    assert!(!passive.contains("config/mcpServer/reload"));
    let (one, two) = tokio::join!(fixture.resume_work("one"), fixture.resume_work("two"),);
    one.unwrap();
    two.unwrap();
    fixture.resume_work("one").await.unwrap();
    let requests: Vec<Value> = fs::read_to_string(fixture._directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "config/mcpServer/reload")
            .count(),
        2
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "thread/resume")
            .count(),
        4
    );
    assert!(!requests
        .iter()
        .any(|r| r["method"] == "turn/start" || r["method"] == "mcpServer/tool/call"));
    let reload = requests
        .iter()
        .position(|r| r["method"] == "config/mcpServer/reload")
        .unwrap();
    let resume = requests
        .iter()
        .enumerate()
        .filter(|(_, r)| r["method"] == "thread/resume" && r["params"]["threadId"] == "one")
        .nth(1)
        .map(|(index, _)| index)
        .unwrap();
    assert!(reload < resume);
    fixture.client.restart().await;
}

#[tokio::test]
async fn authentication_required_mcp_does_not_trigger_native_reload() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$(dirname "$0")/requests.jsonl"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"test/fail-mcp"'*)
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"one","name":"mail","status":"failed"}}'
      result='{}' ;;
    *'"method":"mcpServerStatus/list"'*) result='{"data":[{"name":"mail","runtimeStatus":"authenticationRequired"}]}' ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#,
    );
    fixture
        .client
        .request("test/fail-mcp", json!({}))
        .await
        .unwrap();
    for _ in 0..2 {
        fixture.resume_work("one").await.unwrap();
    }
    let requests: Vec<Value> = fs::read_to_string(fixture._directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "mcpServerStatus/list")
            .count(),
        1
    );
    assert!(!requests
        .iter()
        .any(|r| r["method"] == "config/mcpServer/reload"));
    fixture.client.restart().await;
}

#[tokio::test]
async fn failed_mcp_status_query_preserves_the_next_work_admission() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$(dirname "$0")/requests.jsonl"
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"test/fail-mcp"'*)
      printf '%s\n' '{"method":"mcpServer/startupStatus/updated","params":{"threadId":"one","name":"calendar","status":"failed"}}'
      result='{}' ;;
    *'"method":"mcpServerStatus/list"'*)
      marker="$(dirname "$0")/status-attempted"
      if [ ! -f "$marker" ]; then
        touch "$marker"
        printf '{"id":%s,"error":{"code":-32000,"message":"status unavailable"}}\n' "$id"
        continue
      fi
      result='{"data":[{"name":"calendar","runtimeStatus":"failed"}]}' ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
done
"#,
    );
    fixture
        .client
        .request("test/fail-mcp", json!({}))
        .await
        .unwrap();
    fixture.resume_work("one").await.unwrap();
    fixture.resume_work("one").await.unwrap();
    let requests: Vec<Value> = fs::read_to_string(fixture._directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "config/mcpServer/reload")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "thread/resume")
            .count(),
        2
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "initialize")
            .count(),
        1
    );
    fixture.client.restart().await;
}

async fn pid(client: &CodexAppServerClient) -> u32 {
    client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .child
        .id()
        .unwrap()
}

#[tokio::test]
async fn existing_control_requests_keep_the_original_process_after_capability_change() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    let _activation = crate::services::capability_activation::activate().await;
    client.ensure_started().await.unwrap();
    let original_pid = pid(client).await;
    let environment = client.state.lock().await.process_environment.clone();
    assert!(client.state.lock().await.active_threads.is_empty());

    // Publish after startup to reproduce the native-continuation control race.
    crate::services::capability_activation::mark_changed();
    let revision = crate::services::capability_activation::revision().to_string();
    assert_ne!(environment["WEGENT_CAPABILITY_REVISION"], revision);

    assert_eq!(
        client
            .steer_turn("thread-1", "turn-2", None, json!([]), None)
            .await
            .unwrap(),
        "turn-2"
    );
    interrupt_shared_turn(client, "thread-1", "turn-2")
        .await
        .unwrap();
    assert_eq!(
        client.request_thread_unsubscribe("thread-1").await.unwrap()["pid"],
        original_pid
    );
    client.reload_user_skills().await.unwrap();
    assert_eq!(pid(client).await, original_pid);
    assert_eq!(client.state.lock().await.process_environment, environment);

    let refreshed = client
        .request("thread/read", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_ne!(pid(client).await, original_pid);
    assert_eq!(refreshed["pid"], pid(client).await);
    assert_eq!(
        client.state.lock().await.process_environment["WEGENT_CAPABILITY_REVISION"],
        revision
    );
    client.restart().await;
}

#[tokio::test]
async fn existing_control_request_does_not_start_a_missing_process() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    let result = client
        .steer_turn("thread-1", "turn-2", None, json!([]), None)
        .await;
    assert_eq!(result.unwrap_err(), "codex app-server is not running");
    assert!(client.state.lock().await.process.is_none());
}

#[tokio::test]
async fn existing_control_request_cleans_up_an_exited_process_without_replacement() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    {
        let mut state = client.state.lock().await;
        let child = &mut state.process.as_mut().unwrap().child;
        child.kill().await.unwrap();
        child.wait().await.unwrap();
    }
    let result = client
        .steer_turn("thread-1", "turn-2", None, json!([]), None)
        .await;
    assert_eq!(result.unwrap_err(), "codex app-server is not running");
    assert!(client.state.lock().await.process.is_none());
}

#[tokio::test]
async fn request_restarts_shared_process_after_stdout_reader_stops_on_parse_error() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"test/corrupt"'*)
      printf '{"id":%s,"result":}\n' "$id" ;;
    *) printf '{"id":%s,"result":{"pid":%s}}\n' "$id" "$$" ;;
  esac
done
"#,
    );
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let original_pid = pid(client).await;
    let error = client.request("test/corrupt", json!({})).await.unwrap_err();
    assert!(
        error.contains("failed to parse codex JSON-RPC message"),
        "{error}"
    );
    let recovered = timeout(
        Duration::from_secs(3),
        client.request("test/ping", json!({})),
    )
    .await
    .expect("subsequent request must replace the process after reader exit")
    .unwrap();
    assert_ne!(recovered["pid"], original_pid);
    client.restart().await;
}

#[tokio::test]
async fn native_continuation_protects_idle_paths_after_local_request_ownership_ends() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    let _activation = crate::services::capability_activation::activate().await;
    client.ensure_started().await.unwrap();
    let original_pid = pid(client).await;
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    client.run_thread_action("thread-1", async {
        hub.send(json!({"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-2"}}})).await;
        assert_eq!(client.state.lock().await.active_threads_snapshot().get("thread-1"), Some(&1));
    }).await;
    assert!(client.state.lock().await.active_threads.is_empty());
    crate::services::capability_activation::mark_changed();

    client.ensure_started().await.unwrap();
    assert_eq!(
        client
            .request("thread/read", json!({"threadId":"thread-1"}))
            .await
            .unwrap()["pid"],
        original_pid
    );
    client
        .mutate_thread_goal("thread/goal/clear", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_eq!(client.restart_if_idle().await, Err((1, 0)));
    let mutation = client
        .mutate_auth_if_idle(|| panic!("A running native turn must block configuration mutation"))
        .await;
    assert_eq!(
        mutation,
        Err(CodexIdleMutationError::Busy {
            active_turn_count: 1,
            pending_request_count: 0
        })
    );
    client
        .configure_runtime_proxy(Some("http://127.0.0.1:7890"))
        .await
        .unwrap();
    let generation = client.state.lock().await.thread_generations["thread-1"];
    assert!(!client
        .request_thread_unsubscribe_if_idle("thread-1", generation)
        .await
        .unwrap());
    assert_eq!(pid(client).await, original_pid);

    hub.send(json!({"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-2","status":"completed"}}})).await;
    client
        .request("thread/read", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_ne!(pid(client).await, original_pid);
    client.restart().await;
}

#[tokio::test]
async fn native_completion_wakes_a_resume_waiting_for_thread_admission() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    hub.send(
        json!({"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-2"}}}),
    )
    .await;
    client
        .state
        .lock()
        .await
        .thread_context_configurations
        .insert("thread-1".into(), Map::new());
    let plan = CodexThreadPlan {
        start: CodexThreadStart::Request {
            operation: "thread/resume",
            params: json!({"threadId":"thread-1"}),
        },
        resume_requested: true,
        fork_requested: false,
    };
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    let mut admission = Box::pin(client.prepare_thread_admission(&plan, &request, &launch));
    assert!(futures_util::poll!(&mut admission).is_pending());
    hub.send(json!({"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-2","status":"completed"}}})).await;
    let admitted = timeout(Duration::from_secs(1), admission)
        .await
        .unwrap()
        .unwrap();
    drop(admitted);
    client.finish_thread_activity("thread-1", false).await;
    client.restart().await;
}

#[tokio::test]
async fn an_active_goal_without_a_live_turn_does_not_block_resume_admission() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    // A loaded native Goal protects restarts; cold Goal metadata alone does not.
    hub.send(json!({"method":"thread/started","params":{"thread":{"id":"thread-1"}}}))
        .await;
    hub.send(json!({"method":"thread/goal/updated","params":{
        "threadId":"thread-1","turnId":null,"goal":{"status":"active"}
    }}))
    .await;
    client
        .state
        .lock()
        .await
        .thread_context_configurations
        .insert("thread-1".into(), Map::new());
    assert_eq!(client.restart_if_idle().await, Err((1, 0)));

    let plan = CodexThreadPlan {
        start: CodexThreadStart::Request {
            operation: "thread/resume",
            params: json!({"threadId":"thread-1"}),
        },
        resume_requested: true,
        fork_requested: false,
    };
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    let admitted = timeout(
        Duration::from_secs(1),
        client.prepare_thread_admission(&plan, &request, &launch),
    )
    .await;
    client.restart().await;
    drop(
        admitted
            .expect("An active Goal must not wait for its own recovery to start")
            .unwrap(),
    );
}

#[tokio::test]
async fn goal_resume_waits_for_local_and_native_turns_but_not_continuation_eligibility() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    // A loaded native Goal protects restarts; cold Goal metadata alone does not.
    hub.send(json!({"method":"thread/started","params":{"thread":{"id":"thread-1"}}}))
        .await;
    let plan = CodexThreadPlan {
        start: CodexThreadStart::Request {
            operation: "thread/resume",
            params: json!({"threadId":"thread-1"}),
        },
        resume_requested: true,
        fork_requested: false,
    };
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    for local_owner in [true, false] {
        hub.send(json!({"method":"thread/goal/updated","params":{
            "threadId":"thread-1","goal":{"status":"active"}
        }}))
        .await;
        client
            .state
            .lock()
            .await
            .thread_context_configurations
            .insert("thread-1".into(), Map::new());
        if local_owner {
            client.mark_thread_active("thread-1").await;
        } else {
            hub.send(json!({"method":"turn/started","params":{
                "threadId":"thread-1","turn":{"id":"live","status":"inProgress"}
            }}))
            .await;
        }
        let mut admission = Box::pin(client.prepare_thread_admission(&plan, &request, &launch));
        assert!(futures_util::poll!(&mut admission).is_pending());
        if local_owner {
            client.finish_thread_activity("thread-1", true).await;
        } else {
            hub.send(json!({"method":"turn/completed","params":{
                "threadId":"thread-1","turn":{"id":"live","status":"completed"}
            }}))
            .await;
        }
        let admitted = timeout(Duration::from_secs(1), admission).await;
        if admitted.is_err() {
            client.restart().await;
        }
        drop(
            admitted
                .expect("Goal eligibility cannot retain a completed turn's admission")
                .unwrap(),
        );
        client.finish_thread_activity("thread-1", true).await;
        assert_eq!(client.restart_if_idle().await, Err((1, 0)));
    }
    client.restart().await;
}

#[tokio::test]
async fn active_goal_resume_still_waits_for_configuration_teardown() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    client.ensure_started().await.unwrap();
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    // A loaded native Goal protects restarts; cold Goal metadata alone does not.
    hub.send(json!({"method":"thread/started","params":{"thread":{"id":"thread-1"}}}))
        .await;
    hub.send(json!({"method":"thread/goal/updated","params":{
        "threadId":"thread-1","goal":{"status":"active"}
    }}))
    .await;
    let original_pid = pid(client).await;
    let plan = CodexThreadPlan {
        start: CodexThreadStart::Request {
            operation: "thread/resume",
            params: json!({"threadId":"thread-1","config":{
                "mcp_servers.test.http_headers.context":"new-authority"
            }}),
        },
        resume_requested: true,
        fork_requested: false,
    };
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    let mut admission = Box::pin(client.prepare_thread_admission(&plan, &request, &launch));
    assert!(futures_util::poll!(&mut admission).is_pending());
    // The single native response reader processes unsubscribe before this read.
    client
        .request("thread/read", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert!(
        futures_util::poll!(&mut admission).is_pending(),
        "Goal recovery must not overtake native MCP teardown"
    );
    hub.send(json!({"method":"thread/closed","params":{"threadId":"thread-1"}}))
        .await;
    let admitted = timeout(Duration::from_secs(1), admission).await;
    if admitted.is_err() {
        client.restart().await;
    }
    drop(
        admitted
            .expect("Native close must admit Goal recovery without clearing its metadata")
            .unwrap(),
    );
    assert_eq!(pid(client).await, original_pid);
    assert_eq!(
        client
            .request("thread/goal/get", json!({"threadId":"thread-1"}))
            .await
            .unwrap()["goal"]["status"],
        "active"
    );
    client.finish_thread_activity("thread-1", false).await;
    client.restart().await;
}

#[tokio::test]
async fn reading_a_persisted_goal_does_not_block_its_recovery_admission() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    let response = client
        .request("thread/goal/get", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_eq!(response["goal"]["status"], "active");
    assert!(client.state.lock().await.active_threads.is_empty());
    client
        .state
        .lock()
        .await
        .thread_context_configurations
        .insert("thread-1".into(), Map::new());
    let plan = CodexThreadPlan {
        start: CodexThreadStart::Request {
            operation: "thread/resume",
            params: json!({"threadId":"thread-1"}),
        },
        resume_requested: true,
        fork_requested: false,
    };
    let request = ExecutionRequest::default();
    let launch = CodexLaunchConfig::default();
    let admitted = timeout(
        Duration::from_secs(1),
        client.prepare_thread_admission(&plan, &request, &launch),
    )
    .await
    .expect("A persisted active Goal must be admitted before native work starts")
    .unwrap();
    let resumed = client
        .request("thread/resume", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_eq!(resumed["pid"], response["pid"]);
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    hub.send(
        json!({"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"recovered"}}}),
    )
    .await;
    drop(admitted);
    client.finish_thread_activity("thread-1", false).await;
    hub.send(json!({"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"recovered","status":"completed"}}})).await;
    assert_eq!(client.restart_if_idle().await, Err((1, 0)));
    client
        .mutate_thread_goal("thread/goal/clear", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert!(client
        .state
        .lock()
        .await
        .active_threads_snapshot()
        .is_empty());
    client.restart().await;
}

#[tokio::test]
async fn native_rpc_responses_protect_the_gap_before_turn_and_goal_notifications() {
    let fixture = Fixture::new();
    let client = &fixture.client;
    let _activation = crate::services::capability_activation::activate().await;
    client
        .request("turn/start", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    let original_pid = pid(client).await;
    let hub = client
        .state
        .lock()
        .await
        .process
        .as_ref()
        .unwrap()
        .notifications
        .clone();
    assert_eq!(client.restart_if_idle().await, Err((1, 0)));
    crate::services::capability_activation::mark_changed();
    client.ensure_started().await.unwrap();
    assert_eq!(pid(client).await, original_pid);
    client
        .mutate_thread_goal("thread/goal/set", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    hub.send(json!({"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-2","status":"completed"}}})).await;
    assert_eq!(client.restart_if_idle().await, Err((1, 0)));
    client
        .request("thread/read", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_eq!(pid(client).await, original_pid);
    client
        .mutate_thread_goal("thread/goal/clear", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    client
        .request("thread/read", json!({"threadId":"thread-1"}))
        .await
        .unwrap();
    assert_ne!(pid(client).await, original_pid);
    client.restart().await;
}

#[path = "connection_mcp_process_tests.rs"]
mod connection_mcp;

#[tokio::test]
async fn concurrent_action_resumes_queue_on_the_thread_lifecycle_gate() {
    let fixture = Fixture::with_script(
        r#"#!/bin/sh
dir=$(dirname "$0")
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$dir/requests.jsonl"
  (
    id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
    [ -n "$id" ] || exit 0
    case "$line" in
      *'"method":"thread/resume"'*)
        if mkdir "$dir/resume.lock" 2>/dev/null; then
          sleep 0.2
          rmdir "$dir/resume.lock"
          printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$id"
        else
          printf 'overlap\n' >> "$dir/overlap.log"
          printf '{"id":%s,"error":{"code":-32600,"message":"thread thread-1 already has an active writer"}}\n' "$id"
        fi ;;
      *) printf '{"id":%s,"result":{}}\n' "$id" ;;
    esac
  ) &
done
wait
"#,
    );
    let request = ExecutionRequest {
        task_id: "resume-gate".into(),
        ..ExecutionRequest::default()
    };
    let params = json!({"threadId":"thread-1"}).as_object().unwrap().clone();
    let calls = (0..8).map(|_| {
        fixture
            .client
            .resume_thread_for_action(&request, params.clone())
    });
    let results = timeout(
        Duration::from_secs(15),
        futures_util::future::join_all(calls),
    )
    .await
    .unwrap();
    for result in results {
        result.unwrap();
    }
    assert!(!fixture._directory.path().join("overlap.log").exists());
    fixture.client.restart().await;
}
