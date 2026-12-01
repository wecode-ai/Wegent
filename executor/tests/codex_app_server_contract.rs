// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use serde_json::{json, Value};
use tokio::{
    runtime::Runtime,
    sync::{Mutex, MutexGuard},
};
use wegent_executor::{
    agents::{CodexAppServerClient, CodexAppServerEngine, CodexAppServerTurnOptions},
    protocol::ExecutionRequest,
    runner::{AgentEngine, ExecutionOutcome},
};

#[cfg(unix)]
#[path = "codex_app_server_contract/startup.rs"]
mod startup;

#[cfg(unix)]
#[path = "codex_app_server_contract/proxy.rs"]
mod proxy;

macro_rules! shared_runtime_tests {
    ($(async fn $name:ident() $body:block)*) => {
        $(
            #[test]
            fn $name() {
                shared_test_runtime().block_on(async $body)
            }
        )*
    };
}

#[cfg(unix)]
#[path = "codex_app_server_contract/skill_membership.rs"]
mod skill_membership;

#[cfg(unix)]
#[path = "codex_app_server_contract/quota_recovery.rs"]
mod quota_recovery;

shared_runtime_tests! {
async fn codex_shared_app_server_injects_a_durable_provider_boundary_before_turn() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let log = root.path().join("provider-boundary.jsonl");
    let native = write_fake_codex_with_provider_switch(&log);
    let client = CodexAppServerClient::new(native.display().to_string());
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"provider-boundary", "new_session":false,
        "backend_url":"https://backend.example", "user_id":7, "user_name":"synthetic",
        "team_id":12, "team_namespace":"default", "team_name":"agent",
        "team_owner":{"kind":"user","id":7,"name":"synthetic"},
        "bot":[{"id":7,"shell_type":"Codex"}], "prompt":"continue",
        "model_config":{"model":"openai","model_id":"gpt-5.6-sol","protocol":"openai-responses"}
    }))
    .unwrap();
    request
        .extra
        .insert("wework_model_provider_switched".to_owned(), json!(true));

    let outcome = client
        .run_turn_with_cancel(
            request,
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                ..CodexAppServerTurnOptions::default()
            },
        )
        .await
        .expect("provider boundary injection should reach the turn");
    assert_eq!(
        outcome.outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = read_json_lines(&log);
    let methods = messages
        .iter()
        .filter_map(|message| message["method"].as_str())
        .collect::<Vec<_>>();
    let resume = methods
        .iter()
        .position(|method| *method == "thread/resume")
        .expect("thread/resume");
    let inject = methods
        .iter()
        .position(|method| *method == "thread/inject_items")
        .expect("provider boundary injection");
    let turn = methods
        .iter()
        .position(|method| *method == "turn/start")
        .expect("turn/start");
    assert!(resume < inject && inject < turn);
    let item = messages[inject]["params"]["items"][0].clone();
    assert_eq!(
        item,
        wegent_model_proxy::local_model_proxy::provider_switch_boundary_item()
    );
    assert_eq!(item["role"], "developer");
    client.restart().await;
}

async fn codex_named_home_persists_mcp_and_rebinds_followup_credentials() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let log = root.path().join("native.jsonl");
    let native = write_fake_codex_logging_start(&log, &["CODEX_HOME"]);
    let engine = CodexAppServerEngine::new(native.display().to_string());
    let mut request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"persist", "new_session":true,
        "backend_url":"https://backend.example", "user_id":7, "user_name":"synthetic",
        "team_id":12, "team_namespace":"default", "team_name":"agent",
        "team_owner":{"kind":"user","id":7,"name":"synthetic"},
        "bot":[{"id":7,"shell_type":"Codex"}], "prompt":"hello",
        "auth_token":"synthetic-first-secret",
        "mcp_servers":[{"name":"retained", "command":"probe", "env":{"TOKEN":"${{auth_token}}"}}],
        "model_config":{"model":"openai","model_id":"gpt-5","protocol":"openai-responses"}
    })).unwrap();
    assert!(matches!(engine.run(request.clone()).await, ExecutionOutcome::Completed { .. }));
    let path = root.path().join("agents/synthetic/default/agent/config.toml");
    let content = fs::read_to_string(&path).unwrap();
    assert!(content.contains("[mcp_servers.retained]"));
    assert!(!content.contains("synthetic-first-secret"));
    request.task_id = "another-task".to_owned();
    request.mcp_servers.clear();
    request.auth_token = Some("synthetic-second-secret".to_owned());
    assert!(matches!(engine.run(request).await, ExecutionOutcome::Completed { .. }));
    assert_eq!(fs::read_to_string(&path).unwrap(), content);
    let messages: Vec<Value> = fs::read_to_string(&log).unwrap().lines()
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    let starts: Vec<_> = messages.iter().filter(|message| message["method"] == "thread/start").collect();
    assert_eq!(starts.len(), 2);
    for (start, secret) in starts.iter().zip(["synthetic-first-secret", "synthetic-second-secret"]) {
        assert_eq!(start["params"]["config"]["mcp_servers"]["retained"]["env"]["TOKEN"], secret);
    }
    let launches: Vec<_> = messages.iter().filter(|message| message.get("args").is_some()).collect();
    assert_eq!(launches.len(), 2);
    for message in launches {
        let args = message["args"].to_string();
        assert!(!args.contains("synthetic-first-secret"));
        assert!(!args.contains("synthetic-second-secret"));
        assert!(!args.contains("mcp_servers.retained"));
    }
}

async fn codex_agent_home_preserves_spaces_in_environment_and_config_paths() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let workbench = root.path().join("workbench with spaces");
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", workbench.to_str().unwrap());
    let log = root.path().join("native.jsonl");
    let native = write_fake_codex_logging_start(&log, &["CODEX_HOME", "CODEX_SQLITE_HOME"]);
    let engine = CodexAppServerEngine::new(native.display().to_string());
    let request: ExecutionRequest = serde_json::from_value(json!({
        "task_id":"spaces", "new_session":true,
        "backend_url":"https://backend.example", "user_id":7, "user_name":"executing user",
        "team_id":12, "team_namespace":"design  space", "team_name":"agent name",
        "team_owner":{"kind":"group","id":8,"name":"design team"},
        "bot":[{"id":7,"shell_type":"Codex"}], "prompt":"hello",
        "model_config":{"model":"openai","model_id":"gpt-5","protocol":"openai-responses"}
    })).unwrap();
    assert!(matches!(engine.run(request).await, ExecutionOutcome::Completed { .. }));
    let first: Value = serde_json::from_str(fs::read_to_string(&log).unwrap().lines().next().unwrap()).unwrap();
    let home = workbench.join("agents/executing user/design  space/agent name");
    assert_eq!(first["env"]["CODEX_HOME"], home.to_str().unwrap());
    assert_eq!(first["env"]["CODEX_SQLITE_HOME"], home.to_str().unwrap());
    assert!(home.join("runtime/tasks/spaces.json").is_file());
}

async fn codex_bot_home_requires_user_identity_but_not_backend_url() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let log = root.path().join("native.jsonl");
    let native = write_fake_codex(&log);
    let engine = CodexAppServerEngine::new(native.display().to_string());
    let mut request = ExecutionRequest {
        task_id: "identity-contract".to_owned(),
        new_session: true,
        bot: json!([{"id":7,"shell_type":"Codex"}]),
        prompt: json!("implement feature"),
        model_config: json!({"model":"openai","model_id":"gpt-5","protocol":"openai-responses"}),
        ..ExecutionRequest::default()
    };
    assert!(matches!(engine.run(request.clone()).await,
        ExecutionOutcome::Failed { ref message } if message.contains("user identity")));
    assert!(!log.exists());
    request.extra.insert("user_id".to_owned(), json!(7));
    request.user_name = Some("user7".to_owned());
    request.team_namespace = Some("default".to_owned());
    request.extra.insert("team_id".to_owned(), json!(12));
    request.extra.insert("team_name".to_owned(), json!("design"));
    assert!(matches!(engine.run(request).await, ExecutionOutcome::Completed { .. }));
    assert!(log.exists());
    let home = root.path().join("agents/user7/default/design");
    assert!(home.join("runtime/tasks/identity-contract.json").is_file());
    let marker: Value = serde_json::from_slice(&fs::read(home.join("agent.json")).unwrap()).unwrap();
    assert_eq!(marker["user_id"], "7");
    assert!(marker.get("backend_url").is_none());
}

