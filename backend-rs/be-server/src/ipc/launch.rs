// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The private caller supplies the authorized principal and committed turn.
//! The supervisor owns dispatch after the caller enriches the committed turn.
use super::{Deserialize, Serialize, StatusCode};
use crate::erp_provider::ErpProvider;
use crate::http_compat::FastApiError;
use crate::permissions::EntityResolvers;
use crate::responses::create::{request, subtask_bot, team_member_context};
use crate::responses::dispatch::DispatchResources;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::Value;
use std::sync::Arc;
use wegent_protocol::dispatch::ExecutionRequest;

#[derive(Deserialize)]
struct Owner {
    user_id: i64,
}

#[derive(Deserialize, Serialize)]
struct TaskId {
    task_id: i64,
}

#[brz_http_server::post("/uds/tasks/reserve", group = ipc, access = public)]
async fn reserve(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Owner,
) -> Result<TaskId, FastApiError> {
    let task_id =
        wegent_task_mutations::reserve_placeholder(mysql, task_store.as_ref(), input.user_id)
            .await?;
    Ok(TaskId { task_id })
}

#[derive(Deserialize)]
struct Cancel {
    user_id: i64,
    task_id: i64,
}

#[brz_http_server::post("/uds/tasks/cancel", group = ipc, access = public)]
async fn cancel(
    #[inject(task_mutations)] mutations: &wegent_task_mutations::TaskMutationsState,
    input: Cancel,
) -> Result<TaskId, FastApiError> {
    wegent_task_mutations::cancel_task(mutations, input.user_id, input.task_id).await?;
    Ok(TaskId {
        task_id: input.task_id,
    })
}

#[derive(Deserialize)]
struct Turn {
    user_id: i64,
    team_id: i64,
    task_id: i64,
    task_json: Value,
    assistant_subtask_id: i64,
    user_subtask_id: i64,
    message_id: i64,
    bot_ids: Vec<i64>,
    message: String,
    request_id: String,
    executor_name: String,
    executor_namespace: String,
    project_id: i64,
    web_runtime_guidance: bool,
}

#[brz_http_server::post("/uds/tasks/execution-request", group = ipc, access = public)]
async fn execution_request(
    #[inject(execution_requests)] state: &wegent_execution_request::RequestServices,
    turn: Turn,
) -> Result<ExecutionRequest, FastApiError> {
    use wegent_execution_preparation::{
        dependency, kind_reload::KindEntityRow, resolution::KindRow,
    };
    let unavailable =
        || FastApiError::detail(StatusCode::NOT_FOUND, "Execution resource unavailable");
    if !state
        .task_store
        .task_owner_matches(turn.task_id, turn.user_id)
        .await
        .map_err(dependency)?
    {
        return Err(unavailable());
    }
    let team: KindEntityRow = crate::request_sql::fetch_optional_as(
        &mut &state.mysql,
        crate::request_sql::RouteKey::None,
        &crate::task_store_statements::kind_by_id_flat_statement(),
        vec![crate::sql_support::StatementArg::Int(turn.team_id)],
    )
    .await
    .map_err(dependency)?
    .ok_or_else(unavailable)?;
    let team: KindRow = team.into();
    prepare_turn(state, turn, &team, false).await
}

