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

// Only the two context-independent catalogs can share an encoded result. The
// authenticated request still determines visibility and supplies the RPC ID.
enum ToolList {
    Shared(&'static Catalog),
    Scoped(Vec<Value>),
}

fn select(context: &SpaceMcpRequestContext) -> ToolList {
    static CONTROL: LazyLock<Catalog> =
        LazyLock::new(|| Catalog::new(crate::workbench_control::tools()));
    static SPACE: LazyLock<Catalog> = LazyLock::new(|| Catalog::new(tools()));
    match context.surface {
        WeworkMcpSurface::StandIn => ToolList::Scoped(stand_in::tools(context)),
        WeworkMcpSurface::Control => ToolList::Shared(&CONTROL),
        WeworkMcpSurface::Notifications => ToolList::Scoped(
            tools()
                .iter()
                .filter(|tool| tool["name"] == "send_notification")
                .cloned()
                .collect(),
        ),
        WeworkMcpSurface::ProjectSpace if is_role_bound(context.grant()) => ToolList::Scoped(
            tools()
                .iter()
                .filter(|tool| {
                    tool["name"]
                        .as_str()
                        .and_then(board_tool_category)
                        .is_some_and(|category| grant_allows(context.grant(), category))
                })
                .cloned()
                .collect(),
        ),
        WeworkMcpSurface::ProjectSpace => ToolList::Shared(&SPACE),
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
