// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! WeWork Space MCP. Project reads use a fresh session after transport authentication.
mod batch;
mod legacy;
use super::{
    protocol::{self, InboundMessage, RpcRequest},
    tools::{self, Literal, Param, ParamKind, Tool},
    transport,
};
use crate::{
    auth::{self, UserRow},
    state::AppState,
};
use brz_http_server::{Response, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use wegent_project_coordination::{
    LoopItemReads,
    board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess, has_permission},
    cloud_projects::{
        LOOP_ITEMS_COLUMNS, ProjectListRow, WORKSPACE_ID_COLUMN, response::project_response,
    },
    loop_tasks::{
        item_response::{ProjectFacts, response_values},
        loop_repository::{TaskItemFullRow, visible_item_filter_sql},
    },
};

const SERVER: &str = "wegent-wework-space-mcp";
const TOOLS: &[Tool] = &[
    Tool {
        name: "list_board_items",
        description: "List project Issues (事项), distinct from personal tasks and conversations. Use the current project's space_id for unqualified Issue requests. Identify the project and Issue ID in results; for an empty result, state that the queried project has no matching Issues.",
        params: &[
            Param {
                name: "space_id",
                kind: ParamKind::Str,
                description: "",
                required: false,
                default: Some(Literal::Str("")),
            },
            Param {
                name: "participating",
                kind: ParamKind::Bool,
                description: "",
                required: false,
                default: Some(Literal::Bool(false)),
            },
        ],
        defs: &[],
        generated_docstring: true,
    },
    Tool {
        name: "describe_space_board",
        description: "Describe a project's board configuration, capabilities and limits.",
        params: &[Param {
            name: "space",
            kind: ParamKind::Object,
            description: "Project space reference",
            required: true,
            default: None,
        }],
        defs: &[],
        generated_docstring: true,
    },
    Tool {
        name: "search_space_member_candidates",
        description: "Search active accounts by username or email to invite to this project. Resolve ambiguous matches before adding.",
        params: &[
            Param {
                name: "space",
                kind: ParamKind::Object,
                description: "Project space reference",
                required: true,
                default: None,
            },
            Param {
                name: "query",
                kind: ParamKind::Str,
                description: "",
                required: true,
                default: None,
            },
        ],
        defs: &[],
        generated_docstring: true,
    },
];

#[brz_http_server::post("/api/mcp/wework-space/sse",access=public)]
#[allow(clippy::too_many_arguments)]
async fn wework_space_sse_post(
    #[inject(state)] state: &AppState,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    #[header("x-wework-automation-device")] device: Option<&str>,
    #[header("x-wework-automation-task")] task: Option<&str>,
    body: &[u8],
) -> Response {
    let response = match transport::prepare_message(accept, content_type, protocol_version, body) {
        Ok(InboundMessage::Request(request)) => {
            if legacy::handles(&request)
                && std::env::var("WEGENT_RS_PYTHON_FALLBACK_ENABLED").as_deref() != Ok("false")
            {
                let response = legacy::forward(
                    body,
                    [
                        ("authorization", authorization),
                        ("mcp-protocol-version", protocol_version),
                        ("x-wework-automation-device", device),
                        ("x-wework-automation-task", task),
                        ("origin", origin),
                    ],
                )
                .await;
                return transport::source_cors(response, origin);
            }
            let reply = if request.method == "tools/call" {
                match parse_tool(request.params.as_ref()) {
                    Ok(tool) => {
                        let result = call(state, authorization, tool)
                            .await
                            .unwrap_or_else(|message| json!({"error":message}));
                        protocol::success_body(&request.id, &text(result))
                    }
                    Err(message) => {
                        protocol::error_body(&request.id, protocol::INVALID_PARAMS, &message)
                    }
                }
            } else {
                dispatch(&request)
            };
            transport::json_response(StatusCode::OK, reply)
        }
        Ok(InboundMessage::NoReply) => transport::empty_json_response(StatusCode::ACCEPTED),
        Err(response) => response,
    };
    transport::source_cors(response, origin)
}