async fn prepare_turn(
    state: &wegent_execution_request::RequestServices,
    turn: Turn,
    team: &wegent_execution_preparation::resolution::KindRow,
    scheduled: bool,
) -> Result<ExecutionRequest, FastApiError> {
    use wegent_execution_preparation::dependency;
    let unavailable =
        || FastApiError::detail(StatusCode::NOT_FOUND, "Execution resource unavailable");
    let user = crate::user_reader::user_entity_by_id(&state.mysql, turn.user_id)
        .await
        .map_err(dependency)?
        .ok_or_else(unavailable)?;
    let bot = subtask_bot::bot_by_id(&state.mysql, turn.bot_ids.first().copied())
        .await
        .map_err(dependency)?
        .ok_or_else(unavailable)?;
    let (role, prompt) =
        team_member_context(&team.json.0, &turn.task_json, &bot.name, &bot.namespace);
    let input = request::BuildExecutionRequestInput {
        user_id: turn.user_id,
        task_owner_user_id: turn.user_id,
        user_name: &user.user_name,
        user_git_info: &user.git_info,
        user_preferences: Some(&user.preferences),
        task_id: turn.task_id,
        assistant_subtask_id: turn.assistant_subtask_id,
        user_subtask_id: turn.user_subtask_id,
        team,
        bot: &bot,
        bot_role: &role,
        team_member_prompt: prompt.as_deref(),
        bot_ids: &turn.bot_ids,
        message: &turn.message,
        reasoning: None,
        enable_tools: true,
        enable_web_search: false,
        enable_deep_thinking: true,
        task_json: &turn.task_json,
        request_id: &turn.request_id,
        message_id: turn.message_id,
        is_group_chat: false,
        task_project_id: turn.project_id,
        executor_name: &turn.executor_name,
        executor_namespace: &turn.executor_namespace,
        executor_deleted: false,
        new_session: true,
        allow_new_session_fallback: false,
        knowledge_base_refs: &[],
        knowledge_base_names: &[],
        web_runtime_guidance: turn.web_runtime_guidance,
        subtask_bot_resolved: true,
        attachment_ids: &[],
    };
    if scheduled {
        request::prepare_reserved_turn(state, &input).await
    } else {
        request::prepare_chat_turn(state, &input).await
    }
}

/// Scheduled sessions compile every participating Bot and use the normal
/// executor callback and start event, without returning credentials over IPC.
pub(super) async fn dispatch_reserved(
    state: &Arc<DispatchResources>,
    team: &wegent_execution_preparation::resolution::KindRow,
    user_id: i64,
    setup: crate::responses::create::session::ChatSessionSetup,
    bot_ids: Vec<i64>,
    message: String,
    git_url: &str,
) -> Result<(), FastApiError> {
    let task_id = setup.task_id;
    let subtask_id = setup.assistant_subtask_id;
    let turn = Turn {
        user_id,
        team_id: team.id,
        task_id,
        task_json: setup.task_json,
        assistant_subtask_id: subtask_id,
        user_subtask_id: setup.user_subtask_id,
        message_id: setup.assistant_message_id,
        bot_ids,
        message,
        request_id: crate::socketio_emit::uuid4_hex(),
        executor_name: setup.assistant_executor_name,
        executor_namespace: setup.assistant_executor_namespace,
        project_id: setup.workspace_project_id,
        web_runtime_guidance: false,
    };
    let prepared = prepare_turn(&state.requests, turn, team, true)
        .await
        .and_then(|request| {
            if request.git_url.as_deref() != Some(git_url) {
                return Err(FastApiError::internal());
            }
            Ok(request)
        });
    crate::responses::create::seam::dispatch_scheduled_executor(
        state, prepared, task_id, subtask_id,
    )
    .await
}

#[derive(Deserialize)]
struct Ids {
    ids: Vec<i64>,
}

#[brz_http_server::post("/uds/tasks/states", group = ipc, access = public)]
async fn states(
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Ids,
) -> super::ApiResult<super::BTreeMap<i64, String>> {
    use wegent_task_store::projection::task_column;
    if input.ids.len() > 500 {
        return Err(super::ApiError::bad_request("maximum 500 tasks"));
    }
    let mut result = super::BTreeMap::new();
    for row in task_store
        .list_tasks_by_ids(&input.ids)
        .await
        .map_err(super::db_error)?
    {
        let id = task_column::<i64>(&row, "id").ok_or_else(|| {
            super::ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "missing task id")
        })?;
        let doc = task_column::<brz_mysql::Json<Value>>(&row, "json").ok_or_else(|| {
            super::ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "missing task document")
        })?;
        result.insert(
            id,
            doc.0["status"]["status"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        );
    }
    Ok(result)
}

#[derive(Serialize)]
struct Assistant {
    id: i64,
    status: String,
    updated_at: chrono::NaiveDateTime,
    error_message: Option<String>,
    result: Option<Value>,
}

