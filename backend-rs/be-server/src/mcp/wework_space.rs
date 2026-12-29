// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! WeWork Space MCP. Project reads use a fresh session after transport authentication.
mod authorization;
mod batch;
mod catalog;
mod files;
mod notify;
mod reads;
mod spaces;
mod workflow;
mod writes;
use super::{
    protocol::{self, InboundMessage, RpcRequest},
    tools, transport,
};
use crate::config::AuthConfig;
use crate::task_store::TaskStore;
use crate::user_reader::UserByIdReader;
use crate::{
    auth::{self, UserRow},
    background_jobs::{project::AutomationGateway, robot::QueueScan},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use catalog::listing;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_project_coordination::{
    LoopItemReads,
    board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess, has_permission},
    cloud_projects::{
        LOOP_ITEMS_COLUMNS, ProjectListRow, WORKSPACE_ID_COLUMN, response::project_response,
    },
    loop_tasks::{
        item_response::{ProjectFacts, response_values, response_values_many},
        loop_repository::{TaskItemFullRow, visible_item_filter_sql},
    },
};

/// Dependencies shared by the MCP board tool dispatcher.
pub(crate) struct BoardResources {
    pub project: Arc<wegent_project_coordination::ProjectState>,
    pub scan: Arc<QueueScan>,
    pub automation: Arc<AutomationGateway>,
    pub task_store: Arc<dyn TaskStore>,
    pub issue_notices: crate::cloud_projects::issue_creation::delivery::Queue,
    pub frontend_url: String,
}

#[cfg(test)]
fn test_resources(app: &crate::AppState) -> BoardResources {
    crate::startup::routes::board_resources(app, crate::startup::routes::project_state(app))
}

