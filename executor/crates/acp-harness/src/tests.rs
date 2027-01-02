// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

const SCRIPT: &str = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
[ -z "${WEGENT_ACP_TEST_PARENT_ONLY+x}" ] || exit 12
[ "$WEGENT_ACP_TEST_EXPLICIT" = "enabled" ] || exit 13
if [ "$1" = "fork" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"fork":{}}}}}'
    expect '"method":"session/fork"'
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"%s"}}\n' "$FORK_SESSION"
    exit 0
elif [ "$1" = "resume" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"resume":{}},"mcpCapabilities":{"http":true}}}}'
    expect '"method":"session/resume"'
elif [ "$1" = "live" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"mcpCapabilities":{"http":true}}}}'
elif [ "$1" = "close" ] || [ "$1" = "stuck-close" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{},"close":{}}}}}'
    expect '"method":"session/new"'
    echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"saved"}}'
    expect '"method":"session/prompt"'
    echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"usage_update","used":99}}}'
    expect '"method":"session/close"'
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    if [ "$1" = "stuck-close" ]; then
        IFS= read -r line
        exit 0
    fi
    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"usage_update","used":35}}}'
    echo '{"jsonrpc":"2.0","id":3,"result":{}}'
    exit 0
else
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}'
    if [ "$1" = "load" ]; then
        expect '"method":"session/load"'
    fi
fi
if [ "$1" = "resume" ] || [ "$1" = "load" ]; then
    case "$line" in *'"sessionId":"saved"'*) ;; *) exit 15 ;; esac
    if [ "$WEGENT_ACP_TEST_MCP" = "resume" ]; then
        for field in '"mcpServers":[{' '"type":"http"' '"name":"wework_space"' \
            '"url":"http://127.0.0.1/execution/mcp"' '"name":"Authorization"' '"value":"Bearer scope"'; do
            case "$line" in *"$field"*) ;; *) exit 16 ;; esac
        done
    elif [ "$WEGENT_ACP_TEST_MCP" = "load" ]; then
        for field in '"mcpServers":[{' '"command":"/test/executor"' '"name":"wework_space"' \
            '"args":["space-mcp-server","--issue-execution"]' '"name":"SCOPE"' '"value":"scope"'; do
            case "$line" in *"$field"*) ;; *) exit 17 ;; esac
        done
    fi
    if [ "$WEGENT_ACP_TEST_SESSION_CHANGED" = "1" ]; then
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"different"}}'
    else
        echo '{"jsonrpc":"2.0","id":1,"result":{}}'
    fi
    exit 0
fi
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"saved","config_options":[{"type":"select","id":"model","current_value":"default","options":[{"value":"default"},{"group":"g","options":[{"value":"alternate"}]}]}]}}'
expect '"method":"session/set_config_option"'
echo '{"jsonrpc":"2.0","id":2,"result":{"config_options":[{"type":"select","id":"model","current_value":"alternate","options":[{"value":"default"},{"value":"alternate"}]}]}}'
expect '"method":"session/prompt"'
echo '{"jsonrpc":"2.0","id":"host","method":"fs/read_text_file","params":{"sessionId":"saved","path":"private"}}'
expect '"code":-32601'
echo '{"jsonrpc":"2.0","id":"foreign-form","method":"elicitation/create","params":{"sessionId":"other","requestedSchema":{"properties":{}}}}'
expect '"code":-32602'
echo '{"jsonrpc":"2.0","id":"form","method":"elicitation/create","params":{"sessionId":"saved","mode":"form","requestedSchema":{"properties":{"color":{"type":"string"}}}}}'
expect '"content":{"color":"blue"}'
echo '{"jsonrpc":"2.0","id":"cross-session","method":"session/request_permission","params":{"sessionId":"other","toolCall":{},"options":[]}}'
expect '"code":-32602'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hi"}}}}'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"saved","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"review","description":"Review changes"}]}}}'
echo '{"jsonrpc":"2.0","id":"tool","method":"session/request_permission","params":{"sessionId":"saved","toolCall":{"toolCallId":"call"},"options":[{"optionId":"forever","name":"Always","kind":"allow_always"},{"optionId":"once","name":"Once","kind":"allow_once"}]}}'
if [ "$1" = "cancel" ]; then
    expect '"method":"session/cancel"'
    expect '"outcome":"cancelled"'
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
else
    expect '"optionId":"once"'
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
fi
"#;