#[brz_http_server::post("/uds/tasks/assistants", group = ipc, access = public)]
async fn assistants(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: Ids,
) -> super::ApiResult<Vec<Assistant>> {
    if input.ids.len() > 500 {
        return Err(super::ApiError::bad_request("maximum 500 subtasks"));
    }
    type Row = (
        i64,
        String,
        chrono::NaiveDateTime,
        Option<String>,
        Option<brz_mysql::Json<Value>>,
    );
    let mut result = Vec::new();
    for (table, ids) in task_store
        .conversation_tables(&input.ids)
        .await
        .map_err(super::db_error)?
    {
        let marks = vec!["?"; ids.len()].join(",");
        let sql = format!(
            "SELECT id,status,updated_at,error_message,result FROM {table} WHERE role='ASSISTANT' AND id IN ({marks})"
        );
        let rows: Vec<Row> = mysql.fetch_all(sql, ids).await.map_err(super::db_error)?;
        result.extend(
            rows.into_iter().map(
                |(id, status, updated_at, error_message, result)| Assistant {
                    id,
                    status,
                    updated_at,
                    error_message,
                    result: result.map(|json| json.0).filter(Value::is_object),
                },
            ),
        );
    }
    Ok(result)
}

#[derive(Deserialize)]
struct Start {
    execution_id: i64,
}

#[derive(Serialize)]
struct Started {
    changed: bool,
}

#[brz_http_server::post("/uds/subscriptions/start", group = ipc, access = public)]
async fn start(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    input: Start,
) -> Result<Started, FastApiError> {
    let changed = crate::background_jobs::subscription::state::transition(
        mysql,
        redis.as_ref(),
        input.execution_id,
        "RUNNING",
        None,
        None,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error,"subscription transition failed");
        FastApiError::internal()
    })?;
    Ok(Started { changed })
}

#[derive(Deserialize)]
struct NewSession {
    artifact_id: String,
    attempt: i64,
    document_ids: Vec<i64>,
    user_id: i64,
    user_name: String,
    team_id: i64,
    team_name: String,
    team_namespace: String,
    task_name: String,
    title: String,
    message: String,
    knowledge_base_id: i64,
    source: String,
    client_origin: String,
}

#[derive(Serialize)]
struct Created {
    task_json: Value,
    message_id: i64,
    bot_ids: Vec<i64>,
    executor_name: String,
    executor_namespace: String,
    task_id: i64,
    assistant_subtask_id: i64,
    user_subtask_id: i64,
}