const SERVER: &str = "wegent-wework-space-mcp";
#[brz_http_server::post("/mcp/wework-space/sse",access=public)]
#[allow(clippy::too_many_arguments)]
async fn internal_board_post(
    #[inject(board_resources)] resources: &BoardResources,
    #[header("accept")] accept: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    #[header("x-wework-automation-device")] device: Option<&str>,
    #[header("x-wework-automation-task")] task: Option<&str>,
    body: &[u8],
) -> Response {
    wework_space_sse_post(
        resources,
        accept,
        content_type,
        protocol_version,
        authorization,
        origin,
        device,
        task,
        body,
    )
    .await
}
#[brz_http_server::get("/api/mcp/wework-space/sse", access = public)]
async fn board_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
) -> Response {
    let response = if !transport::accepts_sse(accept) {
        transport::json_response(
            StatusCode::NOT_ACCEPTABLE,
            protocol::server_error_body(
                protocol::INVALID_REQUEST,
                "Not Acceptable: Client must accept text/event-stream",
            ),
        )
    } else if !protocol::protocol_version_supported(protocol_version) {
        transport::unsupported_protocol_version(protocol_version)
    } else {
        transport::sse_stream_response()
    };
    transport::source_cors(response, origin)
}
#[brz_http_server::get("/mcp/wework-space/sse", access = public)]
async fn internal_board_get(
    #[header("accept")] accept: Option<&str>,
    #[header("mcp-protocol-version")] protocol_version: Option<&str>,
    #[header("origin")] origin: Option<&str>,
) -> Response {
    board_get(accept, protocol_version, origin).await
}
#[brz_http_server::post("/api/mcp/wework-space/sse",access=public)]
#[allow(clippy::too_many_arguments)]
async fn wework_space_sse_post(
    #[inject(board_resources)] resources: &BoardResources,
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
            let reply = if request.method == "tools/call" {
                match decode_tool(request.params) {
                    Ok(tool) => {
                        let source = (device.is_some() || task.is_some())
                            .then(|| json!({"device_id":device,"task_id":task}));
                        let result = call_with_source(resources, authorization, tool, source)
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
        "tools/list" => return protocol::success_body(&request.id, listing()),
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
    #[serde(skip)]
    Extended(String, Value),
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
            | "list_board_items"
            | "describe_space_board"
            | "search_space_member_candidates"
    )
}

#[cfg(test)]
fn parse_tool(params: Option<&Value>) -> Result<BoardTool, String> {
    decode_tool(params.cloned())
}
fn decode_tool(params: Option<Value>) -> Result<BoardTool, String> {
    let mut params = params.ok_or("Invalid arguments")?;
    let name = params["name"]
        .as_str()
        .ok_or("Invalid arguments")?
        .to_owned();
    if params["arguments"].is_null() {
        params["arguments"] = json!({});
    }
    if !native_tool(&name) {
        catalog::validate(&name, &params["arguments"])?;
        return Ok(BoardTool::Extended(name, params["arguments"].take()));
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
    device_manager_execution_id: Option<i64>,
    labels: Value,
    subtask_id: Option<i64>,
    automation_source: Option<Value>,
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
            labels: labels.clone(),
            device_manager_execution_id: None,
            task_id: None,
            subtask_id: None,
            automation_source: None,
            board_scope: Some(batch::scope(labels)),
            project: Some(crate::json_compat::python_str(project)),
            executor: authorization::is_executor(labels),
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

async fn caller(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    task_store: &Arc<dyn TaskStore>,
    authorization: Option<&str>,
    manager: bool,
) -> ToolResult<(UserRow, Context)> {
    if let Some(identity) = authorization::identity(auth_config, authorization) {
        let mut context = authorization::resolve(mysql, task_store, &identity, manager).await?;
        context.device_manager_execution_id = identity.device_manager_execution_id;
        context.subtask_id = Some(identity.subtask_id);
        context.task_id = Some(identity.task_id);
        context.member_management_restricted |=
            identity.project_group_execution || identity.device_manager_execution_id.is_some();
        let user: Option<UserRow> = mysql
            .fetch_optional(
                wegent_identity::user_reader::USER_BY_ID_QUERY,
                (identity.user_id,),
            )
            .await
            .map_err(unavailable)?;
        return Ok((user.filter(|u| u.is_active != 0).ok_or(AUTH)?, context));
    }
    let user = auth::get_current_user(auth_config, mysql, authorization)
        .await
        .map_err(|_| AUTH)?;
    Ok((user, Context::default()))
}

async fn access(mysql: &MysqlService, project_id: i64, user_id: i32) -> ToolResult<ProjectAccess> {
    BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role_fresh(project_id, user_id)
        .await
        .map_err(unavailable)?
        .filter(|access| has_permission(&access.role, "Viewer"))
        .ok_or(NOT_FOUND)
}

fn member_error(code: &str, message: &str) -> Value {
    json!({"error":{"code":code,"message":message,"retryable":false}})
}

/// `list_board_items` admits only user or manager callers; Python rejects every
/// executor dispatch through `resolve_space_id(action="list_board_items")`.
fn list_board_items_target(context: &Context, space_id: &str) -> Result<i64, Value> {
    if context.executor {
        return Err(member_error(
            "scope_violation",
            "Dispatch role cannot perform this operation",
        ));
    }
    context
        .project_id(space_id)
        .map_err(|message| json!({"error":message}))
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
    mysql: &MysqlService,
    user_id: i32,
    context: &Context,
    space: &Space,
    query: &str,
) -> ToolResult<Value> {
    let id = match member_project(context, space) {
        Ok(id) => id,
        Err(error) => return Ok(error),
    };
    let permission = BoardSnapshotRepository::new(mysql)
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
    let users = wegent_backend_users::users_search::search_active_users(mysql, user_id, query, 20)
        .await
        .map_err(unavailable)?;
    Ok(json!({"users":users}))
}

/// `app.services.board_tools.members._project_members` for `list_space_members`:
/// the effective human roster, direct and inherited roles, project duties,
/// membership mode and version.
async fn list_members(
    mysql: &MysqlService,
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
    let permission = match access(mysql, id, user_id).await {
        Ok(permission) => permission,
        Err(NOT_FOUND) => return Ok(member_error("not_found", "Target is unavailable")),
        Err(message) => return Err(message),
    };
    let members = wegent_project_coordination::board_snapshot::members::list_project_members(
        mysql,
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

#[cfg(test)]
async fn call(
    state: &Arc<crate::AppState>,
    authorization: Option<&str>,
    tool: BoardTool,
) -> ToolResult<Value> {
    call_with_source(&test_resources(state), authorization, tool, None).await
}

async fn call_with_source(
    resources: &BoardResources,
    authorization: Option<&str>,
    tool: BoardTool,
    source: Option<Value>,
) -> ToolResult<Value> {
    let projects = &resources.project;
    let scan = &resources.scan;
    let manager = matches!(&tool,BoardTool::Extended(name,_) if matches!(name.as_str(),"submit_workflow_plan"|"update_issue_status"));
    let (user, mut context) = caller(
        &projects.mysql,
        &scan.queue.auth,
        &resources.task_store,
        authorization,
        manager,
    )
    .await?;
    context.automation_source = source;
    if let BoardTool::BatchUpdateBoardItems(arguments) = tool {
        return batch::execute(
            scan,
            &projects.user_reader,
            &user,
            &context,
            batch::NAME,
            arguments,
        )
        .await;
    }
    if let BoardTool::BatchAssignBoardItems(arguments) = tool {
        return batch::execute(
            scan,
            &projects.user_reader,
            &user,
            &context,
            batch::ASSIGN_NAME,
            arguments,
        )
        .await;
    }
    if let BoardTool::BatchCreateBoardItems(arguments) = tool {
        return batch::execute(
            scan,
            &projects.user_reader,
            &user,
            &context,
            batch::CREATE_NAME,
            arguments,
        )
        .await;
    }
    let id = match &tool {
        BoardTool::Extended(name, args) => {
            return catalog::execute(resources, user, &context, name, args).await;
        }
        BoardTool::GetBoardOperation(arguments) => {
            return batch::read(scan, &projects.user_reader, &user, &context, arguments).await;
        }
        BoardTool::BatchUpdateBoardItems(_)
        | BoardTool::BatchAssignBoardItems(_)
        | BoardTool::BatchCreateBoardItems(_) => unreachable!(),
        BoardTool::SearchSpaceMemberCandidates { space, query } => {
            return search_members(&projects.mysql, user.id, &context, space, query).await;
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
            let body = json!({"user_id":user_id,"role":role.as_deref().unwrap_or("Developer")});
            return match wegent_project_coordination::cloud_projects::members::invite_member(
                projects, id, user.id, &body,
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
            return list_members(&projects.mysql, user.id, &context, space).await;
        }
        BoardTool::ListBoardItems {
            space_id,
            participating: _,
        } => match list_board_items_target(&context, space_id) {
            Ok(id) => id,
            Err(error) => return Ok(error),
        },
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
    let permission = access(&projects.mysql, id, user.id).await?;
    let sql = format!(
        "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {id} AND loop_items.resource_type IN ('project')"
    );
    let project: ProjectListRow = projects
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(unavailable)?
        .ok_or(NOT_FOUND)?;
    match tool {
        BoardTool::Extended(..)
        | BoardTool::BatchUpdateBoardItems(_)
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
            list(
                &projects.mysql,
                &scan.queue.auth,
                &projects.user_reader,
                &projects.attachment_http,
                &user,
                id,
                participating,
            )
            .await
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

async fn list(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    user_reader: &Arc<dyn UserByIdReader>,
    attachment_http: &brz_http::Client,
    user: &UserRow,
    id: i64,
    participating: bool,
) -> ToolResult<Value> {
    // loop_item_service.list performs its own check after the tool's project lookup.
    let permission = access(mysql, id, user.id).await?;
    let project = &permission.project;
    if matches!(project.task_provider().as_str(), "github" | "gitlab") {
        let context = brz_http_server::Context::current();
        let http = attachment_http.with_context(&context);
        let reads = wegent_project_coordination::ExternalIssueReads {
            mysql,
            attachment_http: &http,
            jwt_key: &auth_config.jwt_key,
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
            let ids: Vec<(String,)> = mysql.fetch_all(sql, ()).await.map_err(unavailable)?;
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
    let rows: Vec<TaskItemFullRow> = mysql.fetch_all(sql, ()).await.map_err(unavailable)?;
    let reads = LoopItemReads {
        mysql,
        user_reader: user_reader.as_ref(),
    };
    let visibility = project.visibility();
    let facts = ProjectFacts {
        number: id,
        visibility: &visibility,
        provider_is_local: project.task_provider() == "local",
        default_issue_security: project.default_issue_security(),
    };
    let items = response_values_many(&reads, &rows, user, &facts, Some(&permission))
        .await
        .map_err(unavailable)?;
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