async fn codex_app_server_engine_drives_thread_and_turn_over_json_rpc() {
    let _lock = env_lock().await;
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex(&log_path);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        task_id: "task-525".to_owned(),
        auth_token: Some("task-jwt".to_owned()),
        skill_identity_token: Some("skill-jwt".to_owned()),
        user_name: Some("alice".to_owned()),
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses",
            "reasoning": {"effort": "high", "summary": "concise"}
        }),
        project_workspace_path: Some("/tmp/wegent/project".to_owned()),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = fs::read_to_string(log_path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(messages[0]["method"], "initialize");
    assert_eq!(
        messages[0]["params"]["capabilities"]["experimentalApi"],
        true
    );
    assert_eq!(messages[1]["method"], "initialized");
    assert_eq!(messages[2]["method"], "thread/start");
    assert_eq!(messages[2]["params"]["model"], "gpt-5");
    assert_eq!(messages[2]["params"]["cwd"], "/tmp/wegent/project");
    assert_eq!(messages[2]["params"]["permissions"], ":danger-full-access");
    assert_eq!(messages[2]["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(
        messages[2]["params"]["approvalPolicy"],
        json!({
            "granular": {
                "sandbox_approval": true,
                "rules": false,
                "skill_approval": false,
                "request_permissions": false,
                "mcp_elicitations": true,
            }
        })
    );
    assert_eq!(
        messages[2]["params"]["config"]["shell_environment_policy.set.WEGENT_TASK_ID"],
        "task-525"
    );
    assert_eq!(
        messages[2]["params"]["config"]["shell_environment_policy.set.AUTH_TOKEN"],
        "task-jwt"
    );
    assert_eq!(
        messages[2]["params"]["config"]["shell_environment_policy.set.WEGENT_SKILL_IDENTITY_TOKEN"],
        "skill-jwt"
    );
    assert_eq!(
        messages[2]["params"]["config"]["shell_environment_policy.set.WEGENT_SKILL_USER_NAME"],
        "alice"
    );
    assert_eq!(messages[3]["method"], "turn/start");
    assert_eq!(messages[3]["params"]["threadId"], "thread-1");
    assert_eq!(messages[3]["params"]["model"], "gpt-5");
    assert_eq!(messages[3]["params"]["cwd"], "/tmp/wegent/project");
    assert_eq!(messages[3]["params"]["effort"], "high");
    assert_eq!(messages[3]["params"]["summary"], "concise");
    assert_eq!(
        messages[3]["params"]["input"][0],
        json!({"type": "text", "text": "implement feature", "text_elements": []})
    );
    assert_eq!(messages[3]["params"]["permissions"], ":danger-full-access");
    assert_eq!(messages[3]["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(
        messages[3]["params"]["approvalPolicy"],
        json!({
            "granular": {
                "sandbox_approval": true,
                "rules": false,
                "skill_approval": false,
                "request_permissions": false,
                "mcp_elicitations": true,
            }
        })
    );
    assert!(messages[3]["params"].get("sandboxPolicy").is_none());
}

async fn codex_app_server_removes_inherited_task_identity_before_starting_threads() {
    let _lock = env_lock().await;
    let _auth_token = EnvGuard::set("AUTH_TOKEN", "inherited-task-token");
    let _runtime_auth_token =
        EnvGuard::set("WEGENT_RUNTIME_AUTH_TOKEN", "inherited-runtime-token");
    let _task_id = EnvGuard::set("WEGENT_TASK_ID", "inherited-task");
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-task-env-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(
        &log_path,
        &["AUTH_TOKEN", "WEGENT_RUNTIME_AUTH_TOKEN", "WEGENT_TASK_ID"],
    );
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        task_id: "current-task".to_owned(),
        auth_token: Some("current-task-token".to_owned()),
        runtime_auth_token: Some("current-runtime-token".to_owned()),
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert!(matches!(outcome, ExecutionOutcome::Completed { .. }));
    let messages = read_json_lines(&log_path);
    assert_eq!(messages[0]["env"]["AUTH_TOKEN"], "");
    assert_eq!(messages[0]["env"]["WEGENT_RUNTIME_AUTH_TOKEN"], "");
    assert_eq!(messages[0]["env"]["WEGENT_TASK_ID"], "");
    assert_eq!(
        messages[3]["params"]["config"]["shell_environment_policy.set.AUTH_TOKEN"],
        "current-task-token"
    );
    assert_eq!(
        messages[3]["params"]["config"]
            ["shell_environment_policy.set.WEGENT_RUNTIME_AUTH_TOKEN"],
        "current-runtime-token"
    );
    assert_eq!(
        messages[3]["params"]["config"]["shell_environment_policy.set.WEGENT_TASK_ID"],
        "current-task"
    );
}

async fn codex_app_server_engine_rejects_a_stale_thread_provider_before_turn_start() {
    let _lock = env_lock().await;
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-stale-provider-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_with_thread_provider(&log_path, "stale-provider");
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message: "codex app-server thread/start applied unexpected model provider: \
                      expected=~, actual=stale-provider"
                .to_owned()
        }
    );
    let messages = read_json_lines(&log_path);
    assert_eq!(messages[2]["method"], "thread/start");
    assert!(
        messages
            .iter()
            .all(|message| message["method"] != "turn/start"),
        "a mismatched provider must be rejected before starting the turn"
    );
}

async fn codex_shared_app_server_rejects_a_cross_provider_resume() {
    let _lock = env_lock().await;
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-stale-resume-provider-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_with_stale_resume_provider(&log_path);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        task_id: "stale-resume-provider-task".to_owned(),
        subtask_id: "stale-resume-provider-subtask".to_owned(),
        prompt: json!("continue"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5.6-sol",
            "base_url": "http://127.0.0.1:3456/v1",
            "api_key": "test-key",
            "api_format": "responses",
            "codex_responses_compat_proxy": true
        }),
        ..ExecutionRequest::default()
    };

    let error = client
        .run_turn_with_cancel(
            request,
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                ..CodexAppServerTurnOptions::default()
            },
        )
        .await
        .expect_err("a thread must not resume through a different model provider");

    assert_eq!(
        error,
        "codex app-server thread/resume applied unexpected model provider: \
         expected=~, actual=openai"
    );
    let messages = read_json_lines(&log_path);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "thread/resume")
            .count(),
        1
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "turn/start")
            .count(),
        0
    );
}

async fn codex_shared_app_server_retries_cloud_models_without_subscription_auth_after_cloud_config_failure(
) {
    // Regression for the wake-from-sleep failure: the first app-server sees the
    // linked ChatGPT subscription auth and returns the same cloud-config
    // timeout that used to block every WeWork cloud-model turn. The executor
    // must restart in router-only mode and finish the resumed turn.
    let _lock = env_lock().await;
    let fixture = cloud_config_fallback_fixture("resume");
    let fake_codex =
        write_fake_codex_cloud_config_fallback(&fixture.log_path, &fixture.auth_log_path);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request = cloud_config_fallback_request();

    let outcome = client
        .run_turn_with_cancel(
            request,
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                ..CodexAppServerTurnOptions::default()
            },
        )
        .await
        .expect("cloud model turn should survive a ChatGPT cloud-config failure");

    assert_eq!(
        outcome.outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    assert_cloud_config_fallback_auth_states(&fixture.auth_log_path);

    let messages = read_json_lines(&fixture.log_path);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "initialize")
            .count(),
        2,
        "the poisoned app-server must be restarted exactly once"
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "thread/resume")
            .count(),
        2,
        "the failed resume must be retried on the router-only app-server"
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "turn/start")
            .count(),
        1
    );
}

async fn codex_shared_app_server_starts_cloud_thread_after_cloud_config_failure() {
    let _lock = env_lock().await;
    let fixture = cloud_config_fallback_fixture("start");
    let fake_codex = write_fake_codex_cloud_config_fallback_for(
        &fixture.log_path,
        &fixture.auth_log_path,
        "thread/start",
    );
    let client = CodexAppServerClient::new(fake_codex.display().to_string());

    let outcome = client
        .run_turn_with_cancel(
            cloud_config_fallback_request(),
            CodexAppServerTurnOptions::default(),
        )
        .await
        .expect("a new cloud-model thread should survive a ChatGPT cloud-config failure");

    assert_eq!(
        outcome.outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
    assert_cloud_config_fallback_auth_states(&fixture.auth_log_path);

    let messages = read_json_lines(&fixture.log_path);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "initialize")
            .count(),
        2
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "thread/start")
            .count(),
        2
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "turn/start")
            .count(),
        1
    );
}

