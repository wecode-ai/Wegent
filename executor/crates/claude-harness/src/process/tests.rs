use serde_json::json;
use std::sync::{Mutex, MutexGuard, OnceLock};

use super::*;

#[test]
fn subscription_control_signals_only_come_from_native_event_fields() {
    use crate::stream::collect_stream_summary;

    let marker = json!({"__deferred_user_input__":true,"success":true,
        "status":"waiting_for_user_response"})
    .to_string();
    for report in [
        marker.as_str(),
        "API Error: Cannot read properties of undefined",
    ] {
        let output = format!(
            "{}\n{}",
            json!({"type":"assistant","message":{"role":"assistant",
                "content":[{"type":"text","text":report}]}}),
            json!({"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn",
                "result":report,"structured_output":{"final_report":report}}),
        );
        let summary = collect_stream_summary(&output, false, true);
        assert_eq!(
            summary.outcome,
            ExecutionOutcome::Completed {
                content: report.into()
            }
        );
        assert!(!summary.retryable_api_error);
    }

    for frame in [
        json!({"type":"user","message":{"content":[{"type":"tool_result","content":marker}]}}),
        json!({"type":"result","subtype":"success","is_error":false,
            "stop_reason":"tool_deferred","result":marker}),
    ] {
        let summary = collect_stream_summary(&frame.to_string(), false, true);
        assert!(matches!(
            summary.outcome,
            ExecutionOutcome::WaitingForUserInput { .. }
        ));
    }

    let output = format!(
        "{}\n{}",
        json!({"type":"error","error":{"message":"API Error: Cannot read properties of undefined"}}),
        json!({"type":"result","subtype":"success","is_error":false,"session_id":"root"}),
    );
    assert!(collect_stream_summary(&output, false, true).retryable_api_error);
}

#[test]
fn subscription_completion_validates_the_root_session_and_ignores_child_failure() {
    let request = ExecutionRequest::default();
    let root = json!({"type":"result","subtype":"success","is_error":false,
        "session_id":"root","structured_output":{"final_report":"Ready"}});
    let child = json!({"type":"result","subtype":"error","is_error":true,
        "session_id":"child","parent_tool_use_id":"","parentToolUseId":"agent","result":"interrupted"});
    let stdout = format!("{root}\n{child}");

    let summary = claude_launch_summary_with_report(&request, &stdout, Some("root"), true);
    assert_eq!(
        summary.outcome,
        ExecutionOutcome::Completed {
            content: String::new()
        }
    );
    assert_eq!(summary.final_report.as_deref(), Some("Ready"));
    assert!(completed_with_content(&summary));

    let summary = claude_launch_summary_with_report(&request, &stdout, Some("other"), true);
    assert!(matches!(summary.outcome, ExecutionOutcome::Failed { .. }));
    assert!(summary.final_report.is_none());
    assert!(!completed_with_content(&summary));
}

#[test]
fn deferred_proxy_reads_native_inline_mcp_configuration() {
    let config =
        json!({"mcpServers":{"healthy":{"type":"http", "url":"${WEGENT_MCP_MANAGED_abc}"}}});
    let spec = CommandSpec::new("claude")
        .arg("--mcp-config")
        .arg(config.to_string());
    assert_eq!(mcp_servers_from_spec(&spec), Some(config));
}

fn env_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn remove(key: &'static str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::remove_var(key);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        if let Some(previous) = &self.previous {
            std::env::set_var(self.key, previous);
        } else {
            std::env::remove_var(self.key);
        }
    }
}

#[test]
fn claude_follow_up_resume_spec_removes_original_stream_json_input_args() {
    let base_spec = CommandSpec::new("claude")
        .arg("-p")
        .arg("--input-format")
        .arg("stream-json")
        .arg("--output-format")
        .arg("stream-json")
        .arg("--verbose")
        .stdin("original query\n");

    let spec = claude_follow_up_resume_spec(
        &base_spec,
        "session-1",
        ClaudeFollowUpQuery::Prompt("Retry to proceed".to_owned()),
    );

    assert_eq!(
        spec.args(),
        &[
            "--output-format",
            "stream-json",
            "--verbose",
            "--resume",
            "session-1",
            "-p",
            "Retry to proceed"
        ]
    );
    assert!(spec.stdin_input().is_none());
}

#[test]
fn claude_missing_session_retry_preserves_role_initialization_and_stream_input() {
    let init = json!({"type":"control_request","request":{"subtype":"initialize",
        "agents":{"reviewer":{"mcpServers":[]}}}});
    let prompt = json!({"type":"user","message":{"role":"user","content":"Review"}});
    let input = format!("{init}\n{prompt}\n");
    let base = CommandSpec::new("claude")
        .arg("-p")
        .arg("--input-format")
        .arg("stream-json")
        .arg("--resume")
        .arg("missing-session")
        .stdin(input.clone());

    let retry = claude_spec_without_resume(&base);

    assert_eq!(retry.args(), ["-p", "--input-format", "stream-json"]);
    assert_eq!(retry.stdin_input(), Some(input.as_str()));
}

#[test]
fn stream_chunk_defaults_are_tuned_for_callback_backpressure() {
    let _lock = env_lock();
    let _chunk_chars = EnvGuard::remove("WEGENT_EXECUTOR_STREAM_CHUNK_CHARS");
    let _reasoning_chunk_chars = EnvGuard::remove("WEGENT_EXECUTOR_STREAM_REASONING_CHUNK_CHARS");

    assert_eq!(stream_text_chunk_chars(), 256);
    assert_eq!(stream_reasoning_chunk_chars(), 4_096);
}

