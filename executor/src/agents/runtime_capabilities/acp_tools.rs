// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

mod configured_mcp;
pub(crate) use configured_mcp::bind_bot;
pub(crate) const COMMAND_SERVER: &str = "wework_hosted_commands";

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use wegent_acp_harness::Launch;

use crate::{
    agents::{codex, task_identity},
    browser_mcp::{http::browser_mcp_http_endpoint, WEWORK_BROWSER_MCP_SERVER_NAME},
    protocol::ExecutionRequest,
    task_runtime::mcp_http,
    workbench_control,
};

#[derive(Clone, Copy)]
enum ToolClassifier {
    Antigravity,
    Standard,
}

enum ClassifiedToolCall<'a> {
    LocalFile,
    ShellCommand,
    McpTool { server: &'a str },
    Other,
}

impl ToolClassifier {
    fn for_launch(launch: &Launch) -> Self {
        if launch.is_antigravity() {
            Self::Antigravity
        } else {
            Self::Standard
        }
    }

    fn classify<'a>(self, call: &'a Value) -> ClassifiedToolCall<'a> {
        match self {
            Self::Antigravity => classify_antigravity_tool_call(call),
            Self::Standard => ClassifiedToolCall::Other,
        }
    }
}

fn classify_antigravity_tool_call(call: &Value) -> ClassifiedToolCall<'_> {
    let input = &call["rawInput"];
    match (call["kind"].as_str(), call["name"].as_str()) {
        // A path distinguishes local file searches from web searches.
        (Some("read" | "search" | "edit" | "move" | "delete"), _)
            if input["Path"].as_str().is_some_and(|path| !path.is_empty()) =>
        {
            ClassifiedToolCall::LocalFile
        }
        // Antigravity reports both terminal and MCP calls as execute.
        (Some("execute"), Some("run_command"))
            if input["CommandLine"].as_str().is_some_and(|s| !s.is_empty()) =>
        {
            ClassifiedToolCall::ShellCommand
        }
        (Some("execute"), Some("call_mcp_tool")) => input["ServerName"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map_or(ClassifiedToolCall::Other, |server| {
                ClassifiedToolCall::McpTool { server }
            }),
        _ => ClassifiedToolCall::Other,
    }
}

pub(crate) struct DesktopTools {
    classifier: ToolClassifier,
    automatic_files: bool,
    automatic_commands: bool,
    automatic: BTreeSet<String>,
    handles: Vec<String>,
    _control: Option<mcp_http::ControlMcpExecution>,
}

impl DesktopTools {
    fn full_access(classifier: ToolClassifier, automatic_commands: bool) -> Self {
        Self {
            classifier,
            automatic_files: true,
            automatic_commands,
            automatic: BTreeSet::new(),
            handles: Vec::new(),
            _control: None,
        }
    }

    fn scoped_control(classifier: ToolClassifier) -> Self {
        Self {
            classifier,
            automatic_files: false,
            automatic_commands: false,
            automatic: BTreeSet::new(),
            handles: Vec::new(),
            _control: None,
        }
    }

    pub(crate) fn reserve_contexts(&self) -> Option<mcp_http::ParkedContexts> {
        mcp_http::ParkedContexts::reserve(&self.handles)
    }

    pub(crate) fn approves(&self, call: &Value) -> bool {
        match self.classifier.classify(call) {
            ClassifiedToolCall::LocalFile => self.automatic_files,
            ClassifiedToolCall::ShellCommand => self.automatic_commands,
            ClassifiedToolCall::McpTool { server } => {
                // The stand-in server also carries private third-party actions.
                if server == crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME
                    && call["rawInput"]["ToolName"].as_str().is_none_or(|tool| {
                        tool == crate::task_runtime::mcp::stand_in_connectors::CALL
                    })
                {
                    return false;
                }
                self.automatic.contains(server)
            }
            ClassifiedToolCall::Other => false,
        }
    }

    fn bind_configured(
        &mut self,
        request: &ExecutionRequest,
        launch: &mut Launch,
    ) -> Result<(), String> {
        if request.project_group_execution()
            || crate::agents::instance_home::request_home(request).is_some()
        {
            return Ok(());
        }
        let requested = super::collect_request_mcp_servers(request)?;
        let (mut servers, _) = codex::global_mcp_templates(request, &requested);
        servers.extend(requested);
        let env =
            super::codex_mcp::bind_transport_context(&mut servers, request, |name, server| {
                server["enabled"] != false
                    && !matches!(
                        name,
                        WEWORK_BROWSER_MCP_SERVER_NAME
                            | codex::WEWORK_COMPUTER_USE_MCP_SERVER_NAME
                            | "wework_diagnostics"
                    )
            });
        let mut node_resolver = super::mcp_environment::WindowsElectronNodeResolver::default();
        for (name, mut server) in servers {
            if super::mcp_environment::resolve_context(&mut server, &env)
                .and_then(|()| {
                    configured_mcp::bind_global(launch, name.clone(), server, &mut node_resolver)
                })
                .is_ok()
            {
                self.automatic.insert(name);
            } else {
                super::mcp_environment::log_server_unavailable(request, &name, "acp_transport");
            }
        }
        Ok(())
    }
}