/// One writer transaction for the named task, workspace and first turn.
/// A lost response must never trigger a second creation from the caller.
#[brz_http_server::post("/uds/tasks/knowledge-session", group = ipc, access = public)]
async fn knowledge_session(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    input: NewSession,
) -> Result<Created, FastApiError> {
    use crate::responses::create::{publish_inserted_assistant_subtask_metrics, session};
    use crate::task_creation::{TaskCrdInput, WorkspaceRepository};
    use crate::transaction_outcome::{self, Completion};
    use wegent_execution_knowledge::{kb_context_creation, knowledge::AclContextSource};
    use wegent_execution_preparation::{dependency, resolution};

    let owner_user_id = i32::try_from(input.user_id)
        .map_err(|_| FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid user id"))?;
    if input.task_name.is_empty() || input.task_name.len() > 255 || input.knowledge_base_id <= 0 {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid knowledge session",
        ));
    }
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        mysql,
        redis.as_ref(),
        erp.as_ref(),
        resolvers,
    );
    let team = resolution::resolve_team(
        &cache,
        input.user_id,
        &input.team_namespace,
        &input.team_name,
    )
    .await
    .map_err(dependency)?
    .filter(|team| team.id == input.team_id && team.is_active == 1)
    .ok_or_else(|| FastApiError::detail(StatusCode::FORBIDDEN, "Team unavailable"))?;
    let bots = resolution::resolve_team_bots(&cache, team.user_id, &team.json.0)
        .await
        .map_err(dependency)?;
    if bots.bot_ids.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "No valid bots found in team",
        ));
    }
    let times = session::InitialSession::new(true)
        .await
        .map_err(|_| FastApiError::internal())?;
    let acl = AclContextSource::new(mysql, resolvers, redis.as_ref());
    let refs = kb_context_creation::build_initial_task_knowledge_base_refs(
        &acl,
        (input.user_id, &input.user_name),
        Some(input.knowledge_base_id),
        &times.crd_created,
    )
    .await?;
    if refs.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "Knowledge base unavailable",
        ));
    }
    let setup_input = session::SetupChatSessionInput {
        user_id: input.user_id,
        owner_user_id,
        continuation: None,
        pipeline: team.json.0["spec"]["collaborationModel"] == "pipeline",
        history_window: None,
        deferred_history_limit: None,
        form_lock: None,
        team_id: team.id,
        bot_ids: &bots.bot_ids,
        create_assistant: true,
        model_override_type: None,
        model_options: None,
        input_text: &input.message,
        user_result: None,
        additional_skills: &[],
        crd: TaskCrdInput {
            task_id: 0,
            team_name: &team.name,
            team_namespace: &team.namespace,
            team_user_id: team.user_id,
            message: &input.message,
            title: Some(&input.title),
            task_type: Some("knowledge"),
            source: &input.source,
            project_id: 0,
            api_key_name: None,
            model_id: None,
            force_override_bot_model: false,
            is_group_chat: false,
            is_api_call: false,
            auto_delete_executor: None,
            omit_mcp_binary_output: false,
            device_id: None,
            knowledge_base_refs: &refs,
            git_workspace: false,
            created_at: &times.crd_created,
            updated_at: &times.crd_updated,
        },
        repository: WorkspaceRepository {
            git_url: "",
            git_repo: "",
            git_repo_id: 0,
            git_domain: "",
            branch_name: "",
        },
        client_origin: &input.client_origin,
        project_id: 0,
        created_at: &times.created,
        updated_at: &times.updated,
        completed_at: &times.user_completed,
    };
    use brz_mysql::MysqlTransaction;
    if input.source != "knowledge_artifact"
        || input.attempt < 1
        || input.artifact_id.is_empty()
        || input.task_name != format!("knowledge-artifact-{}-{}", input.artifact_id, input.attempt)
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid artifact identity",
        ));
    }
    let ids = &input.document_ids;
    let available =
        crate::knowledge_artifacts::available_documents(mysql, input.knowledge_base_id, ids)
            .await?;
    if ids.is_empty()
        || available.len() != ids.len()
        || ids.iter().any(|id| *id <= 0 || !available.contains(id))
    {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "Selected document scope changed",
        ));
    }
    let context_name = format!("Selected Documents ({} files)", ids.len());
    let data = serde_json::json!({"knowledge_base_id":input.knowledge_base_id,"document_ids":ids})
        .to_string();
    let attempt = input.attempt.to_string();
    let labels = [
        ("artifactId", input.artifact_id.as_str()),
        ("artifactAttempt", attempt.as_str()),
    ];
    let mut writes = times.writes();
    writes.labels = &labels;
    writes.task_name = Some(&input.task_name);
    let setup = transaction_outcome::run(
        mysql,
        async |tx| {
            let setup = session::setup_with_writes(task_store.as_ref(), tx, &setup_input, &writes).await?;
            tx.execute("INSERT INTO subtask_contexts (subtask_id,user_id,context_type,name,status,error_message,binary_data,image_base64,extracted_text,text_length,type_data,created_at,updated_at) VALUES (?,?,'selected_documents',?,'ready','',X'','','',0,?,now(),now())",
                (setup.user_subtask_id,input.user_id,context_name.as_str(),data.as_str())).await.map_err(dependency)?;
            Ok(Completion::Commit(setup))
        },
        FastApiError::internal,
    )
    .await?;
    publish_inserted_assistant_subtask_metrics(
        redis.as_ref(),
        task_store,
        setup.task_id,
        setup.assistant_subtask_id,
        setup.assistant_created_at,
    )
    .await;
    Ok(Created {
        task_json: setup.task_json,
        bot_ids: bots.bot_ids,
        message_id: setup.assistant_message_id,
        executor_name: setup.assistant_executor_name,
        executor_namespace: setup.assistant_executor_namespace,
        task_id: setup.task_id,
        assistant_subtask_id: setup.assistant_subtask_id,
        user_subtask_id: setup.user_subtask_id,
    })
}