fn launch(action: &str) -> Launch {
    let mut launch = Launch::stdio(
        "/bin/sh".to_owned(),
        vec![
            "-c".to_owned(),
            SCRIPT.to_owned(),
            "fixture".to_owned(),
            action.to_owned(),
        ],
        std::env::current_dir().unwrap(),
    );
    launch
        .env
        .insert("WEGENT_ACP_TEST_EXPLICIT".to_owned(), "enabled".to_owned());
    launch
}

#[tokio::test]
async fn close_receipt_drains_trailing_usage_for_the_resumable_session_only() {
    let mut session = AcpSession::launch(&launch("close"), None).await.unwrap();
    let (_tx, rx) = mpsc::channel(1);
    session.prompt(vec![], rx, |_| {}).await.unwrap();
    let mut usage = Vec::new();
    session
        .close_for_resume(Instant::now() + Duration::from_secs(2), |update| {
            usage.push(update["used"].as_u64().unwrap())
        })
        .await
        .unwrap();
    assert_eq!(usage, [35]);
    assert!(!session.ready);
}

#[tokio::test]
async fn close_honors_the_remaining_cancellation_budget() {
    let mut session = AcpSession::launch(&launch("stuck-close"), None)
        .await
        .unwrap();
    let (_tx, rx) = mpsc::channel(1);
    session.prompt(vec![], rx, |_| {}).await.unwrap();
    tokio::time::pause();
    let deadline = Instant::now() + Duration::from_secs(2);
    tokio::time::advance(Duration::from_millis(1950)).await;
    assert!(matches!(
        session.close_for_resume(deadline, |_| {}).await,
        Err(AcpError::Timeout("session/close"))
    ));
    assert!(Instant::now() <= deadline + Duration::from_millis(2));
    assert!(!session.ready);
}

#[tokio::test]
async fn catalog_selection_uses_the_session_selector_and_reasserts_a_restored_model() {
    const AGENT: &str = r#"
read_request() {
    IFS= read -r line || exit 10
    case "$line" in *"\"method\":\"$1\""*) ;; *) exit 11 ;; esac
}
read_request initialize
if [ "$1" = "resume" ]; then
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"_meta":{"modelState":{"currentModelId":"b","availableModels":[{"modelId":"b","name":"B"}]}}}}'
    read_request session/load
    echo '{"jsonrpc":"2.0","id":1,"result":{}}'
    read_request session/set_model
    case "$line" in *'"modelId":"b"'*) ;; *) exit 12 ;; esac
    echo '{"jsonrpc":"2.0","id":2,"result":{}}'
else
    echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}'
    read_request session/new
    if [ "$1" = "config" ] || [ "$1" = "turn" ]; then
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s","configOptions":[{"id":"choice","category":"model","type":"select","currentValue":"a","options":[]}]}}'
        if [ "$1" = "config" ]; then
            read_request cursor/list_available_models
            echo '{"jsonrpc":"2.0","id":2,"result":{"models":[{"value":"b","name":"B"}]}}'
        fi
        read_request session/set_config_option
        case "$line" in *'"configId":"choice"'*'"value":"b"'*) ;; *) exit 13 ;; esac
    else
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s"}}'
        read_request _x.ai/models/list
        echo '{"jsonrpc":"2.0","id":2,"result":{"result":{"currentModelId":"a","availableModels":[{"modelId":"b","name":"B"}]}}}'
        read_request session/set_model
        case "$line" in *'"modelId":"b"'*) ;; *) exit 14 ;; esac
    fi
    if [ "$1" = "turn" ]; then
        echo '{"jsonrpc":"2.0","id":2,"result":{}}'
    else
        echo '{"jsonrpc":"2.0","id":3,"result":{}}'
    fi