#[test]
fn command_outcome_fields_include_stderr_preview_on_failure() {
    let fields = command_outcome_fields(&CommandOutcome::Failure {
        stderr: "first line\nsecond line".to_owned(),
        stdout: String::new(),
        exit_code: Some(1),
    });

    assert!(fields.contains(&("stderr_preview", "first line\\nsecond line".to_owned())));
}

#[test]
fn failure_message_extracts_claude_terminal_error_from_stdout() {
    let stdout = concat!(
        r#"{"type":"system","subtype":"hook_started"}"#,
        "\n",
        r#"{"type":"result","subtype":"success","is_error":true,"result":"API Error: 502 Bad Gateway"}"#,
    );

    assert_eq!(
        failure_message(Vec::new(), stdout.as_bytes().to_vec()),
        "API Error: 502 Bad Gateway"
    );
}

#[test]
fn failure_message_keeps_stderr_without_terminal_result() {
    assert_eq!(
        failure_message(
            b"command timed out after 300s".to_vec(),
            br#"{"type":"assistant","message":{"content":[{"text":"partial"}]}}"#.to_vec(),
        ),
        "command timed out after 300s"
    );
}

#[test]
fn failure_message_prefers_terminal_result_over_stderr_warning() {
    let stdout = br#"{"type":"result","is_error":true,"result":"Invalid model ID"}"#.to_vec();

    assert_eq!(
        failure_message(b"startup hook warning".to_vec(), stdout),
        "Invalid model ID"
    );
}

#[test]
fn a_bound_claude_followup_rejects_conflicting_root_receipts() {
    let id = "21133dc0-f181-411a-86a8-06a4a7bd9d96";
    let request = ExecutionRequest {
        bound_claude_session_id: Some(id.to_owned()),
        ..Default::default()
    };
    let output = [
        serde_json::json!({"type":"system","subtype":"init","session_id":id}),
        serde_json::json!({"type":"result","subtype":"error_during_execution",
            "parentToolUseId":"child","session_id":"child-session","is_error":true,
            "errors":["API Error: Cannot read properties of undefined"]}),
        serde_json::json!({"type":"result","subtype":"success","result":"foreign","session_id":"foreign"}),
    ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    let summary = claude_launch_summary(&request, &output, None);
    assert!(matches!(summary.outcome, ExecutionOutcome::Failed { .. }));
    assert!(summary.session_id.is_none());
    assert!(summary.deferred_tool_use.is_none());
    assert!(!summary.retryable_api_error);

    let matching = output.replace(
        r#""session_id":"foreign""#,
        &format!(r#""session_id":"{id}""#),
    );
    let summary = claude_launch_summary(&request, &matching, None);
    assert_eq!(summary.session_id.as_deref(), Some(id));
    assert!(matches!(
        summary.outcome,
        ExecutionOutcome::Completed { .. }
    ));
    assert!(!summary.retryable_api_error);
}

#[tokio::test]
async fn edit_fork_arguments_are_used_once_and_root_receipts_must_match_the_target() {
    use crate::protocol::{ClaudeEditBoundary, ClaudeEditFork};

    let source = "52d067be-b52e-46d4-9061-da8d9ecbe902";
    let target = "8dd3069d-5f82-4355-9aea-f56f5bcce3fc";
    let prefix = "1718b82c-2002-4f45-a6bd-836d5277affa";
    let old_user = "acdd0f7a-98ce-4ec6-a89e-9c6b4f4f629a";
    let request = ExecutionRequest {
        bound_claude_session_id: Some(source.into()),
        claude_input_id: Some("3d94cc64-3453-4f6b-85d3-5d251a15d52f".into()),
        claude_edit: Some(ClaudeEditFork {
            target_session_id: target.into(),
            replaced_user_id: old_user.into(),
            boundary: ClaudeEditBoundary::After {
                parent_id: prefix.into(),
            },
        }),
        ..Default::default()
    };
    let base = CommandSpec::new("claude")
        .arg("-p")
        .arg("--resume")
        .arg(source);
    let launch = claude_resume::edit_launch_spec(&base, &request)
        .await
        .unwrap();
    assert_eq!(
        launch.args(),
        [
            "-p",
            "--session-id",
            target,
            "--resume",
            source,
            "--fork-session",
            "--resume-session-at",
            prefix,
            "--resume-drops-turn",
            old_user,
        ],
    );
    for query in [
        ClaudeFollowUpQuery::Prompt("Retry to proceed".into()),
        ClaudeFollowUpQuery::ToolResult(json!({"type":"user", "message":{"role":"user"}})),
    ] {
        let next = claude_follow_up_resume_spec(&base, target, query);
        assert_eq!(
            next.args()
                .windows(2)
                .find(|args| args[0] == "--resume")
                .unwrap()[1],
            target,
        );
        assert!(!next.args().iter().any(|arg| arg == "--session-id"));
        assert!(!next.args().iter().any(|arg| {
            [
                "--fork-session",
                "--resume-session-at",
                "--resume-drops-turn",
            ]
            .contains(&arg.as_str())
        }));
    }
    let wrong = json!({"type":"result","subtype":"success","session_id":source});
    let summary = claude_launch_summary(&request, &wrong.to_string(), Some(source));
    assert!(matches!(summary.outcome, ExecutionOutcome::Failed { .. }));
    assert!(summary.session_id.is_none());
    let right = json!({"type":"result","subtype":"success","session_id":target});
    let summary = claude_launch_summary(&request, &right.to_string(), Some(source));
    assert!(matches!(
        summary.outcome,
        ExecutionOutcome::Completed { .. }
    ));
    assert_eq!(summary.session_id.as_deref(), Some(target));
}
