// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    sync::{Mutex, MutexGuard, OnceLock},
};

use serde_json::{json, Value};
use wegent_executor::{
    agents::{build_claude_command, build_codex_app_server_command, AgentCommandPlanner},
    artifact_cli::AGENT_INSTRUCTIONS,
    protocol::ExecutionRequest,
};

// Run the shared pre-main host environment scrubber in this integration binary.
use wegent_executor_test_support as _;
use wegent_mcp_runtime::mcp_environment::AVAILABILITY_INSTRUCTIONS;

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
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, previous }
    }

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

fn assert_stream_json_prompt(input: &str, prompt: &str) {
    let frame = input
        .strip_suffix('\n')
        .expect("stdin must end with a newline");
    assert_eq!(
        input.lines().count(),
        1,
        "stdin must contain one JSON frame"
    );
    assert_eq!(
        serde_json::from_str::<Value>(frame).unwrap(),
        json!({
            "type": "user",
            "session_id": "",
            "message": {"role": "user", "content": prompt},
            "parent_tool_use_id": null,
        })
    );
}

#[test]
fn claude_command_sends_text_prompt_through_stream_json_stdin() {
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        model_config: json!({"model_id": "claude-sonnet-4-6"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.program(), "claude");
    let instructions = format!("{AGENT_INSTRUCTIONS}\n\n{AVAILABILITY_INSTRUCTIONS}");
    assert_eq!(
        spec.args(),
        &[
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--disallowedTools",
            "EnterWorktree",
            "--permission-mode",
            "bypassPermissions",
            "--append-system-prompt",
            instructions.as_str(),
            "--model",
            "claude-sonnet-4-6"
        ]
    );
    assert_stream_json_prompt(spec.stdin_input().unwrap(), "implement feature");
}

#[test]
fn claude_command_sends_leading_hyphen_prompt_through_stream_json_stdin() {
    let prompt = "--- 转发的消息 ---\n\n[用户]:\n测试";
    let request = ExecutionRequest {
        prompt: json!(prompt),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.args().iter().any(|arg| arg == prompt));
    assert_eq!(spec.args()[0], "-p");
    assert_eq!(spec.args()[1], "--input-format");
    assert_eq!(spec.args()[2], "stream-json");
    assert_stream_json_prompt(spec.stdin_input().unwrap(), prompt);
}

#[test]
fn claude_command_sends_empty_prompt_through_stream_json_stdin() {
    let request = ExecutionRequest {
        prompt: json!(""),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.args()[0], "-p");
    assert_eq!(spec.args()[1], "--input-format");
    assert_eq!(spec.args()[2], "stream-json");
    assert_stream_json_prompt(spec.stdin_input().unwrap(), "");
}

#[test]
fn claude_command_maps_nested_model_env_to_process_environment() {
    let _lock = env_lock();
    let _managed_home = EnvGuard::remove("WEGENT_CLAUDE_HOME");
    let home = unique_dir("claude-nested-model-home");
    let project_dir = unique_dir("claude-nested-model-project");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "env": {
                "model": "anthropic",
                "model_id": "claude-3-5-sonnet-20241022",
                "api_key": "mock-api-key",
                "base_url": "http://localhost:9999/v1",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
            }
        }),
        project_workspace_path: Some(project_dir.display().to_string()),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(spec.args().contains(&"--model".to_owned()));
    assert!(spec
        .args()
        .contains(&"claude-3-5-sonnet-20241022".to_owned()));
    assert_eq!(
        spec.envs().get("ANTHROPIC_API_KEY").unwrap(),
        "mock-api-key"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_BASE_URL").unwrap(),
        "http://localhost:9999/v1"
    );
    assert_eq!(
        spec.envs()
            .get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
            .unwrap(),
        "1"
    );
    assert_eq!(
        spec.current_dir().unwrap().display().to_string(),
        project_dir.display().to_string()
    );
    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &home.join(".claude").display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &home.join(".claude/skills").display().to_string()
    );
}

#[test]
fn claude_command_maps_supported_context_window_fields_to_process_environment() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let cases = [
        ("model_context_window", json!(1_000_000)),
        ("context_window", json!(200_000)),
        ("contextWindow", json!("128000")),
    ];

    for (key, value) in cases {
        let request = ExecutionRequest {
            prompt: json!("run locally"),
            model_config: json!({key: value}),
            ..ExecutionRequest::default()
        };

        let spec = build_claude_command(&request, "claude");

        let expected = match key {
            "model_context_window" => "1000000",
            "context_window" => "200000",
            "contextWindow" => "128000",
            _ => unreachable!(),
        };
        assert_eq!(
            spec.envs().get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").unwrap(),
            expected
        );
    }
}

#[test]
fn claude_command_ignores_invalid_context_window_values() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");

    for value in [json!(0), json!(-1), json!(true), json!("invalid")] {
        let request = ExecutionRequest {
            prompt: json!("run locally"),
            model_config: json!({"context_window": value}),
            ..ExecutionRequest::default()
        };

        let spec = build_claude_command(&request, "claude");

        assert!(!spec.envs().contains_key("CLAUDE_CODE_MAX_CONTEXT_TOKENS"));
    }

    let invalid_explicit_env = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "env": {"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "invalid"}
        }),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&invalid_explicit_env, "claude");

    assert!(!spec.envs().contains_key("CLAUDE_CODE_MAX_CONTEXT_TOKENS"));
}