fi
"#;
    for (scenario, method) in [
        ("config", "cursor/list_available_models"),
        ("turn", "cursor/list_available_models"),
        ("resume", "_x.ai/models/list"),
        ("legacy", "_x.ai/models/list"),
    ] {
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), AGENT.into(), "agent".into(), scenario.into()],
            std::env::current_dir().unwrap(),
        );
        launch.model_list_method = Some(method);
        if matches!(scenario, "turn" | "resume") {
            let mut session = AcpSession::launch(&launch, (scenario == "resume").then_some("s"))
                .await
                .unwrap();
            assert!(session.models().is_empty());
            if scenario == "turn" {
                session.select_pinned_model("a").await.unwrap();
            }
            session.select_pinned_model("b").await.unwrap();
            session.select_pinned_model("b").await.unwrap();
            continue;
        }
        let mut session = AcpSession::discover(&launch).await.unwrap();
        assert_eq!(session.models()[0].name, "B");
        assert!(!session.models()[0].is_default);
        assert!(matches!(
            session.select_model("unlisted").await,
            Err(AcpError::ModelUnavailable)
        ));
        assert!(matches!(
            session.select_pinned_model("unlisted").await,
            Err(AcpError::ModelUnavailable)
        ));
        session.select_model("b").await.unwrap();
        assert!(session.models()[0].is_default);
    }
}