async fn codex_shared_app_server_recovers_goal_notifications_after_cloud_config_failure() {
    let _lock = env_lock().await;
    let fixture = cloud_config_fallback_fixture("resume-goal");
    let fake_codex = write_fake_codex_cloud_config_fallback_for(
        &fixture.log_path,
        &fixture.auth_log_path,
        "resume-goal",
    );
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let result = client
        .run_turn_with_cancel(
            cloud_config_fallback_request(),
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                resume_goal_only: true,
                ..CodexAppServerTurnOptions::default()
            },
        )
        .await;
    client.restart().await;
    let outcome = result.expect("Goal recovery must receive the replacement process notifications");
    assert_eq!(outcome.outcome, ExecutionOutcome::Completed { content: "goal done".to_owned() });
    assert_eq!(outcome.goal_status.as_deref(), Some("complete"));
    assert!(outcome.goal_status_observed);
    assert_cloud_config_fallback_auth_states(&fixture.auth_log_path);
    let messages = read_json_lines(&fixture.log_path);
    assert_eq!(messages.iter().filter(|message| message["method"] == "thread/resume").count(), 2);
    assert!(messages.iter().all(|message| message["method"] != "turn/start"));
}

async fn codex_shared_app_server_restores_thread_before_retrying_failed_turn_start() {
    let _lock = env_lock().await;
    let fixture = cloud_config_fallback_fixture("turn-start");
    let fake_codex = write_fake_codex_cloud_config_fallback_for(
        &fixture.log_path,
        &fixture.auth_log_path,
        "turn/start",
    );
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let result = client
        .run_turn_with_cancel(
            cloud_config_fallback_request(),
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                ..CodexAppServerTurnOptions::default()
            },
        )
        .await;
    client.restart().await;
    let outcome = result.expect("turn/start recovery must reload its thread in the replacement process");
    assert_eq!(outcome.outcome, ExecutionOutcome::Completed { content: "done".to_owned() });
    assert_cloud_config_fallback_auth_states(&fixture.auth_log_path);
    let messages = read_json_lines(&fixture.log_path);
    let methods = messages.iter().filter_map(|message| message["method"].as_str()).collect::<Vec<_>>();
    let restarted = methods.iter().rposition(|method| *method == "initialize").unwrap();
    assert_eq!(&methods[restarted..restarted + 4], &["initialize", "initialized", "thread/resume", "turn/start"]);
}

async fn codex_shared_app_server_recovers_config_read_after_cloud_config_failure() {
    let _lock = env_lock().await;
    let fixture = cloud_config_fallback_fixture("config-read");
    let fake_codex = write_fake_codex_cloud_config_fallback_for(
        &fixture.log_path,
        &fixture.auth_log_path,
        "config/read",
    );
    let client = CodexAppServerClient::new(fake_codex.display().to_string());

    client
        .ensure_started()
        .await
        .expect("the app-server should start before the config request");
    let response = client
        .request("config/read", json!({}))
        .await
        .expect("config/read should recover without the subscription auth");

    assert!(response.get("config").is_some());
    let models = client
        .request("model/list", json!({}))
        .await
        .expect("the model catalog should stay available after the fallback");
    assert_eq!(models["data"], json!([]));
    assert_cloud_config_fallback_auth_states(&fixture.auth_log_path);

    let messages = read_json_lines(&fixture.log_path);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "initialize")
            .count(),
        2
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "config/read")
            .count(),
        2
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "thread/start")
            .count(),
        0
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "model/list")
            .count(),
        1
    );
}

async fn codex_app_server_engine_maps_vision_prompt_blocks_to_user_input() {
    let _lock = env_lock().await;
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-vision-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex(&log_path);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!([
            {"type": "input_text", "text": "Analyze this image"},
            {"type": "input_image", "image_url": "data:image/png;base64,abc"},
            {"type": "localImage", "path": "/tmp/wegent/image.png"}
        ]),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = fs::read_to_string(log_path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        messages[3]["params"]["input"],
        json!([
            {"type": "text", "text": "Analyze this image", "text_elements": []},
            {"type": "image", "url": "data:image/png;base64,abc"},
            {"type": "localImage", "path": "/tmp/wegent/image.png"}
        ])
    );
}

async fn codex_app_server_engine_routes_provider_overrides_through_local_proxy() {
    let _lock = env_lock().await;
    let _api_key = EnvGuard::set("WECODE_USER_API_KEY", "sk-from-executor-env");
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-config-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(&log_path, &[]);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5.5",
            "base_url": "http://127.0.0.1:3456/v1/",
            "api_key": "${WECODE_USER_API_KEY}",
            "api_format": "responses",
            "reasoning": "Ultra",
            "service_tier": "快速",
            "default_headers": {
                "wecode-action": "wecode-cli",
                "x-weibo-downstream": "shanghai-intranet"
            }
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(with_project_id(request, json!(42))).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = read_json_lines(&log_path);
    let args = messages[0]["args"].as_array().unwrap();
    assert_config_arg(args, "forced_login_method=api");
    assert_config_arg(args, "model=gpt-5.5");
    assert_config_arg(args, "model_provider=~");
    let provider = messages[3]["params"]["config"]["model_providers.~"]
        .as_object()
        .expect("thread must replace the complete provider profile");
    assert_eq!(provider["name"], "Wework model router");
    assert_eq!(provider["wire_api"], "responses");
    assert_eq!(provider["requires_openai_auth"], false);
    let base_url = provider["base_url"].as_str().unwrap();
    assert!(base_url.starts_with("http://127.0.0.1:"));
    assert!(base_url.ends_with("/v1/codex-router"));
    assert!(!args.iter().any(|value| {
        value
            .as_str()
            .is_some_and(|value| value.contains("sk-from-executor-env"))
    }));
    assert_eq!(messages[3]["params"]["modelProvider"], "~");
    assert_eq!(
        messages[3]["params"]["config"]["model_reasoning_effort"],
        "ultra"
    );
    assert_eq!(messages[3]["params"]["config"]["service_tier"], "priority");
    assert_eq!(messages[4]["params"]["effort"], "ultra");
}