#[test]
fn claude_command_applies_context_window_precedence() {
    let _lock = env_lock();
    let _process_context = EnvGuard::set("CLAUDE_CODE_MAX_CONTEXT_TOKENS", "262144");
    let request_context = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({"context_window": 1_000_000}),
        ..ExecutionRequest::default()
    };
    let explicit_context = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "context_window": 1_000_000,
            "env": {"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "524288"}
        }),
        ..ExecutionRequest::default()
    };
    let process_context = ExecutionRequest {
        prompt: json!("run locally"),
        ..ExecutionRequest::default()
    };

    let request_spec = build_claude_command(&request_context, "claude");
    let explicit_spec = build_claude_command(&explicit_context, "claude");
    let process_spec = build_claude_command(&process_context, "claude");

    assert_eq!(
        request_spec
            .envs()
            .get("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
            .unwrap(),
        "1000000"
    );
    assert_eq!(
        explicit_spec
            .envs()
            .get("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
            .unwrap(),
        "524288"
    );
    assert_eq!(
        process_spec
            .envs()
            .get("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
            .unwrap(),
        "262144"
    );
}

#[test]
fn claude_command_configures_autocompact_for_long_context_models() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let _process_output = EnvGuard::remove("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
    let request = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "model": "claude",
            "model_id": "huoshan-deepseek-v4.1-flash",
            "context_window": 1_000_000,
            "max_output_tokens": 128_000,
        }),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    let model_index = spec
        .args()
        .iter()
        .position(|argument| argument == "--model")
        .expect("model flag");
    assert_eq!(
        spec.args()[model_index + 1],
        "huoshan-deepseek-v4.1-flash[1m]"
    );
    assert_eq!(
        spec.envs().get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").unwrap(),
        "1000000"
    );
    assert_eq!(
        spec.envs().get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").unwrap(),
        "800000"
    );
    assert_eq!(
        spec.envs().get("CLAUDE_CODE_MAX_OUTPUT_TOKENS").unwrap(),
        "96000"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_MODEL").unwrap(),
        "huoshan-deepseek-v4.1-flash[1m]"
    );
}

#[test]
fn claude_command_keeps_standard_context_models_unchanged() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let _process_output = EnvGuard::remove("CLAUDE_CODE_MAX_OUTPUT_TOKENS");

    for window in [200_000_u64, 262_144] {
        let request = ExecutionRequest {
            prompt: json!("run locally"),
            model_config: json!({
                "model_id": "claude-sonnet-4",
                "context_window": window,
                "max_output_tokens": 64_000,
            }),
            ..ExecutionRequest::default()
        };

        let spec = build_claude_command(&request, "claude");

        let model_index = spec
            .args()
            .iter()
            .position(|argument| argument == "--model")
            .expect("model flag");
        assert_eq!(spec.args()[model_index + 1], "claude-sonnet-4");
        assert_eq!(
            spec.envs().get("CLAUDE_CODE_MAX_CONTEXT_TOKENS").unwrap(),
            &window.to_string()
        );
        assert!(!spec.envs().contains_key("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
        assert!(!spec.envs().contains_key("CLAUDE_CODE_MAX_OUTPUT_TOKENS"));
        assert!(!spec.envs().contains_key("ANTHROPIC_MODEL"));
    }
}

#[test]
fn claude_command_preserves_existing_long_context_suffix() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let _process_output = EnvGuard::remove("CLAUDE_CODE_MAX_OUTPUT_TOKENS");

    for model_id in ["deepseek-v4.1-flash[1m]", "deepseek-v4.1-flash+1M"] {
        let request = ExecutionRequest {
            prompt: json!("run locally"),
            model_config: json!({
                "model_id": model_id,
                "context_window": 1_000_000,
            }),
            ..ExecutionRequest::default()
        };

        let spec = build_claude_command(&request, "claude");

        let model_index = spec
            .args()
            .iter()
            .position(|argument| argument == "--model")
            .expect("model flag");
        assert_eq!(spec.args()[model_index + 1], model_id);
        assert_eq!(spec.envs().get("ANTHROPIC_MODEL").unwrap(), model_id);
    }
}