fn dispatch(request: &RpcRequest) -> String {
    let result = match request.method.as_str() {
        "initialize" => transport::initialize_result(SERVER, request.params.as_ref()),
        "ping" => json!({}),
        "prompts/list" => json!({"prompts":[]}),
        "resources/list" => json!({"resources":[]}),
        "resources/templates/list" => json!({"resourceTemplates":[]}),
        "tools/list" => batch::listing(),
        _ => {
            return protocol::error_body(
                &request.id,
                protocol::METHOD_NOT_FOUND,
                "Method not found",
            );
        }
    };
    protocol::success_body(&request.id, &result)
}

fn text(value: Value) -> Value {
    tools::text_result(crate::json_compat::python_json_value_no_ascii(&value))
}

#[derive(Deserialize, serde::Serialize)]
struct Space {
    project_store: String,
    space_id: String,
}
#[derive(Deserialize)]
#[serde(tag = "name", content = "arguments", rename_all = "snake_case")]
enum BoardTool {
    GetBoardOperation(Value),
    BatchUpdateBoardItems(Value),
    BatchAssignBoardItems(Value),
    BatchCreateBoardItems(Value),
    ListBoardItems {
        #[serde(default)]
        space_id: String,
        #[serde(default)]
        participating: bool,
    },
    DescribeSpaceBoard {
        space: Space,
    },
    SearchSpaceMemberCandidates {
        space: Space,
        query: String,
    },
    AddSpaceMember {
        space: Space,
        user_id: i32,
        #[serde(default)]
        role: Option<String>,
    },
    ListSpaceMembers {
        space: Space,
    },
}

/// `app.services.board_tools.members.TOOLS`: the member-management surface.
const ADD_SPACE_MEMBER: &str = "add_space_member";
const LIST_SPACE_MEMBERS: &str = "list_space_members";

fn native_tool(name: &str) -> bool {
    matches!(
        name,
        batch::READ
            | batch::NAME
            | batch::ASSIGN_NAME
            | batch::CREATE_NAME
            | LIST_SPACE_MEMBERS
            | ADD_SPACE_MEMBER
    ) || TOOLS.iter().any(|t| t.name == name)
}

fn parse_tool(params: Option<&Value>) -> Result<BoardTool, String> {
    let params = params.ok_or("Invalid arguments")?;
    let name = params["name"].as_str().ok_or("Invalid arguments")?;
    if !native_tool(name) {
        return Err(format!("Unknown tool: {name}"));
    }
    let mut params = params.clone();
    if params["arguments"].is_null() {
        params["arguments"] = json!({});
    }
    serde_json::from_value(params).map_err(|_| format!("Invalid arguments for tool: {name}"))
}

type ToolResult<T> = Result<T, &'static str>;
fn unavailable<T>(_: T) -> &'static str {
    "Board data unavailable"
}
const AUTH: &str = "Authentication required";
const NOT_FOUND: &str = "Project not found";

#[derive(Default)]
struct Context {
    task_id: Option<i64>,
    board_scope: Option<Value>,
    project: Option<String>,
    executor: bool,
    member_management_restricted: bool,
}
impl Context {
    fn from_labels(labels: &Value) -> Self {
        let project = &labels["weworkSpaceProjectId"];
        let project_group = labels["source"] == "project_automation"
            && labels["projectGroupExecution"]
                .as_bool()
                .unwrap_or_else(|| {
                    labels["dispatchRole"] == "executor"
                        || !labels["projectAutomationManagerSubtaskId"].is_null()
                });
        if labels["source"] != "project_automation"
            || !crate::json_compat::python_truthy(project)
            || !crate::json_compat::python_truthy(&labels["weworkSpaceTaskId"])
        {
            return Self {
                member_management_restricted: project_group,
                ..Self::default()
            };
        }
        Self {
            task_id: None,
            board_scope: Some(batch::scope(labels)),
            project: Some(crate::json_compat::python_str(project)),
            executor: labels["dispatchRole"] == "executor",
            member_management_restricted: project_group
                || crate::json_compat::python_truthy(&labels["dispatchRole"]),
        }
    }
    fn project_id(&self, requested: &str) -> ToolResult<i64> {
        let id = match self.project.as_deref() {
            Some(id) if !requested.is_empty() && id != requested => {
                return Err("Space does not match the authenticated board task");
            }
            Some(id) => id,
            None if requested.is_empty() => return Err("space_id is required"),
            None => requested,
        };
        id.parse().map_err(|_| NOT_FOUND)
    }
}