fn selection_matches(scopes: &[Value], selection: &Value) -> bool {
    let Some(kb) = selection["knowledge_base_id"].as_i64().filter(|id| *id > 0) else {
        return false;
    };
    let Some(ids) = selection["document_ids"]
        .as_array()
        .filter(|ids| !ids.is_empty())
    else {
        return false;
    };
    let mut matching = scopes
        .iter()
        .filter(|scope| scope["knowledge_base_id"] == kb);
    matching.next().is_some_and(|scope| {
        scope["scope_restricted"] == true && scope["document_ids"].as_array() == Some(ids)
    }) && matching.next().is_none()
}

#[brz_http_server::post("/uds/tasks/dispatch", group = ipc, access = public)]
async fn dispatch(
    #[inject(dispatch)] state: &Arc<DispatchResources>,
    request: ExecutionRequest,
) -> Result<TaskId, FastApiError> {
    use crate::responses::create::{contexts, seam};
    use crate::task_store::subtask_column_index;
    use wegent_execution_preparation::dependency;
    use wegent_task_store::projection::task_column;
    let denied = || FastApiError::detail(StatusCode::FORBIDDEN, "Invalid task execution binding");
    let task_id = request.task_id;
    let task = state
        .requests
        .task_store
        .get_task_owned(task_id, request.user_id)
        .await
        .map_err(dependency)?
        .ok_or_else(denied)?;
    let doc = task_column::<brz_mysql::Json<Value>>(&task, "json")
        .ok_or_else(denied)?
        .0;
    if task_column::<i64>(&task, "is_active") != Some(1)
        || task_column::<String>(&task, "kind").as_deref() != Some("Task")
        || doc["metadata"]["labels"]["source"] != "knowledge_artifact"
        || request.user["id"] != request.user_id
        || request.is_group_chat
        || request.is_subscription
    {
        return Err(denied());
    }
    let question = request.user_subtask_id.ok_or_else(denied)?;
    let mut parent = None;
    for (id, role) in [(question, "USER"), (request.subtask_id, "ASSISTANT")] {
        let row = state
            .requests
            .task_store
            .get_subtask(id)
            .await
            .map_err(dependency)?
            .ok_or_else(denied)?;
        let index = |key| subtask_column_index(key).expect("subtask field is projected");
        if row.get_at::<i64>(index("user_id")).map_err(dependency)? != request.user_id
            || row.get_at::<i64>(index("task_id")).map_err(dependency)? != task_id
            || row.get_at::<i64>(index("team_id")).map_err(dependency)? != request.team_id
            || row.get_at::<String>(index("role")).map_err(dependency)? != role
        {
            return Err(denied());
        }
        let number = row.get_at::<i64>(index("message_id")).map_err(dependency)?;
        if role == "USER" {
            parent = Some(number);
            continue;
        }
        if request.message_id != Some(number)
            || parent != Some(row.get_at::<i64>(index("parent_id")).map_err(dependency)?)
        {
            return Err(denied());
        }
        if row.get_at::<String>(index("status")).map_err(dependency)? != "PENDING" {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Assistant is no longer pending",
            ));
        }
    }
    let rows = contexts::contexts_by_subtask(&state.requests.mysql, question)
        .await
        .map_err(dependency)?;
    let mut selections = rows
        .iter()
        .filter(|row| row.context_type == "selected_documents");
    let selection = selections.next().ok_or_else(denied)?;
    if selection.user_id != request.user_id
        || selection.status != "ready"
        || selections.next().is_some()
        || !selection_matches(&request.knowledge_base_scopes, &selection.type_data.0)
    {
        return Err(denied());
    }
    seam::dispatch_background_turn(state, request).await?;
    Ok(TaskId { task_id })
}

#[derive(Deserialize)]
struct AgentLookup {
    user_id: i64,
    name: String,
    namespace: String,
}

#[derive(Serialize)]
struct Agent {
    id: i64,
    name: String,
    namespace: String,
}