#[test]
fn standalone_stdio_mcp_keeps_its_transport_and_is_excluded_from_protected_opencode() {
    let mut launch = launch("prompt");
    let name = String::from("stage-tools");
    launch.add_stdio_mcp_server(
        name,
        StdioMcpServer {
            command: "stage-tools".into(),
            args: vec!["serve".into()],
            env: BTreeMap::from([("MODE".into(), "stage".into())]),
        },
    );
    let server = &launch.mcp_servers[0];
    for http in [false, true] {
        assert_eq!(
            server.descriptor(http, false).unwrap(),
            json!({
                "name":"stage-tools", "command":"stage-tools", "args":["serve"],
                "env":[{"name":"MODE","value":"stage"}]
            })
        );
        assert!(matches!(
            server.descriptor(http, true),
            Err(AcpError::InvalidResponse(
                "protected OpenCode requires HTTP MCP transport"
            ))
        ));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn live_session_requires_the_same_mcp_grants() {
    let mut launch = launch("live");
    launch.add_http_mcp_server(
        "tools",
        "http://localhost/tools".into(),
        BTreeMap::from([("X-Context".into(), "original".into())]),
    );
    let session = AcpSession::launch(&launch, None).await.unwrap();
    assert!(!session.can_resume());
    assert!(session.can_reuse_for(&launch));
    let ConfiguredMcpServer::Http { headers, .. } = &mut Arc::make_mut(&mut launch.mcp_servers)[0]
    else {
        unreachable!()
    };
    headers.insert("X-Context".into(), "changed".into());
    assert!(!session.can_reuse_for(&launch));
    Arc::make_mut(&mut launch.mcp_servers).clear();
    assert!(!session.can_reuse_for(&launch));
}

#[cfg(unix)]
#[tokio::test]
async fn http_only_mcp_requires_provider_http_capability() {
    let mut launch = launch("prompt");
    launch.add_http_mcp_server(
        String::from("commands"),
        "http://127.0.0.1/commands".into(),
        BTreeMap::new(),
    );
    assert!(matches!(
        AcpSession::launch(&launch, None).await,
        Err(AcpError::InvalidResponse(
            "the configured MCP server requires ACP HTTP support"
        ))
    ));
}

async fn exercise_prompt(action: &str, expected_reason: &str, antigravity: bool) {
    let mut session = AcpSession::launch(&launch(action), None).await.unwrap();
    assert_eq!(session.session_id(), "saved");
    assert_eq!(session.models().len(), 2);
    assert!(session.models()[0].is_default);
    session.select_model("alternate").await.unwrap();
    assert!(session.models()[1].is_default);
    if antigravity {
        session.profile = SessionProfile::Antigravity;
    }
    let (tx, controls) = mpsc::channel(4);
    let mut notifications = Vec::new();
    let result = timeout(
        Duration::from_secs(3),
        session.prompt(
            vec![json!({"type":"text","text":"hello"})],
            controls,
            |event| match event {
                Event::PromptStage(stage) => notifications.push(match stage {
                    PromptStage::Sent => "sent",
                    PromptStage::FirstFrame => "first_frame",
                    PromptStage::FirstAssistantText => "first_text",
                }),
                Event::Update(update) => {
                    if update["sessionUpdate"] == "available_commands_update" {
                        notifications.push("commands");
                    } else {
                        assert_eq!(update["content"]["text"], "hi");
                        notifications.push("update");
                    }
                }
                Event::Permission {
                    request_id,
                    options,
                    ..
                } => {
                    assert_eq!(options.len(), 1);
                    assert_eq!(options[0].option_id, "once");
                    if action == "cancel" {
                        tx.try_send(Control::Cancel).unwrap();
                    } else {
                        for choice in ["forever", "once"] {
                            tx.try_send(Control::Approve {
                                request_id,
                                option_id: choice.to_owned(),
                            })
                            .unwrap();
                        }
                    }
                    notifications.push("permission");
                }
                Event::Elicitation { request_id, params } => {
                    assert_eq!(params["mode"], "form");
                    tx.try_send(Control::Approve {
                        request_id,
                        option_id: "once".into(),
                    })
                    .unwrap();
                    tx.try_send(Control::Elicitation {
                        request_id,
                        result: json!({"action":"accept","content":{"color":"blue"}}),
                    })
                    .unwrap();
                }
                Event::InputSettled { .. } => notifications.push("settled"),
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.stop_reason, expected_reason);
    if antigravity {
        assert_eq!(
            notifications,
            [
                "sent",
                "first_frame",
                "settled",
                "first_text",
                "update",
                "commands",
                "permission",
                "settled"
            ]
        );
    } else {
        assert_eq!(
            notifications,
            ["settled", "update", "commands", "permission", "settled"]
        );
    }
    assert_eq!(
        session.session_metadata()["availableCommands"],
        json!([
            {"name": "review", "description": "Review changes"}
        ])
    );
}

#[tokio::test]
async fn prompt_correlates_permission_and_rejects_unsupported_host_requests() {
    exercise_prompt("approve", "end_turn", false).await;
}

#[tokio::test]
async fn cancellation_releases_pending_permission() {
    exercise_prompt("cancel", "cancelled", false).await;
}

#[tokio::test]
async fn antigravity_reports_prompt_stages_once_in_order() {
    exercise_prompt("approve", "end_turn", true).await;
}

#[test]
fn antigravity_sign_in_error_applies_to_opening_and_restoring_a_session() {
    let failure = |code, message| json!({"error":{"code":code,"message":message}});
    for method in [
        "session/new",
        "session/resume",
        "session/load",
        "session/fork",
    ] {
        assert!(matches!(
            response(method, failure(-32000, "Authentication required")),
            Err(AcpError::AuthenticationRequired)
        ));
        assert!(matches!(
            response(method, failure(-32000, "Service unavailable")),
            Err(AcpError::Rpc { code: -32000, .. })
        ));
        assert!(matches!(
            response(method, failure(-32603, "Authentication required")),
            Err(AcpError::Rpc { code: -32603, .. })
        ));
    }
    assert!(matches!(
        response("initialize", failure(-32000, "Authentication required")),
        Err(AcpError::Rpc { code: -32000, .. })
    ));
}

#[tokio::test]
async fn fork_requires_explicit_support_and_a_distinct_session() {
    let fork = SessionStart::Fork {
        parent: "saved",
        is_current: &|_| true,
    };
    assert!(matches!(
        AcpSession::open(&launch("resume"), fork).await,
        Err(AcpError::ForkUnavailable)
    ));
    assert!(matches!(
        AcpSession::open(
            &launch("fork"),
            SessionStart::Fork {
                parent: "saved",
                is_current: &|_| false,
            }
        )
        .await,
        Err(AcpError::ForkSourceChanged)
    ));
    for invalid in ["saved", " saved ", " child ", ""] {
        let mut agent = launch("fork");
        agent.env.insert("FORK_SESSION".into(), invalid.into());
        assert!(matches!(
            AcpSession::open(&agent, fork).await,
            Err(AcpError::InvalidResponse("invalid fork session ID"))
        ));
    }
}

#[tokio::test]
async fn restore_uses_the_original_native_session() {
    for method in ["resume", "load"] {
        let session = AcpSession::launch(&launch(method), Some("saved"))
            .await
            .unwrap();
        assert_eq!(session.session_id(), "saved");
        assert!(session.can_resume());
    }
}

#[tokio::test]
async fn restore_rejects_a_different_session_in_the_provider_reply() {
    for method in ["resume", "load"] {
        let mut launch = launch(method);
        launch
            .env
            .insert("WEGENT_ACP_TEST_SESSION_CHANGED".into(), "1".into());
        assert!(
            matches!(
                AcpSession::launch(&launch, Some("saved")).await,
                Err(AcpError::InvalidResponse(
                    "provider returned a different session ID"
                ))
            ),
            "A successful {method} response with a different ID must not open a session"
        );
    }
}

#[tokio::test]
async fn restoring_issue_tools_uses_the_supported_mcp_transport() {
    let request = |mode: &str| {
        let mut request = launch(mode);
        request
            .env
            .insert("WEGENT_ACP_TEST_MCP".into(), mode.into());
        request.add_mcp_server(McpServer {
            name: "wework_space",
            url: "http://127.0.0.1/execution/mcp".into(),
            headers: BTreeMap::from([("Authorization".into(), "Bearer scope".into())]),
            stdio: StdioMcpServer {
                command: "/test/executor".into(),
                args: vec!["space-mcp-server".into(), "--issue-execution".into()],
                env: BTreeMap::from([("SCOPE".into(), "scope".into())]),
            },
        });
        request
    };
    for mode in ["resume", "load"] {
        assert_eq!(
            AcpSession::launch(&request(mode), Some("saved"))
                .await
                .unwrap()
                .session_id(),
            "saved"
        );
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn protected_launch_uses_private_state_and_denies_workspace_writes() {
    use std::path::Path;
    use std::sync::Arc;
    use std::{
        fs::{self, File},
        os::unix::fs::PermissionsExt,
    };

    let workspace = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let cwd = workspace.path().canonicalize().unwrap();
    let private_root = state.path().canonicalize().unwrap();
    fs::set_permissions(&private_root, fs::Permissions::from_mode(0o700)).unwrap();
    let script = r#"
set -eu
IFS= read -r request
case "$request" in *'"method":"initialize"'*) ;; *) exit 20 ;; esac
[ "$(/bin/pwd -P)" = "$EXPECTED_WORKSPACE" ]
[ "$HOME" = "$EXPECTED_HOME" ]
[ "$TMPDIR" = "$HOME" ]
[ -z "${ORDINARY_OVERRIDE+x}" ]
printf '%s' ready > "$HOME/state-boundary"
if (printf unsafe > "$PWD/workspace-boundary") 2>/dev/null; then exit 21; fi
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}'
IFS= read -r request
case "$request" in *'"method":"session/new"'*) ;; *) exit 22 ;; esac
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"protected"}}'
"#;
    let mut launch = Launch::stdio(
        Path::new("/bin/sh")
            .canonicalize()
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned(),
        vec!["-c".into(), script.into()],
        cwd.clone(),
    );
    launch
        .env
        .insert("ORDINARY_OVERRIDE".into(), "hidden".into());
    launch.protect_read_only(
        private_root.clone(),
        Arc::new(File::open(&cwd).unwrap()),
        BTreeMap::from([
            ("EXPECTED_WORKSPACE".into(), cwd.to_str().unwrap().into()),
            (
                "EXPECTED_HOME".into(),
                private_root.to_str().unwrap().into(),
            ),
        ]),
    );
    let session = AcpSession::launch(&launch, None).await.unwrap();
    assert_eq!(session.session_id(), "protected");
    assert_eq!(
        std::fs::read(private_root.join("state-boundary")).unwrap(),
        b"ready"
    );
    assert!(!cwd.join("workspace-boundary").exists());
}