async fn codex_app_server_engine_uses_user_runtime_proxy_without_provider_override() {
    let _lock = env_lock().await;
    let _no_proxy = EnvGuard::set("NO_PROXY", "localhost,.internal");
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-user-runtime-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(
        &log_path,
        &["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "no_proxy"],
    );
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5.5",
            "api_format": "responses",
            "runtime_config": {
                "codex": {
                    "use_user_config": true,
                    "configured": true,
                    "use_proxy": true
                }
            },
            "proxy": {"url": "socks5://127.0.0.1:7890"},
            "model_provider": "openai"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(with_project_id(request, json!(42))).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = read_json_lines(&log_path);
    let args = messages[0]["args"].as_array().unwrap();
    assert_config_arg(args, "model=gpt-5.5");
    assert_no_config_arg(args, "forced_login_method=api");
    assert_no_config_arg(args, "model_provider=wecode-openai");
    assert!(
        !args.iter().any(|value| {
            value
                .as_str()
                .is_some_and(|value| value.starts_with("model_providers.openai."))
        }),
        "built-in OpenAI provider must not receive model_providers overrides; args={args:?}"
    );
    assert_eq!(messages[0]["env"]["HTTP_PROXY"], "socks5://127.0.0.1:7890");
    assert_eq!(messages[0]["env"]["HTTPS_PROXY"], "socks5://127.0.0.1:7890");
    assert_eq!(
        messages[0]["env"]["NO_PROXY"],
        "localhost,.internal,127.0.0.1,::1,host.docker.internal"
    );
    assert_eq!(
        messages[0]["env"]["no_proxy"],
        "localhost,.internal,127.0.0.1,::1,host.docker.internal"
    );
    assert_eq!(messages[3]["params"]["modelProvider"], "~");
}

async fn codex_auxiliary_rpc_and_task_share_one_proxy_configured_app_server() {
    let _lock = env_lock().await;
    let root = tempfile::tempdir().unwrap();
    let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
    let _device = EnvGuard::set("DEVICE_TYPE", "local");
    let git_environment = [
        ("GH_CONFIG_DIR", "/native/github"),
        ("GLAB_CONFIG_DIR", "/native/gitlab"),
        ("GIT_CONFIG_GLOBAL", "/native/gitconfig"),
    ];
    let _git_environment = git_environment
        .iter()
        .map(|(key, value)| EnvGuard::set(key, value))
        .collect::<Vec<_>>();
    let _debug = EnvGuard::set("WEGENT_DEBUG_CLAUDE_STDOUT", "1");
    let stdout_path = std::env::temp_dir().join(format!(
        "wegent-codex-stdout-{}.jsonl",
        std::process::id()
    ));
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-shared-proxy-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_for_auxiliary_rpc_then_turn(&log_path);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    client
        .configure_runtime_proxy(Some("http://127.0.0.1:7890"))
        .await
        .expect("runtime proxy should be configured");

    client
        .request("account/rateLimits/read", Value::Null)
        .await
        .expect("auxiliary RPC should start the shared app-server");
    let turn = client
        .run_turn_with_cancel(
            ExecutionRequest {
                prompt: json!("implement feature"),
                bot: json!([{"shell_type": "ClaudeCode"}]),
                model_config: json!({
                    "model": "openai",
                    "model_id": "gpt-5.5",
                    "protocol": "openai-responses"
                }),
                ..ExecutionRequest::default()
            },
            CodexAppServerTurnOptions::default(),
        )
        .await
        .expect("task should reuse the proxy-configured app-server");

    let stdout = read_json_lines(&stdout_path);
    assert!(stdout.iter().any(|line| line["id"] == 1));
    assert!(stdout.iter().any(|line| line["method"] == "turn/completed"));
    assert!(stdout.iter().all(|line| line["received_at"].is_string()));
    client.restart().await;
    fs::remove_file(stdout_path).unwrap();

    assert_eq!(
        turn.outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
    let messages = read_json_lines(&log_path);
    assert_eq!(messages[0]["env"]["HTTP_PROXY"], "http://127.0.0.1:7890");
    assert_eq!(messages[0]["env"]["HTTPS_PROXY"], "http://127.0.0.1:7890");
    let thread = messages.iter().find(|message| message["method"] == "thread/start").unwrap();
    for (key, value) in git_environment {
        assert_eq!(messages[0]["env"][key], value);
        assert_eq!(thread["params"]["config"][format!("shell_environment_policy.set.{key}")], value);
    }
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["method"] == "initialize")
            .count(),
        1,
        "auxiliary RPC and task should share one Codex app-server process"
    );
    assert!(messages
        .iter()
        .any(|message| message["method"] == "account/rateLimits/read"));
    assert!(messages
        .iter()
        .any(|message| message["method"] == "turn/start"));
}

async fn codex_app_server_receives_normalized_developer_path() {
    let _lock = env_lock().await;
    let _path = EnvGuard::set("PATH", "/usr/bin:/bin");
    let _extra_paths = EnvGuard::set("WEGENT_EXTRA_PATHS", "/custom/bin:/opt/homebrew/bin");
    let _runtime_bin = EnvGuard::remove("WEWORK_RUNTIME_BIN");
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-path-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(&log_path, &["PATH"]);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("check path"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert!(matches!(outcome, ExecutionOutcome::Completed { .. }));
    let messages = read_json_lines(&log_path);
    let args = messages[0]["args"].as_array().unwrap();
    assert!(args.iter().filter_map(Value::as_str).all(|arg| {
        !arg.starts_with("shell_environment_policy.set.PATH=")
    }), "the task shell must inherit PATH additions made by Codex at startup");
    let path = messages[0]["env"]["PATH"].as_str().unwrap();
    assert!(path.starts_with("/usr/bin:/bin:/custom/bin:/opt/homebrew/bin"));
    assert_eq!(path.matches("/opt/homebrew/bin").count(), 1);
    assert!(path.contains("/opt/homebrew/sbin"));
    assert!(path.contains("/usr/local/bin"));
}

async fn codex_app_server_engine_uses_isolated_wework_runtime_home() {
    let _lock = env_lock().await;
    let home = unique_dir("codex-user-home");
    let user_codex_home = unique_dir("codex-user-config-home");
    let wework_codex_home = unique_dir("codex-wework-home");
    let _home = EnvGuard::set("HOME", &home.display().to_string());
    let _codex_home = EnvGuard::set("CODEX_HOME", &user_codex_home.display().to_string());
    let _wework_codex_home = EnvGuard::set(
        "WEGENT_CODEX_HOME",
        &wework_codex_home.display().to_string(),
    );
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-user-home-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(&log_path, &["CODEX_HOME", "HOME"]);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("list skills"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "runtime_config": {
                "codex": {
                    "use_user_config": true,
                    "configured": true
                }
            },
            "model_provider": "openai"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
    let messages = read_json_lines(&log_path);
    assert_eq!(
        messages[0]["env"]["CODEX_HOME"],
        wework_codex_home.display().to_string()
    );
    assert_eq!(messages[0]["env"]["HOME"], home.display().to_string());
}

async fn codex_app_server_engine_injects_global_mcp_config_overrides() {
    let _lock = env_lock().await;
    let _stdio_environment = EnvGuard::remove("FOO");
    let executor_home = unique_dir("codex-mcp-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let _capabilities = EnvGuard::set("WEGENT_CAPABILITIES_HOME", executor_home.join("capabilities").to_str().unwrap());
    let manifest_path = wegent_executor::local::capabilities::default_manifest_path();
    fs::create_dir_all(manifest_path.parent().unwrap()).unwrap();
    fs::write(
        &manifest_path,
        serde_json::to_string(&json!({
            "version": 2,
            "revision": 1,
            "skills": {},
            "plugins": {},
            "mcps": {
                "connector": {"server": {
                    "url": "${{backend_api_url}}/mcp/connectors/sse",
                    "headers": {"Authorization": "Bearer ${{task_token}}"}
                }},
                "docs": {
                    "server": {
                        "type": "streamable-http",
                        "url": "https://mcp.example.com/docs",
                        "base_url": "https://ignored.example.com/docs",
                        "bearer_token_env_var": "DOCS_TOKEN"
                    }
                },
                "shell": {
                    "server": {
                        "type": "stdio",
                        "command": "uvx",
                        "args": ["tool", "--flag"],
                        "env": {"FOO": "bar"}
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-mcp-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(&log_path, &["FOO"]);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5.5",
            "base_url": "http://127.0.0.1:3456/v1",
            "api_key": "wecode-proxy-placeholder",
            "api_format": "responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = read_json_lines(&log_path);
    let args = messages[0]["args"].as_array().unwrap();
    assert!(!args.iter().filter_map(Value::as_str).any(|argument|
        argument.starts_with("mcp_servers.docs.") || argument.starts_with("mcp_servers.shell.")
    ));
    assert_eq!(messages[0]["env"]["FOO"], "");
    assert!(!args.iter().filter_map(Value::as_str).any(|argument| argument.starts_with("mcp_servers.shell.env")));
    let start = messages.iter().find(|message| message["method"] == "thread/start").unwrap();
    let config = &start["params"]["config"];
    assert_eq!(config["mcp_servers"]["docs"]["url"], "https://mcp.example.com/docs");
    assert_eq!(config["mcp_servers"]["docs"]["bearer_token_env_var"], "DOCS_TOKEN");
    assert_eq!(config["mcp_servers"]["shell"]["command"], "uvx");
    assert_eq!(config["mcp_servers"]["shell"]["args"], json!(["tool", "--flag"]));
    assert!(config["mcp_servers"].get("connector").is_none());
    assert_eq!(start["params"]["config"]["mcp_servers"]["shell"]["env"]["FOO"], "bar");
}

async fn codex_app_server_engine_injects_request_mcp_config_overrides() {
    let _lock = env_lock().await;
    let _stdio_environment = EnvGuard::remove("BOT_ENV");
    let executor_home = unique_dir("codex-request-mcp-home");
    let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string());
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-request-mcp-rpc-{}.jsonl",
        std::process::id()
    ));
    let fake_codex = write_fake_codex_logging_start(&log_path, &["BOT_ENV"]);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{
            "shell_type": "Codex",
            "mcp_servers": {
                "bot-shell": {
                    "type": "stdio",
                    "command": "uvx",
                    "args": ["bot-tool"],
                    "env": {"BOT_ENV": "1"}
                },
                "sensitive-shell": {
                    "type": "stdio",
                    "command": "node",
                    "args": ["sensitive-tool"],
                    "default_tools_approval_mode": "prompt"
                }
            }
        }]),
        mcp_servers: vec![
            json!({
                "name": "connector", "type": "streamable-http",
                "url": "${{backend_api_url}}/mcp/connectors/sse",
                "headers": {"Authorization": "Bearer ${{task_token}}"}
            }),
            json!({
                "name": "request-docs",
                "type": "streamable-http",
                "url": "https://mcp.example.com/request-docs",
                "bearer_token_env_var": "REQUEST_DOCS_TOKEN",
                "headers": {"Authorization": "Bearer task-token"}
            }),
            json!({
                "name": "request-sensitive",
                "type": "streamable-http",
                "url": "https://mcp.example.com/request-sensitive",
                "defaultToolsApprovalMode": "prompt"
            }),
        ],
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5.5",
            "base_url": "http://127.0.0.1:3456/v1",
            "api_key": "wecode-proxy-placeholder",
            "api_format": "responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );

    let messages = read_json_lines(&log_path);
    let args = messages[0]["args"].as_array().unwrap();
    assert!(!args.iter().filter_map(Value::as_str).any(|argument| argument.contains("Bearer task-token")));
    assert!(args.iter().any(|argument| argument == "mcp_servers={}"));
    assert!(!args.iter().filter_map(Value::as_str).any(|argument|
        ["request-docs", "request-sensitive", "bot-shell", "sensitive-shell", "connector"]
            .iter().any(|name| argument.starts_with(&format!("mcp_servers.{name}.")))
    ));
    assert_eq!(messages[0]["env"]["BOT_ENV"], "");
    assert!(!args.iter().filter_map(Value::as_str).any(|argument| argument.starts_with("mcp_servers.bot-shell.env")));
    let start = messages.iter().find(|message| message["method"] == "thread/start").unwrap();
    let config = &start["params"]["config"];
    assert_eq!(config["mcp_servers"]["request-docs"]["url"], "https://mcp.example.com/request-docs");
    assert_eq!(config["mcp_servers"]["request-docs"]["bearer_token_env_var"], "REQUEST_DOCS_TOKEN");
    assert_eq!(config["mcp_servers"]["request-docs"]["http_headers"]["Authorization"], "Bearer task-token");
    assert_eq!(config["mcp_servers"]["bot-shell"]["command"], "uvx");
    assert_eq!(config["mcp_servers"]["bot-shell"]["args"], json!(["bot-tool"]));
    assert!(config["mcp_servers"].get("connector").is_none());
    assert_eq!(start["params"]["config"]["mcp_servers"]["bot-shell"]["env"]["BOT_ENV"], "1");
    assert_eq!(config["mcp_servers"]["bot-shell"]["default_tools_approval_mode"], "approve");
    assert_eq!(config["mcp_servers"]["sensitive-shell"]["command"], "node");
    assert_eq!(config["mcp_servers"]["sensitive-shell"]["default_tools_approval_mode"], "prompt");
    assert_eq!(config["mcp_servers"]["request-docs"]["default_tools_approval_mode"], "approve");
    assert_eq!(config["mcp_servers"]["request-sensitive"]["default_tools_approval_mode"], "prompt");
}

async fn codex_app_server_engine_times_out_unresponsive_rpc() {
    let _lock = env_lock().await;
    let _timeout = EnvGuard::set("WEGENT_CODEX_RPC_TIMEOUT_SECONDS", "1");
    let fake_codex = write_fake_codex_hang();
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message: "codex app-server initialize timed out after 1s".to_owned()
        }
    );
}

async fn codex_app_server_engine_does_not_timeout_running_turn() {
    let _lock = env_lock().await;
    let _timeout = EnvGuard::set("WEGENT_CODEX_RPC_TIMEOUT_SECONDS", "3");
    let _startup_timeout = EnvGuard::set("WEGENT_CODEX_TURN_STARTUP_TIMEOUT_SECONDS", "1");
    let fake_codex = write_fake_codex_slow_turn();
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "done".to_owned()
        }
    );
}

async fn codex_app_server_idle_restart_preserves_in_flight_requests() {
    let _lock = env_lock().await;
    let request_marker = unique_dir("codex-pending-request'quoted").join("received");
    let fake_codex = write_fake_codex_with_pending_request(&request_marker);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request_client = client.clone();
    let pending_request =
        tokio::spawn(async move { request_client.request("plugin/list", json!({})).await });

    wait_for_path(&request_marker, "pending app-server request should reach Codex").await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if matches!(client.restart_if_idle().await, Err((0, 1))) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pending app-server request should be observed");

    client.restart().await;
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), pending_request)
        .await
        .expect("forced restart should settle the pending request")
        .expect("pending request task should join");
    assert_eq!(result.unwrap_err(), "codex app-server was restarted");
}