#[test]
fn claude_command_defaults_and_caps_long_context_output_budget() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let _process_output = EnvGuard::remove("CLAUDE_CODE_MAX_OUTPUT_TOKENS");

    let cases = [
        (None, "96000"),
        (Some(json!(0)), "96000"),
        (Some(json!("invalid")), "96000"),
        (Some(json!(1)), "1"),
        (Some(json!(8_000)), "8000"),
        (Some(json!("8000")), "8000"),
        (Some(json!(16_000)), "16000"),
        (Some(json!(500_000)), "96000"),
    ];

    for (max_output_tokens, expected) in cases {
        let configured_limit = max_output_tokens.as_ref().and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|value| value.parse().ok()))
                .filter(|value| *value > 0)
        });
        let mut model_config = json!({
            "model_id": "deepseek-v4.1-flash",
            "context_window": 1_000_000,
        });
        if let Some(max_output_tokens) = max_output_tokens {
            model_config["max_output_tokens"] = max_output_tokens;
        }
        let request = ExecutionRequest {
            prompt: json!("run locally"),
            model_config,
            ..ExecutionRequest::default()
        };

        let spec = build_claude_command(&request, "claude");

        assert_eq!(
            spec.envs().get("CLAUDE_CODE_MAX_OUTPUT_TOKENS").unwrap(),
            expected
        );
        if let Some(configured_limit) = configured_limit {
            let output_limit: u64 = spec.envs()["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]
                .parse()
                .unwrap();
            assert!(output_limit <= configured_limit);
        }
        assert_eq!(
            spec.envs().get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").unwrap(),
            "800000"
        );
    }
}

#[test]
fn claude_command_keeps_explicit_output_budget_environment() {
    let _lock = env_lock();
    let _process_context = EnvGuard::remove("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    let _process_output = EnvGuard::remove("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
    let request = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "model_id": "deepseek-v4.1-flash",
            "context_window": 1_000_000,
            "env": {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "32000"},
        }),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(
        spec.envs().get("CLAUDE_CODE_MAX_OUTPUT_TOKENS").unwrap(),
        "32000"
    );
    assert_eq!(
        spec.envs().get("CLAUDE_CODE_AUTO_COMPACT_WINDOW").unwrap(),
        "800000"
    );
}

#[test]
fn claude_command_uses_explicit_default_models_when_set() {
    let _lock = env_lock();
    let _default_haiku = EnvGuard::set("ANTHROPIC_DEFAULT_HAIKU_MODEL", "process-haiku");
    let _default_sonnet = EnvGuard::set("ANTHROPIC_DEFAULT_SONNET_MODEL", "process-sonnet");
    let _default_opus = EnvGuard::set("ANTHROPIC_DEFAULT_OPUS_MODEL", "process-opus");
    let request = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({
            "model": "anthropic",
            "model_id": "claude-sonnet-4",
            "CLAUDE_CODE_SUBAGENT_MODEL": "claude-subagent-custom",
            "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-custom",
            "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-custom",
            "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-custom"
        }),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(
        spec.envs().get("CLAUDE_CODE_SUBAGENT_MODEL").unwrap(),
        "claude-subagent-custom"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_HAIKU_MODEL").unwrap(),
        "claude-haiku-custom"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_SONNET_MODEL").unwrap(),
        "claude-sonnet-custom"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_OPUS_MODEL").unwrap(),
        "claude-opus-custom"
    );
}