#[test]
fn approval_adapter_resolves_modes_and_extracts_antigravity_auto_review_metadata() {
    let with_auto = json!({
        "modes": {
            "currentModeId": "default",
            "availableModes": [
                {"id": "default"},
                {"id": "accept-edits"},
                {"id": "auto"}
            ]
        }
    });
    let without_auto = json!({
        "modes": {
            "currentModeId": "default",
            "availableModes": [
                {"id": "default"},
                {"id": "accept-edits"}
            ]
        }
    });
    let grouped_config = json!({
        "configOptions": [{
            "id": "mode",
            "type": "select",
            "currentValue": "auto",
            "options": [{
                "group": "Execution",
                "options": [{"value": "default"}, {"value": "auto"}]
            }]
        }]
    });
    let with_auto = SessionModes::from_metadata(&with_auto);
    let without_auto = SessionModes::from_metadata(&without_auto);
    let grouped_config = SessionModes::from_metadata(&grouped_config);
    let empty_modes = SessionModes::from_metadata(&json!({}));
    let auto_cap = json!({"_meta": {"antigravity": {"autoReview": true}}});

    assert!(SessionProfile::Antigravity.supports_auto_review(&Value::Null, &with_auto));
    assert!(!SessionProfile::Antigravity.supports_auto_review(&auto_cap, &without_auto));
    assert!(SessionProfile::Antigravity.supports_auto_review(&Value::Null, &grouped_config));
    // Empty resume metadata falls back to advertised initialize capability.
    assert!(SessionProfile::Antigravity.supports_auto_review(&auto_cap, &empty_modes));
    assert!(!SessionProfile::Antigravity.supports_auto_review(&Value::Null, &empty_modes));
    assert!(!SessionProfile::Standard.supports_auto_review(&auto_cap, &with_auto));
    assert_eq!(grouped_config.current_mode_id(), Some("auto"));

    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::Default,
            &Value::Null,
            &with_auto
        ),
        Some("default")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::WorkspaceEdits,
            &Value::Null,
            &with_auto
        ),
        Some("accept-edits")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::AutoReview,
            &Value::Null,
            &with_auto
        ),
        Some("auto")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::AutoReview,
            &auto_cap,
            &without_auto
        ),
        Some("accept-edits")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::AutoReview,
            &auto_cap,
            &empty_modes
        ),
        Some("auto")
    );
    let with_plan = SessionModes::from_metadata(&json!({
        "modes": {
            "currentModeId": "default",
            "availableModes": [
                {"id": "default"},
                {"id": "accept-edits"},
                {"id": "plan"}
            ]
        }
    }));
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(ApprovalMode::Plan, &Value::Null, &with_plan),
        Some("plan")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::Plan,
            &Value::Null,
            &without_auto
        ),
        Some("default")
    );
    assert_eq!(
        SessionProfile::Antigravity.approval_mode_id(
            ApprovalMode::Plan,
            &Value::Null,
            &empty_modes
        ),
        Some("plan")
    );
    assert_eq!(
        SessionProfile::Standard.approval_mode_id(ApprovalMode::Plan, &Value::Null, &with_plan),
        None
    );
    assert_eq!(
        SessionProfile::Standard.approval_mode_id(ApprovalMode::AutoReview, &auto_cap, &with_auto),
        None
    );

    let params = json!({
        "_meta": {
            "antigravity": {
                "autoReview": {
                    "decision": "escalated",
                    "mode": "auto",
                    "trigger": {"type": "default_grant", "detail": "write_file(/)"}
                }
            }
        }
    });
    assert_eq!(
        SessionProfile::Antigravity.approval_metadata(&params),
        Some(ApprovalMetadata {
            decision: Some("escalated".into()),
            mode: Some("auto".into()),
            trigger_type: Some("default_grant".into()),
            trigger_detail: Some("write_file(/)".into()),
        })
    );
    assert_eq!(SessionProfile::Standard.approval_metadata(&params), None);
}