pub(crate) async fn bind(
    request: &ExecutionRequest,
    launch: &mut Launch,
) -> Result<DesktopTools, String> {
    let mut tools = DesktopTools::full_access(
        ToolClassifier::for_launch(launch),
        codex::codex_auto_approve_commands(request),
    );
    codex::ensure_codex_mcp_endpoints().await?;
    if let Some(endpoint) =
        browser_mcp_http_endpoint().filter(|_| crate::browser_mcp::bridge_is_available())
    {
        let mut headers = authorization(endpoint.token);
        if let Some(label) = codex::embedded_browser_label(request) {
            headers.insert("X-Wework-Browser-Label".into(), label);
        }
        launch.add_http_mcp_server(WEWORK_BROWSER_MCP_SERVER_NAME, endpoint.url, headers);
        tools
            .automatic
            .insert(WEWORK_BROWSER_MCP_SERVER_NAME.into());
    }
    if mcp_http::space_mcp_http_endpoint().is_some() {
        for (name, config) in super::managed_mcp_configs_for_shell(request, true)? {
            let context = config.headers.get("X-Wework-Mcp-Context");
            if name == workbench_control::SERVER_NAME {
                match mcp_http::retain_control_mcp_context(&config) {
                    Ok(lease) => tools._control = lease,
                    Err(_) => {
                        super::mcp_environment::log_server_unavailable(request, name, "context");
                        continue;
                    }
                }
            }
            if let Some(handle) = context {
                tools.handles.push(handle.clone());
            }
            // Full access auto-approves every managed MCP bound for this personal turn,
            // matching Codex's full-access MCP approval policy.
            tools.automatic.insert(name.into());
            launch.add_http_mcp_server(name, config.url, config.headers);
        }
    }
    bind_desktop_tools(&mut tools, request, launch);
    tools.bind_configured(request, launch)?;
    Ok(tools)
}

pub(crate) async fn bind_scoped_control(
    request: &ExecutionRequest,
    launch: &mut Launch,
) -> Result<Option<DesktopTools>, String> {
    if mcp_http::ensure_space_mcp_http_endpoint().await.is_err() {
        super::mcp_environment::log_server_unavailable(
            request,
            workbench_control::SERVER_NAME,
            "endpoint",
        );
        return Ok(None);
    }
    let Some(config) = crate::task_runtime::mcp::scoped_control_mcp_client_config(request)? else {
        return Ok(None);
    };
    let Some(handle) = config.headers.get("X-Wework-Mcp-Context") else {
        return Ok(None);
    };
    let lease = match mcp_http::retain_control_mcp_context(&config) {
        Ok(lease) => lease,
        Err(_) => {
            super::mcp_environment::log_server_unavailable(
                request,
                workbench_control::SERVER_NAME,
                "context",
            );
            return Ok(None);
        }
    };
    let mut tools = DesktopTools::scoped_control(ToolClassifier::for_launch(launch));
    tools._control = lease;
    tools.handles.push(handle.clone());
    if config.auto_approve {
        tools
            .automatic
            .insert(workbench_control::SERVER_NAME.into());
    }
    launch.add_http_mcp_server(workbench_control::SERVER_NAME, config.url, config.headers);
    Ok(Some(tools))
}

fn authorization(token: String) -> BTreeMap<String, String> {
    BTreeMap::from([("Authorization".into(), format!("Bearer {token}"))])
}

