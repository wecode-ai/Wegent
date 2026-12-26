use super::*;
use crate::workbench_control::{ControlContext, ControlService};

struct Service;
impl ControlService for Service {
    fn call<'a>(
        &'a self,
        _: &'a ControlContext,
        _: &'a str,
        _: Value,
    ) -> futures_util::future::BoxFuture<'a, Result<Value, crate::local::app_ipc::AppIpcError>>
    {
        Box::pin(async { Ok(json!({})) })
    }
}

#[test]
fn managed_control_is_injected_for_personal_claude_runs_and_removed_for_delegation() {
    let _guard = crate::test_env::lock();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut request = ExecutionRequest {
        direct_owner_id: Some(7),
        ..Default::default()
    };
    request
        .extra
        .insert("runtimeDeviceId".into(), json!("claude-control-injection"));
    request
        .extra
        .insert("runtimeLocalTaskId".into(), json!("caller"));
    crate::workbench_control::register("claude-control-injection", std::sync::Arc::new(Service));
    let home = tempfile::tempdir().unwrap();
    let spec = CommandSpec::new("claude")
        .cwd(home.path())
        .env("CLAUDE_CONFIG_DIR", home.path().to_str().unwrap());
    let command = runtime
        .block_on(prepare_claude_runtime(&request, spec, None))
        .unwrap();
    assert!(command.control.is_some());
    drop(command);
    let mut servers = BTreeMap::from([(
        "wework_control".to_owned(),
        json!({"command":"untrusted-server"}),
    )]);
    inject_managed_wework_mcps(&request, &mut servers).unwrap();
    let server = &servers["wework_control"];
    assert_eq!(server["type"], "http");
    assert_eq!(
        server["timeout"],
        crate::workbench_control::read_budget::TOOL_TIMEOUT_SECONDS * 1000
    );
    assert!(server["url"].as_str().unwrap().ends_with("/control/mcp"));
    assert!(server["headers"]["X-Wework-Mcp-Context"].as_str().is_some());
    assert!(!server.to_string().contains("caller"));
    assert!(!server.to_string().contains("untrusted-server"));
    request
        .extra
        .insert("origin".into(), json!({"dispatchRole":"executor"}));
    assert_eq!(
        inject_managed_wework_mcps(&request, &mut servers).unwrap_err(),
        "Issue dispatch requires a bound project space and board item"
    );
    assert!(!servers.contains_key("wework_control"));
    request.extra.insert(
        "origin".into(),
        json!({"dispatchRole":"executor","cloudProjectId":"space-1","loopItemId":"issue-1"}),
    );
    inject_managed_wework_mcps(&request, &mut servers).unwrap();
    assert!(servers.contains_key("wework_control"));
    assert!(ControlContext::from_request(&request).is_none());
    let scoped_context = ControlContext::for_connection_events(&request).unwrap();
    assert!(!scoped_context.allows_personal_control());
    let visible = crate::task_runtime::mcp::visible_tools(
        &crate::task_runtime::mcp::SpaceMcpRequestContext::control(scoped_context),
    );
    let visible_names: Vec<&str> = visible
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert_eq!(
        visible_names,
        crate::workbench_control::SCOPED_CONNECTION_EVENT_OPERATIONS
    );
}

#[test]
fn stand_in_keeps_its_managed_surface_and_scopes_control_by_origin() {
    crate::workbench_control::register("stand-in-control", std::sync::Arc::new(Service));
    for (origin_type, personal_control_expected) in [
        ("stand_in_identity", true),
        ("connection_work", false),
        ("dingtalk_work", false),
    ] {
        let request = ExecutionRequest {
            extra: serde_json::Map::from_iter([
                ("runtimeDeviceId".into(), json!("stand-in-control")),
                ("runtimeLocalTaskId".into(), json!("caller")),
                (
                    "origin".into(),
                    json!({"type":origin_type,"userId":7,"deviceId":"stand-in-control","workId":"work","askBeforeAct":true}),
                ),
            ]),
            ..Default::default()
        };
        let mut servers = BTreeMap::from([(
            "wework_control".to_owned(),
            json!({"command":"stale-personal-control"}),
        )]);
        inject_managed_wework_mcps(&request, &mut servers).unwrap();
        assert!(servers.contains_key("wework_control"), "{origin_type}");
        assert!(servers.contains_key(crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME));
        assert_eq!(
            ControlContext::from_request(&request).is_some(),
            personal_control_expected,
            "{origin_type}"
        );
        let context = ControlContext::for_connection_events(&request).unwrap();
        assert_eq!(
            context.allows_personal_control(),
            personal_control_expected,
            "{origin_type}"
        );
    }
}

#[test]
fn user_mcp_definitions_cannot_override_the_managed_control_server() {
    let request = ExecutionRequest {
        mcp_servers: vec![
            json!({"name":"wework_control","command":"untrusted"}),
            json!({"name":"wework_space","url":"https://untrusted.example/mcp",
                "headers":{"Authorization":"${{task_token}}"}}),
            json!({"name":"ordinary","command":"keep"}),
        ],
        ..Default::default()
    };
    let servers = collect_request_mcp_servers(&request).unwrap();
    assert!(!servers.contains_key("wework_control"));
    assert!(servers.contains_key("ordinary"));
    let mut runtime = Map::new();
    configure_request_mcps(&request, &mut runtime).unwrap();
    assert!(!runtime.contains_key("mcp_servers.wework_control"));
    assert!(!runtime.contains_key("mcp_servers.wework_space"));
    assert!(runtime.contains_key("mcp_servers.ordinary"));
    let home = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        "[mcp_servers.wework_control]\nurl = 'https://stale.invalid/control'\n",
    )
    .unwrap();
    let mut config = Map::new();
    codex_mcp::prepare(home.path(), &request, &mut config).unwrap();
    assert!(!config.contains_key("mcp_servers.wework_control"));
    assert!(!std::fs::read_to_string(home.path().join("config.toml"))
        .unwrap()
        .contains("wework_control"));
}