async fn caller(state: &AppState, authorization: Option<&str>) -> ToolResult<(UserRow, Context)> {
    if let Some(identity) = wegent_identity::task_token::verify(&state.auth, authorization) {
        let task = state
            .task_store
            .get_task(identity.task_id)
            .await
            .map_err(unavailable)?
            .ok_or(AUTH)?;
        let column = crate::task_store::task_column_index("json").ok_or(AUTH)?;
        let document: brz_mysql::Json<Value> = task.get_at(column).map_err(unavailable)?;
        let mut context = Context::from_labels(&document.0["metadata"]["labels"]);
        context.task_id = Some(identity.task_id);
        context.member_management_restricted |= identity.project_group_execution;
        let user: Option<UserRow> = state
            .mysql
            .fetch_optional(
                wegent_identity::user_reader::USER_BY_ID_QUERY,
                (identity.user_id,),
            )
            .await
            .map_err(unavailable)?;
        return Ok((user.filter(|u| u.is_active != 0).ok_or(AUTH)?, context));
    }
    let user = auth::get_current_user(&state.auth, &state.mysql, authorization)
        .await
        .map_err(|_| AUTH)?;
    Ok((user, Context::default()))
}

async fn access(state: &AppState, project_id: i64, user_id: i32) -> ToolResult<ProjectAccess> {
    BoardSnapshotRepository::new(&state.mysql)
        .require_cloud_project_role_fresh(project_id, user_id)
        .await
        .map_err(unavailable)?
        .filter(|access| has_permission(&access.role, "Viewer"))
        .ok_or(NOT_FOUND)
}

fn member_error(code: &str, message: &str) -> Value {
    json!({"error":{"code":code,"message":message,"retryable":false}})
}

fn member_project(context: &Context, space: &Space) -> Result<i64, Value> {
    if context.member_management_restricted {
        return Err(member_error(
            "scope_violation",
            "Issue dispatch does not grant project member management",
        ));
    }
    if space.project_store != "backend" {
        return Err(member_error(
            "unsupported_operation",
            "Local projects do not support shared project members",
        ));
    }
    let id = match context.project_id(&space.space_id) {
        Ok(id) => id,
        Err(NOT_FOUND) => {
            return Err(member_error(
                "invalid_request",
                "Backend space_id must be an integer",
            ));
        }
        Err(message) => return Err(json!({"error":message})),
    };
    Ok(id)
}

async fn search_members(
    state: &AppState,
    user_id: i32,
    context: &Context,
    space: &Space,
    query: &str,
) -> ToolResult<Value> {
    let id = match member_project(context, space) {
        Ok(id) => id,
        Err(error) => return Ok(error),
    };
    let permission = BoardSnapshotRepository::new(&state.mysql)
        .require_cloud_project_role_fresh(id, user_id)
        .await
        .map_err(unavailable)?;
    let Some(permission) = permission else {
        return Ok(member_error("not_found", "Target is unavailable"));
    };
    if !has_permission(&permission.role, "Maintainer") {
        return Ok(member_error("permission_denied", "Insufficient permission"));
    }
    let query = query.trim();
    if query.is_empty() {
        return Ok(member_error(
            "invalid_request",
            "A username or email query is required",
        ));
    }
    let users =
        wegent_backend_users::users_search::search_active_users(&state.mysql, user_id, query, 20)
            .await
            .map_err(unavailable)?;
    Ok(json!({"users":users}))
}

/// `app.services.board_tools.members._project_members` for `list_space_members`:
/// the effective human roster, direct and inherited roles, project duties,
/// membership mode and version.
async fn list_members(
    state: &AppState,
    user_id: i32,
    context: &Context,
    space: &Space,
) -> ToolResult<Value> {
    let id = match member_project(context, space) {
        Ok(id) => id,
        Err(error) => return Ok(error),
    };
    // `require_cloud_project_role(db, project_id, actor)` answers 404 for a
    // missing project and 403 below Viewer; the MCP handler renders both as the
    // same `not_found` failure.
    let permission = match access(state, id, user_id).await {
        Ok(permission) => permission,
        Err(NOT_FOUND) => return Ok(member_error("not_found", "Target is unavailable")),
        Err(message) => return Err(message),
    };
    let members = wegent_project_coordination::board_snapshot::members::list_project_members(
        &state.mysql,
        &permission.project,
        id,
        permission.workspace_id,
        user_id,
    )
    .await
    .map_err(unavailable)?;
    Ok(json!({
        "members": members,
        "membership_mode": permission.project.membership_mode(),
        "version": permission.project.version,
    }))
}