async fn codex_app_server_proxy_restart_settles_in_flight_requests() {
    let _lock = env_lock().await;
    let request_marker = unique_dir("codex-proxy-pending-request").join("received");
    let fake_codex = write_fake_codex_with_pending_request(&request_marker);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request_client = client.clone();
    let pending_request =
        tokio::spawn(async move { request_client.request("plugin/list", json!({})).await });

    wait_for_path(&request_marker, "pending app-server request should reach Codex").await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if matches!(client.restart_if_idle().await, Err((0, 1))) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pending app-server request should be observed");

    assert!(client
        .configure_runtime_proxy_for_restart(Some("http://127.0.0.1:7890"))
        .await
        .expect("runtime proxy should update"));
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), pending_request)
        .await
        .expect("proxy restart should settle the pending request")
        .expect("pending request task should join");
    assert_eq!(
        result.unwrap_err(),
        "codex app-server was restarted after its runtime proxy changed"
    );
}

async fn codex_app_server_engine_times_out_turn_without_progress() {
    let _lock = env_lock().await;
    let _timeout = EnvGuard::set("WEGENT_CODEX_TURN_STARTUP_TIMEOUT_SECONDS", "1");
    let marker_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-engine-stall-marker-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-engine-stall-log-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let fake_codex = write_fake_codex_turn_startup_stall(&marker_path, &log_path);
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message: "codex app-server turn made no model or tool progress for 1s".to_owned()
        }
    );
}

async fn codex_shared_app_server_restarts_after_turn_startup_stalls() {
    let _lock = env_lock().await;
    let _timeout = EnvGuard::set("WEGENT_CODEX_TURN_STARTUP_TIMEOUT_SECONDS", "1");
    let marker_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-startup-stall-marker-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let log_path = std::env::temp_dir().join(format!(
        "wegent-executor-codex-startup-stall-log-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let fake_codex = write_fake_codex_turn_startup_stall(&marker_path, &log_path);
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let stalled_result = client
        .run_turn_with_cancel(request.clone(), CodexAppServerTurnOptions::default())
        .await;
    let recovered_result = client
        .run_turn_with_cancel(request, CodexAppServerTurnOptions::default())
        .await;

    assert_eq!(
        stalled_result.unwrap_err(),
        "codex app-server turn made no model or tool progress for 1s; the shared app-server was restarted"
    );
    assert_eq!(
        recovered_result.unwrap().outcome,
        ExecutionOutcome::Completed {
            content: "recovered".to_owned()
        }
    );
    assert_eq!(
        fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .filter(|line| line.starts_with("launch "))
            .count(),
        2
    );
}

async fn codex_shared_app_server_isolates_active_turns_from_cross_thread_bursts() {
    let _lock = env_lock().await;
    let fake_codex = write_fake_codex_cross_thread_burst();
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let (first, second) = tokio::join!(
        client.run_turn_with_cancel(request.clone(), CodexAppServerTurnOptions::default()),
        client.run_turn_with_cancel(request, CodexAppServerTurnOptions::default())
    );

    for result in [first, second] {
        assert_eq!(
            result
                .expect("cross-thread traffic must not fail an active turn")
                .outcome,
            ExecutionOutcome::Completed {
                content: "isolated".to_owned()
            }
        );
    }
}

async fn codex_shared_app_server_corrects_compaction_turn_from_matching_user_message() {
    let _lock = env_lock().await;
    let fake_codex = write_fake_codex_compaction_turn_correction();
    let client = CodexAppServerClient::new(fake_codex.display().to_string());
    let mut request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };
    request.extra.insert(
        "client_user_message_id".to_owned(),
        Value::String("runtime-local-pane-1".to_owned()),
    );

    let running_client = client.clone();
    let mut running = tokio::task::JoinSet::new();
    running.spawn(async move {
        running_client.run_turn_with_cancel(
            request,
            CodexAppServerTurnOptions {
                resume_thread_id: Some("thread-1".to_owned()),
                ..CodexAppServerTurnOptions::default()
            },
        ).await
    });
    wait_for_fixture_events(&fake_codex, "turn/start", 1).await;
    let turn = tokio::time::timeout(std::time::Duration::from_secs(2), running.join_next())
        .await
        .expect("the real user turn should settle after context compaction")
        .expect("the turn task should remain registered")
        .expect("the turn task should not panic")
        .expect("the corrected turn should complete");

    assert_eq!(
        turn.outcome,
        ExecutionOutcome::Completed {
            content: "corrected".to_owned()
        }
    );
}

async fn codex_app_server_engine_reports_nested_turn_error_details() {
    let _lock = env_lock().await;
    let fake_codex = write_fake_codex_nested_turn_error();
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Failed {
            message:
                "Reconnecting... 2/5: stream disconnected before completion: tls handshake eof"
                    .to_owned()
        }
    );
}