#[tokio::test]
async fn configure_approval_mode_handles_fallback_resume_and_prompt_updates() {
    // 1. Unavailable "auto" falls back to "accept-edits" and propagates prompt updates/metadata.
    let script = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"autoReview":true}}}}}'
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"agy-1","modes":{"currentModeId":"default","availableModes":[{"id":"default"},{"id":"accept-edits"}]}}}'
expect '"modeId":"accept-edits"'
echo '{"jsonrpc":"2.0","id":2,"result":{}}'
expect '"method":"session/prompt"'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-1","update":{"sessionUpdate":"current_mode_update","currentModeId":"auto"}}}'
echo '{"jsonrpc":"2.0","id":"perm","method":"session/request_permission","params":{"sessionId":"agy-1","toolCall":{"toolCallId":"c1","name":"run_command"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}],"_meta":{"antigravity":{"autoReview":{"decision":"escalated","mode":"auto","trigger":{"type":"default_fallback"}}}}}}'
expect '"optionId":"allow"'
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
"#;
    let mut launch = Launch::antigravity("/bin/sh".into(), std::env::current_dir().unwrap());
    launch.args = vec!["-c".into(), script.into()];
    let mut session = AcpSession::launch(&launch, None).await.unwrap();
    assert!(!session.supports_auto_review());

    session
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    // Repeated call with same resolved target must not emit another RPC.
    session
        .configure_approval_mode(ApprovalMode::WorkspaceEdits)
        .await
        .unwrap();
    assert_eq!(
        session.session_metadata()["modes"]["currentModeId"],
        "accept-edits"
    );

    let (tx, controls) = mpsc::channel(4);
    let mut seen_meta = None;
    let outcome = session
        .prompt(
            vec![json!({"type":"text","text":"go"})],
            controls,
            |event| {
                if let Event::Permission {
                    request_id,
                    approval_metadata,
                    ..
                } = event
                {
                    seen_meta = approval_metadata;
                    tx.try_send(Control::Approve {
                        request_id,
                        option_id: "allow".into(),
                    })
                    .unwrap();
                }
            },
        )
        .await
        .unwrap();
    assert_eq!(outcome.stop_reason, "end_turn");
    assert_eq!(session.session_metadata()["modes"]["currentModeId"], "auto");
    assert_eq!(
        seen_meta,
        Some(ApprovalMetadata {
            decision: Some("escalated".into()),
            mode: Some("auto".into()),
            trigger_type: Some("default_fallback".into()),
            trigger_detail: None,
        })
    );

    // 2. Empty session/resume response retains auto via initialize capability and honors setup current_mode_update.
    let resume_script = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}},"_meta":{"antigravity":{"autoReview":true}}}}}'