async fn call(state: &AppState, authorization: Option<&str>, tool: BoardTool) -> ToolResult<Value> {
    let (user, context) = caller(state, authorization).await?;
    if let BoardTool::BatchUpdateBoardItems(arguments) = tool {
        return batch::execute(state, &user, &context, batch::NAME, arguments).await;
    }
    if let BoardTool::BatchAssignBoardItems(arguments) = tool {
        return batch::execute(state, &user, &context, batch::ASSIGN_NAME, arguments).await;
    }
    if let BoardTool::BatchCreateBoardItems(arguments) = tool {
        return batch::execute(state, &user, &context, batch::CREATE_NAME, arguments).await;
    }
    let id = match &tool {
        BoardTool::GetBoardOperation(arguments) => {
            return batch::read(state, &user, &context, arguments).await;
        }
        BoardTool::BatchUpdateBoardItems(_)
        | BoardTool::BatchAssignBoardItems(_)
        | BoardTool::BatchCreateBoardItems(_) => unreachable!(),
        BoardTool::SearchSpaceMemberCandidates { space, query } => {
            return search_members(state, user.id, &context, space, query).await;
        }
        BoardTool::AddSpaceMember {
            space,
            user_id,
            role,
        } => {
            let id = match member_project(&context, space) {
                Ok(id) => id,
                Err(error) => return Ok(error),
            };
            let project = state
                .project_service
                .get()
                .and_then(std::sync::Weak::upgrade)
                .ok_or("Board data unavailable")?;
            let body = json!({"user_id":user_id,"role":role.as_deref().unwrap_or("Developer")});
            return match wegent_project_coordination::cloud_projects::members::invite_member(
                &project, id, user.id, &body,
            )
            .await
            {
                Ok(view) => serde_json::to_value(view).map_err(unavailable),
                Err(e) => Ok(match e.status() {
                    StatusCode::FORBIDDEN => {
                        member_error("permission_denied", "Insufficient permission")
                    }
                    StatusCode::NOT_FOUND => member_error("not_found", "Target is unavailable"),
                    status if status.is_client_error() => {
                        member_error("invalid_request", "Invalid member or role")
                    }
                    _ => return Err("Board data unavailable"),
                }),
            };
        }
        BoardTool::ListSpaceMembers { space } => {
            return list_members(state, user.id, &context, space).await;
        }
        BoardTool::ListBoardItems {
            space_id,
            participating,
        } => {
            if context.executor && *participating {
                return Err("Executor cannot enumerate participating Issues");
            }
            context.project_id(space_id)?
        }
        BoardTool::DescribeSpaceBoard { space } => {
            if space.project_store != "backend" {
                return Err("This MCP server cannot access local devices");
            }
            if context.executor {
                return Err("Executor cannot call management or discovery tools");
            }
            context.project_id(&space.space_id)?
        }
    };
    let permission = access(state, id, user.id).await?;
    let sql = format!(
        "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {id} AND loop_items.resource_type IN ('project')"
    );
    let project: ProjectListRow = state
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(unavailable)?
        .ok_or(NOT_FOUND)?;
    match tool {
        BoardTool::BatchUpdateBoardItems(_)
        | BoardTool::GetBoardOperation(_)
        | BoardTool::BatchAssignBoardItems(_)
        | BoardTool::BatchCreateBoardItems(_)
        | BoardTool::SearchSpaceMemberCandidates { .. }
        | BoardTool::AddSpaceMember { .. }
        | BoardTool::ListSpaceMembers { .. } => {
            unreachable!("batch and member tools return before project lookup")
        }
        BoardTool::DescribeSpaceBoard { space } => {
            let view = project_response(
                &project,
                user.id,
                &user.user_name,
                &permission.role,
                None,
                None,
            );
            let mut body = serde_json::to_value(view).map_err(unavailable)?;
            Ok(describe(
                space,
                &permission.project.task_provider(),
                body["board_config"].take(),
            ))
        }
        BoardTool::ListBoardItems { participating, .. } => {
            list(state, &user, id, participating).await
        }
    }
}