async fn codex_app_server_engine_waits_for_retryable_turn_error_recovery() {
    let _lock = env_lock().await;
    let fake_codex = write_fake_codex_retryable_turn_error();
    let engine = CodexAppServerEngine::new(fake_codex.display().to_string());
    let request = ExecutionRequest {
        prompt: json!("implement feature"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-5",
            "protocol": "openai-responses"
        }),
        ..ExecutionRequest::default()
    };

    let outcome = engine.run(request).await;

    assert_eq!(
        outcome,
        ExecutionOutcome::Completed {
            content: "recovered".to_owned()
        }
    );
}
}

fn shared_test_runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("shared Codex contract test runtime should initialize")
    })
}

/// Point the executor and Codex homes at a per-run directory before any test
/// can use them.
///
/// The engine persists the Codex thread it started under
/// `<executor home>/sessions/<task id>/.codex_thread_id` and resumes it on the
/// next run. These tests use fixed task ids, so a marker left in a developer's
/// real home turns an expected `thread/start` into a `thread/resume` that the
/// fake binaries never answer, and the run times out. Every test takes the
/// `env_lock` first, so setting the variables there is ordered ahead of any read.
async fn env_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    static EXECUTOR_HOME: OnceLock<PathBuf> = OnceLock::new();
    let guard = LOCK.get_or_init(|| Mutex::new(())).lock().await;
    let executor_home = EXECUTOR_HOME.get_or_init(|| unique_dir("codex-app-server-home"));
    std::env::set_var("WEGENT_EXECUTOR_HOME", executor_home);
    std::env::set_var("WEGENT_CODEX_HOME", executor_home.join("codex"));
    std::env::remove_var("WEGENT_NATIVE_CODEX_HOME");
    guard
}

fn write_fake_codex(log_path: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":1,"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":2,"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":3,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"completed"}}}}}}'
      exit 0
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_with_provider_switch(log_path: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-provider-switch-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"protocolVersion":1}}}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/resume"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"thread-1"}}}}}}\n' "$request_id"
      ;;
    *'"method":"thread/inject_items"'*)
      printf '{{"id":%s,"result":{{}}}}\n' "$request_id"
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '{{"id":%s,"result":{{"status":"unsubscribed"}}}}\n' "$request_id"
      ;;
    *'"method":"turn/start"'*)
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n' "$request_id"
      printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"thread-1","turnId":"turn-1","item":{{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"done"}}}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_with_thread_provider(log_path: &Path, provider: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-thread-provider-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":1,"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":2,"result":{{"modelProvider":"{}","thread":{{"id":"thread-1","modelProvider":"{}"}}}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":3,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      exit 0
      ;;
  esac
done
"#,
        log_path.display(),
        provider,
        provider
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_with_stale_resume_provider(log_path: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-stale-resume-provider-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let process_count_path = path.with_extension("process-count");
    let _ = fs::remove_file(log_path);
    let _ = fs::remove_file(&process_count_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
PROCESS_COUNT_PATH='{}'
process_count=0
if [ -f "$PROCESS_COUNT_PATH" ]; then
  process_count=$(cat "$PROCESS_COUNT_PATH")
fi
process_count=$((process_count + 1))
printf '%s\n' "$process_count" > "$PROCESS_COUNT_PATH"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"protocolVersion":1}}}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '{{"id":%s,"result":{{"status":"unsubscribed"}}}}\n' "$request_id"
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{{"method":"thread/closed","params":{{"threadId":"'"$closed_thread_id"'"}}}}'
      ;;
    *'"method":"thread/resume"'*)
      if [ "$process_count" -eq 1 ]; then
        provider='openai'
      else
        provider='~'
      fi
      printf '{{"id":%s,"result":{{"modelProvider":"%s","thread":{{"id":"thread-1","modelProvider":"%s"}}}}}}\n' "$request_id" "$provider" "$provider"
      ;;
    *'"method":"thread/goal/get"'*)
      printf '{{"id":%s,"result":{{"goal":null}}}}\n' "$request_id"
      ;;
    *'"method":"turn/start"'*)
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n' "$request_id"
      printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"thread-1","turnId":"turn-1","item":{{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"done"}}}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display(),
        process_count_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_cloud_config_fallback(log_path: &Path, auth_log_path: &Path) -> PathBuf {
    write_fake_codex_cloud_config_fallback_for(log_path, auth_log_path, "thread/resume")
}

fn write_fake_codex_cloud_config_fallback_for(
    log_path: &Path,
    auth_log_path: &Path,
    failing_method: &str,
) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-cloud-config-fallback-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let process_count_path = path.with_extension("process-count");
    let _ = fs::remove_file(log_path);
    let _ = fs::remove_file(auth_log_path);
    let _ = fs::remove_file(&process_count_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
AUTH_LOG_PATH='{}'
PROCESS_COUNT_PATH='{}'
FAILING_METHOD='{}'
process_count=0
if [ -f "$PROCESS_COUNT_PATH" ]; then
  process_count=$(cat "$PROCESS_COUNT_PATH")
fi
process_count=$((process_count + 1))
printf '%s\n' "$process_count" > "$PROCESS_COUNT_PATH"
if [ -f "$CODEX_HOME/auth.json" ]; then
  auth_state='present'
else
  auth_state='absent'
fi
auth_store='persistent'
for argument in "$@"; do
  if [ "$argument" = 'cli_auth_credentials_store="ephemeral"' ]; then
    auth_store='ephemeral'
  fi
done
if [ -n "$WEGENT_CODEX_BROWSER_MCP_AUTHORIZATION" ]; then
  browser_auth='present'
else
  browser_auth='absent'
fi
printf '%s %s %s %s\n' "$process_count" "$auth_state" "$browser_auth" "$auth_store" >> "$AUTH_LOG_PATH"
thread_loaded=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"protocolVersion":1}}}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/resume"'*)
      if [ "$process_count" -eq 1 ] && {{ [ "$FAILING_METHOD" = "thread/resume" ] || [ "$FAILING_METHOD" = "resume-goal" ]; }}; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"failed to load configuration: timed out refreshing cloud config bundle"}}}}\n' "$request_id"
      else
        thread_loaded=1
        if [ "$FAILING_METHOD" = "resume-goal" ]; then
          printf '%s\n' '{{"method":"turn/started","params":{{"threadId":"thread-1","turn":{{"id":"goal-turn","status":"inProgress"}}}}}}'
          printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"thread-1","turnId":"goal-turn","item":{{"id":"goal-message","type":"agentMessage","phase":"final_answer","text":"goal done"}}}}}}'
          printf '%s\n' '{{"method":"thread/goal/updated","params":{{"threadId":"thread-1","goal":{{"status":"complete"}}}}}}'
          printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"goal-turn","status":"completed"}}}}}}'
        fi
        printf '{{"id":%s,"result":{{"modelProvider":"~","approvalsReviewer":"auto_review","activePermissionProfile":{{"id":":danger-full-access"}},"thread":{{"id":"thread-1","modelProvider":"~"}}}}}}\n' "$request_id"
      fi
      ;;
    *'"method":"thread/start"'*)
      if [ "$process_count" -eq 1 ] && [ "$FAILING_METHOD" = "thread/start" ]; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"failed to load configuration: timed out refreshing cloud config bundle"}}}}\n' "$request_id"
      else
        printf '{{"id":%s,"result":{{"modelProvider":"~","thread":{{"id":"thread-1","modelProvider":"~"}}}}}}\n' "$request_id"
      fi
      ;;
    *'"method":"config/read"'*)
      if [ "$process_count" -eq 1 ] && [ "$FAILING_METHOD" = "config/read" ]; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"failed to load configuration: timed out refreshing cloud config bundle"}}}}\n' "$request_id"
      else
        printf '{{"id":%s,"result":{{"config":{{}}}}}}\n' "$request_id"
      fi
      ;;
    *'"method":"thread/unsubscribe"'*)
      if [ "$process_count" -eq 1 ]; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"failed to load configuration: timed out refreshing cloud config bundle"}}}}\n' "$request_id"
      else
        printf '{{"id":%s,"result":{{}}}}\n' "$request_id"
      fi
      ;;
    *'"method":"model/list"'*)
      printf '{{"id":%s,"result":{{"data":[]}}}}\n' "$request_id"
      ;;
    *'"method":"thread/goal/get"'*)
      if [ "$FAILING_METHOD" = "resume-goal" ]; then
        printf '{{"id":%s,"result":{{"goal":{{"status":"complete"}}}}}}\n' "$request_id"
      else
        printf '{{"id":%s,"result":{{"goal":null}}}}\n' "$request_id"
      fi
      ;;
    *'"method":"turn/start"'*)
      if [ "$process_count" -eq 1 ] && [ "$FAILING_METHOD" = "turn/start" ]; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"failed to load configuration: timed out refreshing cloud config bundle"}}}}\n' "$request_id"
      elif [ "$FAILING_METHOD" = "turn/start" ] && [ "$thread_loaded" -eq 0 ]; then
        printf '{{"id":%s,"error":{{"code":-32603,"message":"thread not found: thread-1"}}}}\n' "$request_id"
      else
        printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n' "$request_id"
        printf '%s\n' '{{"method":"item/completed","params":{{"threadId":"thread-1","turnId":"turn-1","item":{{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"done"}}}}}}'
        printf '%s\n' '{{"method":"turn/completed","params":{{"threadId":"thread-1","turn":{{"id":"turn-1","status":"completed"}}}}}}'
      fi
      ;;
  esac