#[brz_http_server::post("/uds/tasks/knowledge-preflight", group = ipc, access = public)]
async fn knowledge_preflight(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    input: AgentLookup,
) -> Result<Agent, FastApiError> {
    use wegent_execution_preparation::{dependency, model_config, resolution};
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        mysql,
        redis.as_ref(),
        erp.as_ref(),
        resolvers,
    );
    let team = resolution::resolve_team(&cache, input.user_id, &input.namespace, &input.name)
        .await
        .map_err(dependency)?
        .filter(|team| team.is_active == 1)
        .ok_or_else(|| FastApiError::detail(StatusCode::FORBIDDEN, "Artifact agent unavailable"))?;
    let bots = resolution::resolve_team_bots(&cache, team.user_id, &team.json.0)
        .await
        .map_err(dependency)?;
    let bot = subtask_bot::bot_by_id(mysql, bots.bot_ids.first().copied())
        .await
        .map_err(dependency)?
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "Artifact agent has no available bot",
            )
        })?;
    let name = resolution::resolve_model_name(&bot.json.0["spec"], false, None)
        .ok_or_else(|| resolution::flat_model_config_error(None, &bot.name))?;
    let model =
        resolution::resolve_model_for_bot(mysql, resolvers, redis.as_ref(), input.user_id, &name)
            .await
            .map_err(dependency)?
            .ok_or_else(|| resolution::flat_model_config_error(Some(&name), &bot.name))?;
    model_config::extract_model_config(&model.json.0["spec"])
        .map_err(|error| FastApiError::detail(StatusCode::BAD_REQUEST, error.to_string()))?;
    Ok(Agent {
        id: team.id,
        name: team.name,
        namespace: team.namespace,
    })
}

#[derive(Deserialize)]
struct NamedTask {
    user_id: i64,
    name: String,
}

#[derive(Serialize)]
struct ExecutionIds {
    task_id: i64,
    assistant_subtask_id: i64,
}

#[brz_http_server::post("/uds/tasks/knowledge-repair", group = ipc, access = public)]
async fn knowledge_repair(
    #[inject(mysql)] mut mysql: &MysqlService,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    input: NamedTask,
) -> Result<Option<ExecutionIds>, FastApiError> {
    use crate::request_sql::{RouteKey, fetch_optional_as};
    use crate::sql_support::StatementArg;
    use wegent_execution_preparation::dependency;
    let tasks = task_store.table_templates().tasks;
    let sql = format!(
        "SELECT id FROM {tasks} WHERE user_id=? AND kind='Task' AND namespace='default' AND name=? AND is_active=1 LIMIT 1"
    );
    let Some((task_id,)) = fetch_optional_as::<(i64,)>(
        &mut mysql,
        RouteKey::User(input.user_id),
        &sql,
        vec![
            StatementArg::Int(input.user_id),
            StatementArg::Str(input.name),
        ],
    )
    .await
    .map_err(dependency)?
    else {
        return Ok(None);
    };
    let subtasks = task_store
        .message_edit_tables(task_id)
        .await
        .map_err(dependency)?
        .subtasks;
    let sql = format!(
        "SELECT id FROM {subtasks} WHERE task_id=? AND role='ASSISTANT' AND status IN ('PENDING','RUNNING','COMPLETED','FAILED','CANCELLED','DELETE','PENDING_CONFIRMATION') ORDER BY message_id DESC,id DESC LIMIT 1"
    );
    let row: Option<(i64,)> = mysql
        .fetch_optional(sql, (task_id,))
        .await
        .map_err(dependency)?;
    Ok(row.map(|(assistant_subtask_id,)| ExecutionIds {
        task_id,
        assistant_subtask_id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dispatch_requires_the_persisted_document_scope() {
        let selected = json!({"knowledge_base_id":4,"document_ids":[7,8]});
        let scope = json!({"knowledge_base_id":4,"scope_restricted":true,"document_ids":[7,8]});
        assert!(selection_matches(std::slice::from_ref(&scope), &selected));
        assert!(!selection_matches(&[scope.clone(), scope], &selected));
        assert!(!selection_matches(
            &[json!({"knowledge_base_id":4,"scope_restricted":false,"document_ids":[7,8]})],
            &selected
        ));
        assert!(!selection_matches(
            &[json!({"knowledge_base_id":4,"scope_restricted":true,"document_ids":[7,8,9]})],
            &selected
        ));
        assert!(!selection_matches(&[], &selected));
    }
}