#[test]
fn claude_command_defaults_all_model_tiers_to_model_id() {
    let _lock = env_lock();
    let _default_haiku = EnvGuard::remove("ANTHROPIC_DEFAULT_HAIKU_MODEL");
    let _default_sonnet = EnvGuard::remove("ANTHROPIC_DEFAULT_SONNET_MODEL");
    let _default_opus = EnvGuard::remove("ANTHROPIC_DEFAULT_OPUS_MODEL");
    let request = ExecutionRequest {
        prompt: json!("run locally"),
        model_config: json!({"model": "anthropic", "model_id": "claude-sonnet-4"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.envs().contains_key("CLAUDE_CODE_SUBAGENT_MODEL"));
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_HAIKU_MODEL").unwrap(),
        "claude-sonnet-4"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_SONNET_MODEL").unwrap(),
        "claude-sonnet-4"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_DEFAULT_OPUS_MODEL").unwrap(),
        "claude-sonnet-4"
    );
}

#[test]
fn claude_command_maps_git_fields_to_process_environment() {
    let request = ExecutionRequest {
        prompt: json!("open a pull request"),
        extra: serde_json::Map::from_iter([
            ("git_domain".to_owned(), json!("github.com")),
            ("git_repo".to_owned(), json!("wecode-ai/Wegent")),
            ("git_repo_id".to_owned(), json!("12345")),
            ("branch_name".to_owned(), json!("feature/test")),
            (
                "git_url".to_owned(),
                json!("https://github.com/wecode-ai/Wegent.git"),
            ),
        ]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.envs().get("GIT_DOMAIN").unwrap(), "github.com");
    assert_eq!(spec.envs().get("GIT_REPO").unwrap(), "wecode-ai/Wegent");
    assert_eq!(spec.envs().get("GIT_REPO_ID").unwrap(), "12345");
    assert_eq!(spec.envs().get("BRANCH_NAME").unwrap(), "feature/test");
    assert_eq!(
        spec.envs().get("GIT_URL").unwrap(),
        "https://github.com/wecode-ai/Wegent.git"
    );
}

#[test]
fn claude_command_sends_content_block_prompts_through_stdin() {
    let large_image = "a".repeat(256 * 1024);
    let request = ExecutionRequest {
        prompt: json!([
            {"type": "input_text", "text": "describe image"},
            {"type": "input_image", "image_url": format!("data:image/png;base64,{large_image}")}
        ]),
        model_config: json!({"model_id": "claude-sonnet-4-6"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.args()[0], "-p");
    assert!(spec.args().contains(&"--input-format".to_owned()));
    assert!(spec.args().contains(&"stream-json".to_owned()));
    assert!(!spec.args().iter().any(|arg| arg.contains(&large_image)));
    let stdin = spec
        .stdin_input()
        .expect("content block prompt should be sent through stdin");
    assert!(stdin.contains("\"type\":\"user\""));
    assert!(stdin.contains("\"type\":\"image\""));
    assert!(stdin.contains(&large_image));
}

#[test]
fn claude_command_appends_execution_system_prompt() {
    let request = ExecutionRequest {
        prompt: json!("Previous stage output:\nMANUAL_PIPELINE_STAGE_ONE_OUTPUT_CTX_MANUAL_STAGE"),
        system_prompt: concat!(
            "<base_prompt>\n",
            "MANUAL_PIPELINE_STAGE_TWO_SYSTEM_PROMPT\n\n",
            "MANUAL_PIPELINE_STAGE_TWO_MEMBER_PROMPT\n",
            "</base_prompt>"
        )
        .to_owned(),
        model_config: json!({"model_id": "claude-3-5-sonnet-20241022"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let append_flag_index = spec
        .args()
        .iter()
        .position(|arg| arg == "--append-system-prompt")
        .expect("Claude system prompt append flag should be present");
    let appended_prompt = &spec.args()[append_flag_index + 1];
    let query: serde_json::Value = serde_json::from_str(spec.stdin_input().unwrap().trim())
        .expect("Claude stdin should contain a stream-json user message");
    let prompt = query["message"]["content"]
        .as_str()
        .expect("Claude stdin user message should contain text");

    assert!(appended_prompt.contains("MANUAL_PIPELINE_STAGE_TWO_SYSTEM_PROMPT"));
    assert!(appended_prompt.contains("MANUAL_PIPELINE_STAGE_TWO_MEMBER_PROMPT"));
    assert!(prompt.contains("MANUAL_PIPELINE_STAGE_ONE_OUTPUT_CTX_MANUAL_STAGE"));
}

#[test]
fn claude_command_uses_bot_system_prompt_when_request_prompt_absent() {
    let request = ExecutionRequest {
        prompt: json!("run"),
        bot: json!([{"shell_type": "ClaudeCode", "system_prompt": "You are helpful."}]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let append_flag_index = spec
        .args()
        .iter()
        .position(|arg| arg == "--append-system-prompt")
        .expect("Claude system prompt append flag should be present");

    assert_eq!(
        spec.args()[append_flag_index + 1],
        format!("You are helpful.\n\n{AGENT_INSTRUCTIONS}\n\n{AVAILABILITY_INSTRUCTIONS}")
    );
}

#[test]
fn claude_command_maps_flat_resolved_model_config_to_process_environment() {
    let request = ExecutionRequest {
        prompt: json!("run with resolved backend model config"),
        model_config: json!({
            "model": "claude",
            "model_id": "claude-3-5-sonnet-20241022",
            "api_key": "resolved-api-key",
            "base_url": "http://localhost:9999/v1"
        }),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(
        spec.envs().get("ANTHROPIC_API_KEY").unwrap(),
        "resolved-api-key"
    );
    assert_eq!(
        spec.envs().get("ANTHROPIC_BASE_URL").unwrap(),
        "http://localhost:9999/v1"
    );
}

#[test]
fn claude_command_falls_back_to_bot_agent_config_env_for_credentials() {
    let request = ExecutionRequest {
        prompt: json!("run with bot agent config"),
        bot: json!([{
            "shell_type": "ClaudeCode",
            "agent_config": {
                "env": {
                    "model_id": "claude-3-5-sonnet-20241022",
                    "api_key": "bot-api-key",
                    "base_url": "http://localhost:9998/v1"
                }
            }
        }]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(spec
        .args()
        .contains(&"claude-3-5-sonnet-20241022".to_owned()));
    assert_eq!(spec.envs().get("ANTHROPIC_API_KEY").unwrap(), "bot-api-key");
    assert_eq!(
        spec.envs().get("ANTHROPIC_BASE_URL").unwrap(),
        "http://localhost:9998/v1"
    );
}

#[test]
fn claude_command_resumes_saved_task_session() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-session-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let session_dir = executor_home.join("sessions/77");
    fs::create_dir_all(&session_dir).unwrap();
    fs::write(
        session_dir.join(".claude_session_id_987"),
        "saved-session\n",
    )
    .unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("follow up"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(spec.args().contains(&"--resume".to_owned()));
    assert!(spec.args().contains(&"saved-session".to_owned()));
    assert!(spec
        .args()
        .windows(2)
        .any(|args| args == ["--disallowedTools", "EnterWorktree"]));
}

#[test]
fn claude_command_sends_interactive_form_answer_as_tool_result_query() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-interactive-answer-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let session_dir = executor_home.join("sessions/77");
    fs::create_dir_all(&session_dir).unwrap();
    fs::write(
        session_dir.join(".claude_session_id_987"),
        "interactive-session\n",
    )
    .unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("ignored when answering interactive form"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        extra: serde_json::Map::from_iter([(
            "interactive_form_answer".to_owned(),
            json!({
                "type": "interactive_form_question",
                "tool_use_id": "toolu_123",
                "task_id": 77,
                "subtask_id": 88,
                "answers": [{"id": "name", "value": "Wegent"}],
                "success": true,
                "status": "answered",
                "ask_id": "ignored"
            }),
        )]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let query: serde_json::Value = serde_json::from_str(spec.stdin_input().unwrap().trim())
        .expect("interactive form answer should be sent as a JSON tool_result query");

    assert!(spec.args().contains(&"--resume".to_owned()));
    assert!(spec.args().contains(&"interactive-session".to_owned()));
    assert!(spec.args().contains(&"--input-format".to_owned()));
    assert!(spec.args().contains(&"stream-json".to_owned()));
    assert!(!spec
        .args()
        .contains(&"ignored when answering interactive form".to_owned()));
    assert_eq!(query["type"], "user");
    assert_eq!(query["message"]["content"][0]["type"], "tool_result");
    assert_eq!(query["message"]["content"][0]["tool_use_id"], "toolu_123");
    assert_eq!(query["message"]["content"][0]["is_error"], false);
    let payload_text = query["message"]["content"][0]["content"][0]["text"]
        .as_str()
        .unwrap();
    let payload: serde_json::Value = serde_json::from_str(payload_text).unwrap();
    assert_eq!(payload["task_id"], 77);
    assert_eq!(payload["subtask_id"], 88);
    assert!(payload.get("ask_id").is_none());
}

#[test]
fn claude_command_prefers_executor_home_session_over_legacy_workspace() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-session-home-fallback");
    let workspace_root = unique_dir("claude-session-workspace-root");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
    let session_dir = workspace_root.join("77");
    fs::create_dir_all(&session_dir).unwrap();
    fs::create_dir_all(executor_home.join("sessions/77")).unwrap();
    fs::write(
        session_dir.join(".claude_session_id_987"),
        "workspace-session\n",
    )
    .unwrap();
    fs::write(
        executor_home.join("sessions/77/.claude_session_id_987"),
        "home-session\n",
    )
    .unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("follow up"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(spec.args().contains(&"--resume".to_owned()));
    assert!(spec.args().contains(&"home-session".to_owned()));
}

#[test]
fn claude_command_ignores_legacy_workspace_task_session_file() {
    let _lock = env_lock();
    let workspace_root = unique_dir("claude-session-legacy-workspace-root");
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
    let session_dir = workspace_root.join("77");
    fs::create_dir_all(&session_dir).unwrap();
    fs::write(session_dir.join(".claude_session_id"), "legacy-session\n").unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("follow up"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.args().contains(&"--resume".to_owned()));
    assert!(!spec.args().contains(&"legacy-session".to_owned()));
}

#[test]
fn claude_command_seeds_inherited_session_when_no_saved_session_exists() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-session-inherited-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("fork follow up"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        inherited_sessions: vec![json!({
            "agent": "ClaudeCode",
            "botId": 987,
            "sessionId": "inherited-session"
        })],
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(spec.args().contains(&"--resume".to_owned()));
    assert!(spec.args().contains(&"inherited-session".to_owned()));
    assert_eq!(
        fs::read_to_string(executor_home.join("sessions/77/.claude_session_id_987")).unwrap(),
        "inherited-session"
    );
    assert!(!executor_home
        .join("workspace/77/.claude_session_id_987")
        .exists());
}

#[test]
fn claude_command_new_session_deletes_saved_and_legacy_sessions_and_skips_resume() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-session-new-session-home");
    let workspace_root = unique_dir("claude-session-new-session-workspace-root");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
    let session_dir = executor_home.join("sessions/77");
    let legacy_session_dir = workspace_root.join("77");
    fs::create_dir_all(&session_dir).unwrap();
    fs::create_dir_all(&legacy_session_dir).unwrap();
    fs::write(session_dir.join(".claude_session_id_987"), "old-session\n").unwrap();
    fs::write(
        session_dir.join(".claude_session_id"),
        "legacy-old-session\n",
    )
    .unwrap();
    fs::write(
        legacy_session_dir.join(".claude_session_id_987"),
        "workspace-old-session\n",
    )
    .unwrap();
    fs::write(
        legacy_session_dir.join(".claude_session_id"),
        "workspace-legacy-old-session\n",
    )
    .unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        new_session: true,
        prompt: json!("fresh stage"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.args().contains(&"--resume".to_owned()));
    assert!(!session_dir.join(".claude_session_id_987").exists());
    assert!(!session_dir.join(".claude_session_id").exists());
    assert!(!legacy_session_dir.join(".claude_session_id_987").exists());
    assert!(!legacy_session_dir.join(".claude_session_id").exists());
}

#[test]
fn claude_command_does_not_resume_nonpositive_task_sessions() {
    let _lock = env_lock();
    let executor_home = unique_dir("claude-session-zero-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let session_dir = executor_home.join("sessions/0");
    fs::create_dir_all(&session_dir).unwrap();
    fs::write(session_dir.join(".claude_session_id_987"), "stale-zero\n").unwrap();
    let request = ExecutionRequest {
        task_id: "0".to_owned(),
        prompt: json!("fresh"),
        bot: json!([{"id": 987, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.args().contains(&"--resume".to_owned()));
    assert!(!spec.args().contains(&"stale-zero".to_owned()));
}

#[test]
fn claude_command_rejects_unsafe_string_bot_id_for_session_filename() {
    let _lock = env_lock();
    let workspace_root = unique_dir("claude-session-unsafe-bot");
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let task_dir = workspace_root.join("77");
    fs::create_dir_all(task_dir.join(".claude_session_id_x")).unwrap();
    fs::write(workspace_root.join("escape"), "escaped-session\n").unwrap();
    let request = ExecutionRequest {
        task_id: "77".to_owned(),
        prompt: json!("follow up"),
        bot: json!([{"id": "x/../../escape", "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert!(!spec.args().contains(&"--resume".to_owned()));
    assert!(!spec.args().contains(&"escaped-session".to_owned()));
}

#[test]
fn claude_command_uses_workspace_task_dir_for_chat_turn_state() {
    let _lock = env_lock();
    let home = unique_dir("claude-chat-home");
    let _workbench = EnvGuard::set(
        "WEGENT_WORKBENCH_HOME",
        &home.join(".wegent/workbench").display().to_string(),
    );
    let workspace_root = unique_dir("claude-chat-workspace-root");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let request = ExecutionRequest {
        task_id: "42".to_owned(),
        prompt: json!("remember this"),
        bot: json!([{"id": 7, "shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "claude", "model_id": "claude-3-5-sonnet"}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&named_claude_request(request), "claude");
    let task_dir = workspace_root.join("42");
    let agent_home = home.join(".wegent/workbench/agents/alice/default/Claude");

    assert_eq!(spec.current_dir().unwrap(), &task_dir);
    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &agent_home.display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &agent_home.join("skills").display().to_string()
    );
}

#[test]
fn claude_project_task_uses_global_capability_dirs() {
    let _lock = env_lock();
    let _managed_home = EnvGuard::remove("WEGENT_CLAUDE_HOME");
    let home = unique_dir("claude-project-home");
    let project_dir = unique_dir("claude-project-workspace");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("work inside the project"),
        project_workspace_path: Some(project_dir.display().to_string()),
        extra: serde_json::Map::from_iter([(
            "workspace".to_owned(),
            json!({"project": {"project_id": 42}}),
        )]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.current_dir().unwrap(), &project_dir);
    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &home.join(".claude").display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &home.join(".claude/skills").display().to_string()
    );
}

#[test]
fn claude_project_task_with_agent_skills_uses_named_home_skill_dir() {
    let _lock = env_lock();
    let home = unique_dir("claude-project-skill-home");
    let _workbench = EnvGuard::set(
        "WEGENT_WORKBENCH_HOME",
        &home.join(".wegent/workbench").display().to_string(),
    );
    let project_dir = unique_dir("claude-project-skill-workspace");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("work inside the project"),
        project_workspace_path: Some(project_dir.display().to_string()),
        bot: json!([{
            "id": 7,
            "shell_type": "ClaudeCode",
            "skills": ["review"]
        }]),
        extra: serde_json::Map::from_iter([(
            "workspace".to_owned(),
            json!({"project": {"project_id": 42}}),
        )]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&named_claude_request(request), "claude");
    let agent_home = home.join(".wegent/workbench/agents/alice/default/Claude");

    assert_eq!(spec.current_dir().unwrap(), &project_dir);
    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &agent_home.display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &agent_home.join("skills").display().to_string()
    );
}

#[test]
fn claude_project_headers_merge_custom_headers_and_default_headers() {
    let _lock = env_lock();
    let _desktop_version = EnvGuard::remove("WEWORK_APP_VERSION");
    let home = unique_dir("claude-project-headers-home");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _process_headers = EnvGuard::remove("ANTHROPIC_CUSTOM_HEADERS");
    let request = ExecutionRequest {
        prompt: json!("work inside the project"),
        model_config: json!({
            "env": {
                "ANTHROPIC_CUSTOM_HEADERS": "x-custom-user: test",
                "DEFAULT_HEADERS": {
                    "wecode-action": "wecode-cli",
                    "wecode-source": "wecode-cli",
                    "x-weibo-downstream": "shanghai-intranet"
                }
            }
        }),
        extra: serde_json::Map::from_iter([("project_id".to_owned(), json!(42))]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let default_headers: serde_json::Value =
        serde_json::from_str(spec.envs().get("DEFAULT_HEADERS").unwrap()).unwrap();

    assert_eq!(
        spec.envs().get("ANTHROPIC_CUSTOM_HEADERS").unwrap(),
        "x-custom-user: test\nwecode-action: wecode-cli\nwecode-source: wecode-cli\nx-weibo-downstream: shanghai-intranet\nwecode-executor: claudecode\nwecode-project: 42"
    );
    assert_eq!(default_headers["wecode-action"], "wecode-cli");
    assert_eq!(default_headers["wecode-source"], "wecode-cli");
    assert_eq!(default_headers["x-weibo-downstream"], "shanghai-intranet");
    assert_eq!(default_headers["wecode-executor"], "claudecode");
    assert_eq!(default_headers["wecode-project"], "42");
    assert_eq!(
        spec.envs().get("default_headers"),
        spec.envs().get("DEFAULT_HEADERS")
    );
}

#[test]
fn claude_non_project_request_includes_local_tracking_headers() {
    let _lock = env_lock();
    let _desktop_version = EnvGuard::remove("WEWORK_APP_VERSION");
    let home = unique_dir("claude-non-project-headers-home");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _process_headers = EnvGuard::remove("ANTHROPIC_CUSTOM_HEADERS");
    let request = ExecutionRequest {
        prompt: json!("answer without a project"),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let default_headers: serde_json::Value =
        serde_json::from_str(spec.envs().get("DEFAULT_HEADERS").unwrap()).unwrap();

    assert_eq!(
        spec.envs().get("ANTHROPIC_CUSTOM_HEADERS").unwrap(),
        "wecode-action: wegent\nwecode-source: wegent-local\nwecode-executor: claudecode"
    );
    assert_eq!(default_headers["wecode-action"], "wegent");
    assert_eq!(default_headers["wecode-source"], "wegent-local");
    assert_eq!(default_headers["wecode-executor"], "claudecode");
    assert!(default_headers.get("wecode-project").is_none());
}

#[test]
fn claude_standalone_project_zero_keeps_global_capabilities_and_project_header() {
    let _lock = env_lock();
    let _managed_home = EnvGuard::remove("WEGENT_CLAUDE_HOME");
    let home = unique_dir("claude-standalone-zero-home");
    let workspace_root = unique_dir("claude-standalone-zero-workspace");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let _process_headers = EnvGuard::remove("ANTHROPIC_CUSTOM_HEADERS");
    let request = ExecutionRequest {
        task_id: "1904".to_owned(),
        prompt: json!("standalone chat"),
        extra: serde_json::Map::from_iter([
            ("project_id".to_owned(), json!(0)),
            ("standalone_chat_workspace".to_owned(), json!(true)),
        ]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &home.join(".claude").display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &home.join(".claude/skills").display().to_string()
    );
    assert!(spec
        .envs()
        .get("ANTHROPIC_CUSTOM_HEADERS")
        .unwrap()
        .contains("wecode-project: 0"));
}

#[test]
fn claude_standalone_project_zero_with_task_skills_uses_named_home() {
    let _lock = env_lock();
    let home = unique_dir("claude-standalone-skill-home");
    let _workbench = EnvGuard::set(
        "WEGENT_WORKBENCH_HOME",
        &home.join(".wegent/workbench").display().to_string(),
    );
    let workspace_root = unique_dir("claude-standalone-skill-workspace");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _workspace = EnvGuard::set("WORKSPACE_ROOT", &workspace_root.display().to_string());
    let request = ExecutionRequest {
        task_id: "1905".to_owned(),
        prompt: json!("standalone chat with skills"),
        bot: json!([{"id": 1905, "shell_type": "ClaudeCode"}]),
        extra: serde_json::Map::from_iter([
            ("project_id".to_owned(), json!(0)),
            ("standalone_chat_workspace".to_owned(), json!(true)),
            ("skill_names".to_owned(), json!(["task-skill"])),
        ]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&named_claude_request(request), "claude");
    let task_dir = workspace_root.join("1905");
    let agent_home = home.join(".wegent/workbench/agents/alice/default/Claude");

    assert_eq!(spec.current_dir().unwrap(), &task_dir);
    assert_eq!(
        spec.envs().get("CLAUDE_CONFIG_DIR").unwrap(),
        &agent_home.display().to_string()
    );
    assert_eq!(
        spec.envs().get("SKILLS_DIR").unwrap(),
        &agent_home.join("skills").display().to_string()
    );
}

fn named_claude_request(mut request: ExecutionRequest) -> ExecutionRequest {
    request.user_name = Some("alice".into());
    request.team_namespace = Some("default".into());
    request.extra.insert("team_id".into(), json!(10));
    request.extra.insert("team_name".into(), json!("Claude"));
    request.extra.insert(
        "team_owner".into(),
        json!({"kind":"user", "id":1, "name":"alice"}),
    );
    request
}

#[test]
fn claude_command_injects_task_identity_env() {
    let _lock = env_lock();
    let _auth = EnvGuard::remove("AUTH_TOKEN");
    let _task_id = EnvGuard::remove("WEGENT_TASK_ID");
    let _identity = EnvGuard::remove("WEGENT_SKILL_IDENTITY_TOKEN");
    let _user = EnvGuard::remove("WEGENT_SKILL_USER_NAME");
    let request = ExecutionRequest {
        task_id: "525".to_owned(),
        subtask_id: "626".to_owned(),
        prompt: json!("use task scoped skills"),
        auth_token: Some("task-jwt".to_owned()),
        skill_identity_token: Some("skill-jwt".to_owned()),
        user_name: Some("alice".to_owned()),
        model_config: json!({"env": {"EXISTING_VAR": "value"}}),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");

    assert_eq!(spec.envs().get("EXISTING_VAR").unwrap(), "value");
    assert_eq!(spec.envs().get("WEGENT_TASK_ID").unwrap(), "525");
    assert!(spec.envs().get("WEGENT_SUBTASK_ID").is_none());
    assert_eq!(spec.envs().get("AUTH_TOKEN").unwrap(), "task-jwt");
    assert_eq!(
        spec.envs().get("WEGENT_SKILL_IDENTITY_TOKEN").unwrap(),
        "skill-jwt"
    );
    assert_eq!(spec.envs().get("WEGENT_SKILL_USER_NAME").unwrap(), "alice");
    assert!(std::env::var("WEGENT_TASK_ID").is_err());
    assert!(std::env::var("WEGENT_SKILL_IDENTITY_TOKEN").is_err());
}

#[test]
fn claude_command_injects_kb_meta_prompt_for_chat_tasks() {
    let request = ExecutionRequest {
        prompt: json!("Save this file to the selected knowledge base."),
        task_type: Some("chat".to_owned()),
        extra: serde_json::Map::from_iter([
            (
                "kb_meta_prompt".to_owned(),
                json!("Knowledge Bases In Scope:\n- KB Name: 222, KB ID: 1408"),
            ),
            ("is_user_selected_kb".to_owned(), json!(true)),
        ]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let query: serde_json::Value = serde_json::from_str(spec.stdin_input().unwrap().trim())
        .expect("Claude stdin should contain a stream-json user message");
    let prompt = query["message"]["content"]
        .as_str()
        .expect("Claude stdin user message should contain text");

    assert!(prompt.starts_with("<knowledge_base_guidance>\n"));
    assert!(prompt.contains("<knowledge_base_context>\n"));
    assert!(prompt.contains("KB Name: 222, KB ID: 1408"));
    assert!(prompt.contains("wegent_kb_list_documents"));
    assert!(prompt.contains("wegent_kb_read_document_content"));
    assert!(prompt.ends_with("Save this file to the selected knowledge base."));
}

#[test]
fn claude_command_injects_selected_knowledge_for_code_tasks() {
    let request = ExecutionRequest {
        prompt: json!("Implement the requested change."),
        task_type: Some("code".to_owned()),
        extra: serde_json::Map::from_iter([(
            "selected_knowledge_prompt".to_owned(),
            json!("<selected_knowledge_sources><source provider=\"dingtalk\" /></selected_knowledge_sources>"),
        )]),
        ..ExecutionRequest::default()
    };

    let spec = build_claude_command(&request, "claude");
    let query: serde_json::Value = serde_json::from_str(spec.stdin_input().unwrap().trim())
        .expect("Claude stdin should contain a stream-json user message");
    let prompt = query["message"]["content"]
        .as_str()
        .expect("Claude stdin user message should contain text");

    assert!(prompt.starts_with("<selected_knowledge_sources>"));
    assert!(prompt.ends_with("Implement the requested change."));
}

#[test]
fn codex_command_starts_app_server_for_json_rpc_control() {
    let spec = build_codex_app_server_command("codex");

    assert_eq!(spec.program(), "codex");
    assert_eq!(spec.args(), &["app-server"]);
}

#[test]
fn command_planner_routes_claudecode_requests_to_claude_binary() {
    let planner = AgentCommandPlanner::new("claude", "codex");
    let request = ExecutionRequest {
        prompt: json!("hello"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({"model": "anthropic", "model_id": "claude-sonnet-4"}),
        ..ExecutionRequest::default()
    };

    let spec = planner.command_for(&request).unwrap();

    assert_eq!(spec.program(), "claude");
    assert_eq!(spec.args()[0], "-p");
}

#[test]
fn command_planner_keeps_claudecode_requests_on_claude_binary_for_openai_responses_model() {
    let planner = AgentCommandPlanner::new("claude", "codex");
    let request = ExecutionRequest {
        prompt: json!("hello"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let spec = planner.command_for(&request).unwrap();

    assert_eq!(spec.program(), "claude");
    assert_eq!(spec.args()[0], "-p");
}

#[test]
fn command_planner_routes_codex_requests_to_codex_app_server() {
    let planner = AgentCommandPlanner::new("claude", "codex");
    let request = ExecutionRequest {
        bot: json!([{"shell_type": "Codex"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let spec = planner.command_for(&request).unwrap();

    assert_eq!(spec.program(), "codex");
    assert_eq!(spec.args(), &["app-server"]);
}

#[test]
fn command_planner_rejects_unsupported_agent_kinds() {
    let planner = AgentCommandPlanner::new("claude", "codex");
    let request = ExecutionRequest {
        bot: json!([{"shell_type": "Agno"}]),
        ..ExecutionRequest::default()
    };

    let error = planner.command_for(&request).unwrap_err();

    assert!(error.contains("unsupported agent kind"));
}

fn unique_dir(name: &str) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&path);
    path
}