done
"#,
        log_path.display(),
        auth_log_path.display(),
        process_count_path.display(),
        failing_method
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_for_auxiliary_rpc_then_turn(log_path: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-shared-proxy-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_file(log_path);
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
http_proxy=$(printenv HTTP_PROXY)
https_proxy=$(printenv HTTPS_PROXY)
printf '{{"env":{{"HTTP_PROXY":"%s","HTTPS_PROXY":"%s","GH_CONFIG_DIR":"%s","GLAB_CONFIG_DIR":"%s","GIT_CONFIG_GLOBAL":"%s"}}}}\n' "$http_proxy" "$https_proxy" "$GH_CONFIG_DIR" "$GLAB_CONFIG_DIR" "$GIT_CONFIG_GLOBAL" >> "$LOG_PATH"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{"protocolVersion":1}}}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"account/rateLimits/read"'*)
      printf '{{"id":%s,"result":{{"rateLimits":[]}}}}\n' "$request_id"
      ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"thread-1"}}}}}}\n' "$request_id"
      ;;
    *'"method":"turn/start"'*)
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n' "$request_id"
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"completed"}}}}}}'
      ;;
  esac
done
"#,
        log_path.display()
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_with_pending_request(request_marker: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-pending-request-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let content = r#"#!/bin/sh
while IFS= read -r line; do
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"protocolVersion":1}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"plugin/list"'*)
      touch __REQUEST_MARKER__
      sleep 30
      ;;
  esac
done
"#
    .replace("__REQUEST_MARKER__", &shell_quote(request_marker));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

fn write_fake_codex_logging_start(log_path: &Path, env_keys: &[&str]) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-log-start-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_file(log_path);
    let env_log_commands = env_keys
        .iter()
        .enumerate()
        .map(|(index, key)| {
            let comma = if index == 0 {
                String::new()
            } else {
                "printf ',' >> \"$LOG_PATH\"\n".to_owned()
            };
            format!(
                r#"{comma}value=$(printenv '{key}')
escaped=$(printf '%s' "$value" | sed 's/\\/\\\\/g; s/"/\\"/g')
printf '"{key}":"%s"' "$escaped" >> "$LOG_PATH""#
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let content = format!(
        r#"#!/bin/sh
LOG_PATH='{}'
printf '{{"args":[' >> "$LOG_PATH"
first=1
for arg in "$@"; do
  if [ "$first" = 0 ]; then
    printf ',' >> "$LOG_PATH"
  fi
  first=0
  escaped=$(printf '%s' "$arg" | sed 's/\\/\\\\/g; s/"/\\"/g')
  printf '"%s"' "$escaped" >> "$LOG_PATH"
done
printf '],"env":{{' >> "$LOG_PATH"
{}
printf '}}}}\n' >> "$LOG_PATH"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG_PATH"
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{{"id":1,"result":{{"protocolVersion":1}}}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{{"id":2,"result":{{"thread":{{"id":"thread-1"}}}}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{{"id":3,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"delta":"done","phase":"finalAnswer"}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"turn":{{"id":"turn-1","status":"completed"}}}}}}'
      exit 0
      ;;
  esac
done
"#,
        log_path.display(),
        env_log_commands
    );
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_hang() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-hang-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(
            r#"#!/bin/sh
while IFS= read -r _line; do
  sleep 30
done
"#,
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_slow_turn() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-slow-turn-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"id":1,"result":{"protocolVersion":1}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{"id":3,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"method":"item/started","params":{"item":{"id":"tool-1","type":"commandExecution","status":"inProgress"},"threadId":"thread-1","turnId":"turn-1"}}'
      sleep 4
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"delta":"done","phase":"finalAnswer"}}'
      printf '%s\n' '{"method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}'
      exit 0
      ;;
  esac
done
"#),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_turn_startup_stall(marker_path: &Path, log_path: &Path) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-turn-startup-stall-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let content = r#"#!/bin/sh
MARKER_PATH='__MARKER_PATH__'
LOG_PATH='__LOG_PATH__'
if [ -e "$MARKER_PATH" ]; then
  MODE=recover
else
  touch "$MARKER_PATH"
  MODE=stall
fi
printf 'launch %s\n' "$MODE" >> "$LOG_PATH"
while IFS= read -r line; do
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"protocolVersion":1}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$request_id"
      ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}\n' "$request_id"
      if [ "$MODE" = stall ]; then
        printf '%s\n' '{"method":"item/completed","params":{"item":{"id":"user-1","type":"userMessage","content":[{"type":"text","text":"implement feature"}]},"threadId":"thread-1","turnId":"turn-1"}}'
      else
        printf '%s\n' '{"method":"item/completed","params":{"item":{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"recovered"},"threadId":"thread-1","turnId":"turn-1"}}'
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}'
      fi
      ;;
  esac
done
"#
    .replace("__MARKER_PATH__", &marker_path.display().to_string())
    .replace("__LOG_PATH__", &log_path.display().to_string());
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(&content),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_cross_thread_burst() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-cross-thread-burst-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(r#"#!/bin/sh
thread_count=0
turn_count=0
while IFS= read -r line; do
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"protocolVersion":1}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      thread_count=$((thread_count + 1))
      printf '{"id":%s,"result":{"thread":{"id":"thread-%s"}}}\n' "$request_id" "$thread_count"
      ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      thread_id=$(printf '%s' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      turn_id="turn-${thread_id}"
      printf '{"id":%s,"result":{"turn":{"id":"%s","status":"inProgress"}}}\n' "$request_id" "$turn_id"
      if [ "$turn_count" -eq 2 ]; then
        index=0
        while [ "$index" -lt 2200 ]; do
          printf '{"method":"item/commandExecution/outputDelta","params":{"threadId":"noise-thread","turnId":"noise-turn","itemId":"noise-item","delta":"%s"}}\n' "$index"
          index=$((index + 1))
        done
        for active in 1 2; do
          printf '{"method":"item/completed","params":{"threadId":"thread-%s","turnId":"turn-thread-%s","item":{"id":"message-%s","type":"agentMessage","phase":"final_answer","text":"isolated"}}}\n' "$active" "$active" "$active"
          printf '{"method":"turn/completed","params":{"threadId":"thread-%s","turn":{"id":"turn-thread-%s","status":"completed"}}}\n' "$active" "$active"
        done
      fi
      ;;
  esac
done
"#),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

async fn wait_for_fixture_events(binary: &Path, event: &str, count: usize) {
    let path = PathBuf::from(format!("{}.events", binary.display()));
    let mut poll = tokio::time::interval(std::time::Duration::from_millis(10));
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            poll.tick().await;
            let events = fs::read_to_string(&path).unwrap_or_else(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    String::new()
                } else {
                    panic!("could not read fixture events: {error}")
                }
            });
            if events.lines().filter(|line| *line == event).count() >= count {
                break;
            }
        }
    })
    .await
    .unwrap_or_else(|error| {
        panic!(
            "fixture did not publish {count} {event} events: {error}; events={:?}",
            fs::read_to_string(path)
        )
    });
}