fn describe(space: Space, provider: &str, board: Value) -> Value {
    let internal = !matches!(provider, "github" | "gitlab");
    json!({"space":space,"task_provider":provider,"board_config":board,"status_categories":null,
        "capabilities":{"read":true,"history":internal,"conditional_write":internal,"idempotent_write":internal,"structured_mentions":internal,"archive_filter":false},
        "limits":{"read_batch":100,"write_batch":50,"items_page":200,"comments_page":500}})
}

fn participation_filter(user_id: i32) -> String {
    format!(
        " AND loop_items.id IN (SELECT loop_items.loop_item_id \nFROM loop_items \nWHERE loop_items.user_id = {user_id} AND loop_items.resource_type IN ('collaborator'))"
    )
}

fn items_sql(
    project_id: i64,
    user_id: i32,
    role: &str,
    security: &str,
    participating: bool,
) -> String {
    let live = wegent_project_coordination::project_store::scheduled::LIVE;
    let mut sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.cloud_project_id = '{project_id}' AND {live}"
    );
    if !has_permission(role, "Maintainer") {
        sql.push_str(&visible_item_filter_sql(user_id, security));
    }
    if participating {
        sql.push_str(&participation_filter(user_id));
    }
    sql.push_str(" AND loop_items.resource_type IN ('task') ORDER BY loop_items.sort_order, loop_items.updated_at DESC, loop_items.id");
    sql
}

async fn list(state: &AppState, user: &UserRow, id: i64, participating: bool) -> ToolResult<Value> {
    // loop_item_service.list performs its own check after the tool's project lookup.
    let permission = access(state, id, user.id).await?;
    let project = &permission.project;
    if matches!(project.task_provider().as_str(), "github" | "gitlab") {
        let context = brz_http_server::Context::current();
        let http = state.attachment_http.with_context(&context);
        let reads = wegent_project_coordination::ExternalIssueReads {
            mysql: &state.mysql,
            attachment_http: &http,
            jwt_key: &state.auth.jwt_key,
        };
        let mut items = wegent_project_coordination::loop_item_pages::list_external_items(
            &reads,
            project,
            &permission.role,
            user.id,
            &user.user_name,
            None,
            None,
        )
        .await
        .map_err(unavailable)?;
        if participating {
            let live = wegent_project_coordination::project_store::scheduled::LIVE;
            let filter = participation_filter(user.id);
            let sql = format!(
                "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE loop_items.cloud_project_id = '{id}' AND {live}{filter} AND loop_items.resource_type IN ('task')"
            );
            let ids: Vec<(String,)> = state.mysql.fetch_all(sql, ()).await.map_err(unavailable)?;
            let ids: std::collections::BTreeSet<_> = ids.into_iter().map(|(id,)| id).collect();
            items.retain(|item| ids.contains(&item.id));
        }
        return Ok(list_result(items, participating));
    }
    let sql = items_sql(
        id,
        user.id,
        &permission.role,
        project.default_issue_security(),
        participating,
    );
    let rows: Vec<TaskItemFullRow> = state.mysql.fetch_all(sql, ()).await.map_err(unavailable)?;
    let reads = LoopItemReads {
        mysql: &state.mysql,
        user_reader: state.user_reader.as_ref(),
    };
    let visibility = project.visibility();
    let facts = ProjectFacts {
        number: id,
        visibility: &visibility,
        provider_is_local: project.task_provider() == "local",
        default_issue_security: project.default_issue_security(),
    };
    let mut items = Vec::with_capacity(rows.len());
    for item in rows {
        items.push(
            response_values(&reads, &item, user, &facts, None)
                .await
                .map_err(unavailable)?,
        );
    }
    Ok(list_result(items, participating))
}

fn list_result(
    items: Vec<wegent_project_coordination::loop_tasks::item_response::LoopItemResponse>,
    participating: bool,
) -> Value {
    if participating {
        json!({"items":items,"participation":"mine"})
    } else {
        json!(items)
    }
}

#[cfg(test)]
mod tests;