expect '"method":"session/resume"'
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-resumed","update":{"sessionUpdate":"current_mode_update","currentModeId":"auto"}}}'
echo '{"jsonrpc":"2.0","id":1,"result":{}}'
expect '"modeId":"accept-edits"'
echo '{"jsonrpc":"2.0","id":2,"result":{}}'
"#;
    let mut resume_launch = Launch::antigravity("/bin/sh".into(), std::env::current_dir().unwrap());
    resume_launch.args = vec!["-c".into(), resume_script.into()];
    let mut resumed = AcpSession::launch(&resume_launch, Some("agy-resumed"))
        .await
        .unwrap();
    assert!(resumed.supports_auto_review());
    // Already in "auto" from setup current_mode_update -> must NOT send a redundant session/set_mode.
    resumed
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    // Switching to WorkspaceEdits sends session/set_mode("accept-edits").
    resumed
        .configure_approval_mode(ApprovalMode::WorkspaceEdits)
        .await
        .unwrap();
    assert_eq!(
        resumed.session_metadata()["modes"]["currentModeId"],
        "accept-edits"
    );

    // 3. When "auto" is advertised only via configOptions (category: "mode"),
    // configure_approval_mode must send session/set_config_option instead of session/set_mode.
    let config_option_script = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"agy-cfg","configOptions":[{"id":"approval_mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default"},{"value":"auto"}]}]}}'
expect '"method":"session/set_config_option"'
echo '{"jsonrpc":"2.0","id":2,"result":{"configOptions":[{"id":"approval_mode","category":"mode","type":"select","currentValue":"auto","options":[{"value":"default"},{"value":"auto"}]}]}}'
"#;
    let mut cfg_launch = Launch::antigravity("/bin/sh".into(), std::env::current_dir().unwrap());
    cfg_launch.args = vec!["-c".into(), config_option_script.into()];
    let mut cfg_session = AcpSession::launch(&cfg_launch, None).await.unwrap();
    assert!(cfg_session.supports_auto_review());
    cfg_session
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    // Repeated call with refreshed configOptions currentValue == "auto" sends no second RPC.
    cfg_session
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    assert_eq!(cfg_session.modes.current_mode_id(), Some("auto"));

    // 4. When both modes and configOptions are present, repeated hybrid
    // transitions (auto -> default -> auto -> default) must keep current_mode
    // synchronized so neither the first nor second downgrade to Default is skipped.
    let hybrid_script = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"agy-hybrid","modes":{"currentModeId":"default","availableModes":[{"id":"default"},{"id":"accept-edits"}]},"configOptions":[{"id":"approval_mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default"},{"value":"accept-edits"},{"value":"auto"}]}]}}'
