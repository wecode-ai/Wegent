use super::*;
use serde_json::value::{to_raw_value, RawValue};
use std::sync::LazyLock;

struct Catalog {
    tools: &'static [Value],
    names: String,
    result: Box<RawValue>,
}

fn tool_names(tools: &[Value]) -> String {
    tools
        .iter()
        .filter_map(|tool| tool.get("name").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join(",")
}

impl Catalog {
    fn new(tools: &'static [Value]) -> Self {
        #[derive(Serialize)]
        struct ResultBody {
            tools: &'static [Value],
        }
        Self {
            tools,
            names: tool_names(tools),
            result: to_raw_value(&ResultBody { tools }).expect("static MCP tools are JSON"),
        }
    }
}

// Only context-independent catalogs can share an encoded result. The
// authenticated request still determines visibility and supplies the RPC ID.
enum ToolList {
    Shared(&'static Catalog),
    Scoped(Vec<Value>),
}

fn delegated_space_tool(tool: &Value) -> Value {
    let mut scoped = tool.clone();
    if scoped["name"] == "assign_board_item" {
        scoped["description"]=json!("Assign an Issue to an allowed member or agent. Use the assignee IDs returned by get_assignment_candidates.");
        if let Some(properties) = scoped["inputSchema"]["properties"].as_object_mut() {
            properties.remove("with_collaborators");
            properties.remove("assignment_id");
        }
    }
    scoped
}

fn select(context: &SpaceMcpRequestContext) -> ToolList {
    static CONTROL: LazyLock<Catalog> =
        LazyLock::new(|| Catalog::new(crate::workbench_control::tools()));
    static SCOPED_CONTROL: LazyLock<Catalog> =
        LazyLock::new(|| Catalog::new(crate::workbench_control::scoped_connection_event_tools()));
    static PERSONAL_TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
        let mut personal = tools().to_vec();
        personal.push(task_link::DEFINITION.clone());
        personal.push(task_link::UNLINK_DEFINITION.clone());
        let create = personal
            .iter_mut()
            .find(|tool| tool["name"] == "create_board_item")
            .unwrap();
        create["inputSchema"]["properties"]["link_current_task"] = json!({"type":"boolean","default":true,"description":"Automatically link the current personal task, keeping other Issue links. Set false if the user opts out."});
        if let Value::String(description) = &mut create["description"] {
            description.push_str(" Creation links this task by default and retains previous links. Report current_task_link in the success reply without asking. If linking failed, retry only link_current_task, never creation.");
        }
        personal
    });
    static PERSONAL: LazyLock<Catalog> = LazyLock::new(|| Catalog::new(&PERSONAL_TOOLS));
    static SPACE: LazyLock<Catalog> = LazyLock::new(|| Catalog::new(tools()));
    static LIMITED_TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
        tools()
            .iter()
            .filter(|tool| !project_config::handles(tool["name"].as_str().unwrap()))
            .map(delegated_space_tool)
            .collect()
    });
    static LIMITED: LazyLock<Catalog> = LazyLock::new(|| Catalog::new(&LIMITED_TOOLS));
    match context.surface {
        WeworkMcpSurface::StandIn => ToolList::Scoped(stand_in::tools(context)),
        WeworkMcpSurface::Control => {
            if context
                .control
                .as_ref()
                .is_some_and(crate::workbench_control::ControlContext::allows_personal_control)
            {
                ToolList::Shared(&CONTROL)
            } else {
                ToolList::Shared(&SCOPED_CONTROL)
            }
        }
        WeworkMcpSurface::Notifications => ToolList::Scoped(
            tools()
                .iter()
                .filter(|tool| tool["name"] == "send_notification")
                .cloned()
                .collect(),
        ),
        WeworkMcpSurface::ProjectSpace
            if is_role_bound(context.grant()) || feedback::available(context) =>
        {
            ToolList::Scoped(
                LIMITED_TOOLS
                    .iter()
                    .filter(|tool| {
                        if !is_role_bound(context.grant()) {
                            return true;
                        }
                        tool["name"]
                            .as_str()
                            .and_then(board_tool_category)
                            .is_some_and(|category| grant_allows(context.grant(), category))
                    })
                    .cloned()
                    .chain(feedback::available(context).then(|| feedback::tool(context)))
                    .collect(),
            )
        }
        WeworkMcpSurface::ProjectSpace if task_link::allowed(context) => {
            ToolList::Shared(&PERSONAL)
        }
        WeworkMcpSurface::ProjectSpace if project_config::allowed(context) => {
            ToolList::Shared(&SPACE)
        }
        WeworkMcpSurface::ProjectSpace => ToolList::Shared(&LIMITED),
    }
}

pub(crate) fn visible_tools(context: &SpaceMcpRequestContext) -> Vec<Value> {
    match select(context) {
        ToolList::Shared(catalog) => catalog.tools.to_vec(),
        ToolList::Scoped(tools) => tools,
    }
}

pub(super) fn response(id: Value, context: &SpaceMcpRequestContext) -> McpResponse {
    let log = |tools: &[Value], names: &str| {
        write_space_mcp_log(&format!(
            "[wework-space-mcp] stage=tools_list manager_mode={} tool_count={} tools={}",
            is_manager_context(context.grant()),
            tools.len(),
            names,
        ));
        if context
            .stand_in
            .as_ref()
            .is_some_and(|identity| identity.coordinator_batch.is_some())
        {
            write_space_mcp_log(&format!(
                "[wework-space-mcp] stage=coordinator_tool_contracts contracts={}",
                stand_in::tool_contract_diagnostics(tools),
            ));
        }
    };
    match select(context) {
        ToolList::Shared(catalog) => {
            log(catalog.tools, &catalog.names);
            McpResponse::ToolList {
                jsonrpc: "2.0",
                id,
                result: &catalog.result,
            }
        }
        ToolList::Scoped(tools) => {
            log(&tools, &tool_names(&tools));
            let mut result = json!({});
            result["tools"] = Value::Array(tools);
            result_response(id, result)
        }
    }
}