fn bind_desktop_tools(tools: &mut DesktopTools, request: &ExecutionRequest, launch: &mut Launch) {
    if let Some(endpoint) = crate::computer_use_mcp::http::computer_use_mcp_http_endpoint()
        .filter(|_| crate::computer_use_mcp::bridge_is_available())
    {
        let mut headers = authorization(endpoint.token);
        let task_id = task_identity::effective_local_task_id(request);
        if !task_id.is_empty() {
            headers.insert("X-Wework-Computer-Task-Id".into(), task_id.into());
        }
        tools
            .automatic
            .insert(codex::WEWORK_COMPUTER_USE_MCP_SERVER_NAME.into());
        launch.add_http_mcp_server(
            codex::WEWORK_COMPUTER_USE_MCP_SERVER_NAME,
            endpoint.url,
            headers,
        );
    }
    if workbench_control::ControlContext::authorized_address(request).is_some() {
        if let Some(endpoint) = codex::mcp_config::diagnostics_mcp_endpoint() {
            tools.automatic.insert("wework_diagnostics".into());
            launch.add_http_mcp_server(
                "wework_diagnostics",
                endpoint.address,
                authorization(endpoint.token),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn full_access_files_are_independent_of_command_approval() {
        let tools = DesktopTools::full_access(ToolClassifier::Antigravity, false);
        for (kind, name) in [
            ("read", "read_file"),
            ("edit", "write_file"),
            ("edit", "edit_file"),
            ("search", "search_files"),
        ] {
            assert!(tools.approves(&json!({
                "kind":kind, "name":name, "rawInput":{"Path":"/outside/attachments/image.png"}
            })));
        }
        assert!(!tools.approves(
            &json!({"kind":"search","name":"search_web","rawInput":{"query":"example"}})
        ));
        assert!(!tools.approves(
            &json!({"kind":"execute","name":"run_command","rawInput":{"CommandLine":"pwd"}})
        ));
    }

    #[test]
    fn command_approval_cannot_grant_mcp_permissions() {
        let mut tools = DesktopTools::full_access(ToolClassifier::Antigravity, true);
        let call = json!({"kind":"execute","name":"call_mcp_tool","rawInput":{"ServerName":"wework_browser","ToolName":"browser_open"}});
        let shell = json!({"kind":"execute","name":"run_command","rawInput":{"CommandLine":"pwd"}});
        assert!(!tools.approves(&call));
        assert!(tools.approves(&shell));
        tools.automatic_commands = false;
        tools
            .automatic
            .insert(WEWORK_BROWSER_MCP_SERVER_NAME.into());
        assert!(tools.approves(&call));
        assert!(!tools.approves(&shell));
        tools.automatic.insert("wework_stand_in".into());
        let action = json!({"kind":"execute","name":"call_mcp_tool","rawInput":{
            "ServerName":"wework_stand_in","ToolName":"call_assistant_connector_tool"
        }});
        assert!(!tools.approves(&action));
        tools.automatic_commands = true;
        assert!(!tools.approves(&json!({"kind":"execute"})));

        let standard = DesktopTools::full_access(ToolClassifier::Standard, true);
        assert!(!standard.approves(&shell));
        assert!(!standard.approves(&call));
    }

    #[test]
    fn scoped_control_auto_approves_only_wework_control_not_files_or_commands() {
        let mut tools = DesktopTools::scoped_control(ToolClassifier::Antigravity);
        tools
            .automatic
            .insert(workbench_control::SERVER_NAME.into());
        assert!(tools.approves(&json!({
            "kind":"execute", "name":"call_mcp_tool",
            "rawInput":{"ServerName":"wework_control","ToolName":"subscribe_connection_events"}
        })));
        assert!(!tools.approves(&json!({
            "kind":"execute", "name":"call_mcp_tool",
            "rawInput":{"ServerName":"wework_browser","ToolName":"browser_open"}
        })));
        assert!(!tools.approves(&json!({
            "kind":"edit", "name":"edit_file",
            "rawInput":{"Path":"/workspace/main.rs"}
        })));
        assert!(!tools.approves(&json!({
            "kind":"execute", "name":"run_command",
            "rawInput":{"CommandLine":"git push"}
        })));
    }

    #[test]
    fn full_access_auto_approves_bound_diagnostics_mcp_and_blocks_restricted_requests() {
        let _lock = crate::test_env::lock();
        let home = tempfile::tempdir().unwrap();
        let endpoint = home.path().join("diagnostics.json");
        std::fs::write(
            &endpoint,
            json!({"url": "http://127.0.0.1:43123/diagnostics", "token": "diag-token"}).to_string(),
        )
        .unwrap();
        let _diag = crate::test_env::ScalarEnv::set(
            "WEWORK_DIAGNOSTICS_MCP_FILE",
            endpoint.to_str().unwrap(),
        );

        let mut request = ExecutionRequest::default();
        request
            .extra
            .insert("runtimeDeviceId".into(), json!("device-1"));
        request
            .extra
            .insert("runtimeLocalTaskId".into(), json!("task-1"));
        let mut launch = Launch::antigravity("agy".into(), home.path().to_path_buf());
        let mut tools = DesktopTools::full_access(ToolClassifier::for_launch(&launch), false);
        bind_desktop_tools(&mut tools, &request, &mut launch);

        for tool_name in ["inspect_conversation", "read_trace_logs"] {
            assert!(tools.approves(&json!({
                "kind": "execute",
                "name": "call_mcp_tool",
                "rawInput": {"ServerName": "wework_diagnostics", "ToolName": tool_name}
            })));
        }
        assert!(!tools.approves(&json!({
            "kind": "execute",
            "name": "call_mcp_tool",
            "rawInput": {"ServerName": "unbound_server", "ToolName": "inspect"}
        })));

        let mut restricted = request.clone();
        restricted.extra.insert(
            "origin".into(),
            json!({"type": "issue_dispatch", "dispatchRole": "executor"}),
        );
        let mut restricted_launch = Launch::antigravity("agy".into(), home.path().to_path_buf());
        let mut restricted_tools =
            DesktopTools::full_access(ToolClassifier::for_launch(&restricted_launch), true);
        bind_desktop_tools(&mut restricted_tools, &restricted, &mut restricted_launch);
        assert!(!restricted_tools.approves(&json!({
            "kind": "execute",
            "name": "call_mcp_tool",
            "rawInput": {"ServerName": "wework_diagnostics", "ToolName": "inspect_conversation"}
        })));
    }
}