expect '"method":"session/set_config_option"'
echo '{"jsonrpc":"2.0","id":2,"result":{"configOptions":[{"id":"approval_mode","category":"mode","type":"select","currentValue":"auto","options":[{"value":"default"},{"value":"accept-edits"},{"value":"auto"}]}]}}'
expect '"method":"session/set_mode"'
echo '{"jsonrpc":"2.0","id":3,"result":{}}'
expect '"method":"session/set_config_option"'
echo '{"jsonrpc":"2.0","id":4,"result":{"configOptions":[{"id":"approval_mode","category":"mode","type":"select","currentValue":"auto","options":[{"value":"default"},{"value":"accept-edits"},{"value":"auto"}]}]}}'
expect '"method":"session/set_mode"'
echo '{"jsonrpc":"2.0","id":5,"result":{}}'
"#;
    let mut hybrid_launch = Launch::antigravity("/bin/sh".into(), std::env::current_dir().unwrap());
    hybrid_launch.args = vec!["-c".into(), hybrid_script.into()];
    let mut hybrid = AcpSession::launch(&hybrid_launch, None).await.unwrap();
    // Round 1: default -> auto -> default.
    hybrid
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    assert_eq!(hybrid.modes.current_mode_id(), Some("auto"));
    hybrid
        .configure_approval_mode(ApprovalMode::Default)
        .await
        .unwrap();
    assert_eq!(hybrid.modes.current_mode_id(), Some("default"));
    // Round 2: default -> auto -> default must re-sync current_mode on the second
    // set_config_option response so the final downgrade to Default is still sent.
    hybrid
        .configure_approval_mode(ApprovalMode::AutoReview)
        .await
        .unwrap();
    assert_eq!(hybrid.modes.current_mode_id(), Some("auto"));
    hybrid
        .configure_approval_mode(ApprovalMode::Default)
        .await
        .unwrap();
    assert_eq!(hybrid.modes.current_mode_id(), Some("default"));
}

#[tokio::test]
async fn system_prompt_append_is_sent_in_session_meta_when_advertised() {
    let supported_script = r#"
expect() {
    IFS= read -r line || exit 10
    case "$line" in
        *"$1"*) ;;
        *) exit 11 ;;
    esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}},"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
expect '"method":"session/new"'
case "$line" in
    *'"_meta":{"antigravity":{"systemPrompt":{"append":"Follow project rules"}}}'*) ;;
    *) exit 12 ;;
esac
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"agy-sys"}}'
"#;
    let mut launch = Launch::antigravity("/bin/sh".into(), std::env::current_dir().unwrap());
    launch.args = vec!["-c".into(), supported_script.into()];
    launch.set_system_prompt_append("Follow project rules");
    let session = AcpSession::open(&launch, SessionStart::New).await.unwrap();
    assert!(session.system_prompt_appended());

    let live_script = r#"
IFS= read -r _ || exit 10
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
IFS= read -r line || exit 11
case "$line" in
    *'"_meta":{"antigravity":{"systemPrompt":{"append":"Rule A"}}}'*) ;;
    *) exit 12 ;;
esac
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"live-sys"}}'
"#;
    let mut live_launch = Launch::stdio(
        "/bin/sh".into(),
        vec!["-c".into(), live_script.into()],
        std::env::current_dir().unwrap(),
    );
    live_launch.set_system_prompt_append("Rule A");
    let live_session = AcpSession::open(&live_launch, SessionStart::New)
        .await
        .unwrap();
    assert!(live_session.system_prompt_appended());
    assert!(live_session.can_reuse_for(&live_launch));
    live_launch.set_system_prompt_append("Rule B");
    assert!(!live_session.can_reuse_for(&live_launch));

    let unsupported_script = r#"
IFS= read -r _ || exit 10
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
IFS= read -r line || exit 11
case "$line" in
    *'"_meta"'*) exit 13 ;;
esac
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"generic"}}'
"#;
    let mut unsupported_launch = Launch::stdio(
        "/bin/sh".into(),
        vec!["-c".into(), unsupported_script.into()],
        std::env::current_dir().unwrap(),
    );
    unsupported_launch.set_system_prompt_append("Follow project rules");
    let unsupported = AcpSession::open(&unsupported_launch, SessionStart::New)
        .await
        .unwrap();
    assert!(!unsupported.system_prompt_appended());
    unsupported_launch.set_system_prompt_append("Changed rules");
    assert!(unsupported.can_reuse_for(&unsupported_launch));
}