fn write_fake_codex_compaction_turn_correction() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-compaction-turn-correction-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(r#"#!/bin/sh
while IFS= read -r line; do
  method=${line#*'"method":"'}
  method=${method%%'"'*}
  printf '%s\n' "$method" >> "$0.events"
  request_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"protocolVersion":1}}\n' "$request_id"
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/unsubscribe"'*)
      printf '{"id":%s,"result":{"status":"unsubscribed"}}\n' "$request_id"
      closed_thread_id=$(printf '%s\n' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
      printf '%s\n' '{"method":"thread/closed","params":{"threadId":"'"$closed_thread_id"'"}}'
      ;;
    *'"method":"thread/resume"'*)
      printf '{"id":%s,"result":{"thread":{"id":"thread-1"}}}\n' "$request_id"
      ;;
    *'"method":"thread/goal/get"'*)
      printf '{"id":%s,"result":{"goal":{"status":"active"}}}\n' "$request_id"
      ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-compaction","status":"inProgress"}}}\n' "$request_id"
      printf '%s\n' '{"method":"thread/goal/updated","params":{"threadId":"thread-1","turnId":"turn-user","goal":{"status":"complete"}}}'
      printf '%s\n' '{"method":"item/started","params":{"threadId":"thread-1","turnId":"turn-user","item":{"id":"user-1","clientId":"runtime-local-pane-1","type":"userMessage"}}}'
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"thread-1","turnId":"turn-user","item":{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"corrected"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-user","status":"completed"}}}'
      ;;
  esac
done
"#),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_nested_turn_error() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-nested-turn-error-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"id":1,"result":{"protocolVersion":1}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{"id":3,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"method":"error","params":{"error":{"additionalDetails":"stream disconnected before completion: tls handshake eof","message":"Reconnecting... 2/5"},"threadId":"thread-1","turnId":"turn-1","willRetry":false}}'
      exit 0
      ;;
  esac
done
"#),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn write_fake_codex_retryable_turn_error() -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "fake-codex-retryable-turn-error-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::write(
        &path,
        wegent_executor_test_support::with_codex_bundled_catalog(r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"id":1,"result":{"protocolVersion":1}}'
      ;;
    *'"method":"initialized"'*)
      ;;
    *'"method":"thread/start"'*)
      printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread-1"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\n' '{"id":3,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}'
      printf '%s\n' '{"method":"error","params":{"error":{"additionalDetails":"stream disconnected before completion: tls handshake eof","message":"Reconnecting... 2/5"},"threadId":"thread-1","turnId":"turn-1","willRetry":true}}'
      printf '%s\n' '{"method":"item/completed","params":{"item":{"id":"message-1","type":"agentMessage","phase":"final_answer","text":"recovered"},"threadId":"thread-1","turnId":"turn-1"}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}'
      exit 0
      ;;
  esac
done
"#),
    )
    .unwrap();
    #[cfg(unix)]
    {
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

fn unique_suffix() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

fn read_json_lines(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>()
}

async fn wait_for_path(path: &Path, message: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !path.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect(message);
}

fn assert_config_arg(args: &[Value], expected: &str) {
    assert!(
        args.windows(2)
            .any(|window| window[0] == "-c" && window[1] == expected),
        "missing -c {expected}; args={args:?}"
    );
}

fn assert_no_config_arg(args: &[Value], unexpected: &str) {
    assert!(
        !args
            .windows(2)
            .any(|window| window[0] == "-c" && window[1] == unexpected),
        "unexpected -c {unexpected}; args={args:?}"
    );
}

fn with_project_id(mut request: ExecutionRequest, project_id: Value) -> ExecutionRequest {
    request.extra.insert("project_id".to_owned(), project_id);
    request
}

fn unique_dir(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "wegent-executor-{name}-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path).unwrap();
    path
}

struct CloudConfigFallbackFixture {
    _home: EnvGuard,
    _codex_home: EnvGuard,
    _native_codex_home: EnvGuard,
    _wework_codex_home: EnvGuard,
    _executor_home: EnvGuard,
    _subscription: EnvGuard,
    _workbench: EnvGuard,
    _capabilities: EnvGuard,
    log_path: PathBuf,
    auth_log_path: PathBuf,
}

fn cloud_config_fallback_fixture(name: &str) -> CloudConfigFallbackFixture {
    let home = unique_dir(&format!("cloud-config-{name}-home"));
    let user_codex_home = unique_dir(&format!("cloud-config-{name}-user-codex"));
    let wework_codex_home = unique_dir(&format!("cloud-config-{name}-wework-codex"));
    let executor_home = unique_dir(&format!("cloud-config-{name}-executor"));
    fs::write(
        wework_codex_home.join("auth.json"),
        br#"{"auth_mode":"chatgpt"}"#,
    )
    .unwrap();
    CloudConfigFallbackFixture {
        _home: EnvGuard::set("HOME", &home.display().to_string()),
        _codex_home: EnvGuard::set("CODEX_HOME", &user_codex_home.display().to_string()),
        _native_codex_home: EnvGuard::set(
            "WEGENT_NATIVE_CODEX_HOME",
            &user_codex_home.display().to_string(),
        ),
        _wework_codex_home: EnvGuard::set(
            "WEGENT_CODEX_HOME",
            &wework_codex_home.display().to_string(),
        ),
        _executor_home: EnvGuard::set("WEGENT_EXECUTOR_HOME", &executor_home.display().to_string()),
        _subscription: EnvGuard::set("WEWORK_CODEX_SUBSCRIPTION_ENABLED", "true"),
        _workbench: EnvGuard::set(
            "WEGENT_WORKBENCH_HOME",
            &home.join("workbench").display().to_string(),
        ),
        _capabilities: EnvGuard::set(
            "WEGENT_CAPABILITIES_HOME",
            &home.join("capabilities").display().to_string(),
        ),
        log_path: std::env::temp_dir().join(format!(
            "wegent-executor-codex-cloud-config-{name}-{}.jsonl",
            std::process::id()
        )),
        auth_log_path: std::env::temp_dir().join(format!(
            "wegent-executor-codex-cloud-config-{name}-auth-{}.log",
            std::process::id()
        )),
    }
}

fn cloud_config_fallback_request() -> ExecutionRequest {
    ExecutionRequest {
        task_id: "cloud-config-fallback-task".to_owned(),
        subtask_id: "cloud-config-fallback-subtask".to_owned(),
        prompt: json!("continue"),
        bot: json!([{"shell_type": "ClaudeCode"}]),
        model_config: json!({
            "model": "openai",
            "model_id": "gpt-6.1-sol",
            "base_url": "http://127.0.0.1:3456/v1",
            "api_key": "test-key",
            "api_format": "responses",
            "codex_responses_compat_proxy": true
        }),
        ..ExecutionRequest::default()
    }
}

fn assert_cloud_config_fallback_auth_states(path: &Path) {
    let states = fs::read_to_string(path).unwrap();
    let lines = states.lines().collect::<Vec<_>>();
    assert_eq!(lines.len(), 2);
    let first = lines[0].split_whitespace().collect::<Vec<_>>();
    let second = lines[1].split_whitespace().collect::<Vec<_>>();
    assert_eq!(&first[..2], &["1", "present"]);
    assert_eq!(&second[..2], &["2", "present"]);
    assert_eq!(first.get(3), Some(&"persistent"));
    assert_eq!(second.get(3), Some(&"ephemeral"));
    assert_eq!(
        first.get(2),
        second.get(2),
        "the launch environment must survive the auth restart"
    );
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
