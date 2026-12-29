// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/chat` `chat:send`.
//!
//! Source: `app/api/ws/chat_namespace.py::on_chat_send` (token guard, session
//! user, task/bound-team resolution, the interactive-form, artifact-scope,
//! group-chat, conversation-reference and RAG guards) and
//! `app/services/chat/storage/task_manager.py::create_task_and_subtasks` ->
//! `app/services/chat/trigger/lifecycle.py::prepare_execution_session` for the
//! persisted turn.
//!
//! The persisted half reuses
//! [`crate::responses::create::session::setup_chat_session`]'s
//! `previous_response_id` continuation branch: the Source's
//! `prepare_execution_session(task_id=...)` is the same function that branch
//! ports, so the recorded statement shape (task CRD rewrite, savepoint, the
//! paired user/assistant subtask inserts, created_at read, release, commit)
//! comes from one implementation.
//!
//! Step (a) scope: the handler, validation, resolution, guards, the persisted
//! turn and the ACK. The AI trigger and the socket forwarding are step (b);
//! this module never publishes `chat:*` frames.

use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

use brz_mysql::{Json, MysqlTransactionService};
use brz_socket_io::{ClientError, Reply};
use serde_json::{Map, Value, json};

use crate::http_compat::FastApiError;
use crate::request_sql::{RequestSql, RouteKey, fetch_optional_as};
use crate::responses::create::continuation::Continuation;
use crate::responses::create::resolution::{self, KindRow};
use crate::responses::create::session::{self, SetupChatSessionInput};
use crate::responses::dispatch::DispatchResources;
use crate::socketio::chat_session::ChatSession;
use crate::socketio::chat_trigger::{self, ChatTurn};
use crate::socketio::device_lifecycle::publish_room_event;
use crate::socketio::runtime::{CHAT_NAMESPACE, SocketRuntime};
use crate::sql_support::StatementArg;
use crate::task_creation::{TaskCrdInput, WorkspaceRepository};
use crate::task_store_statements::active_task_projection_statement;
use crate::transaction_outcome::{self, Completion};
use wegent_task_store::projection::task_column;

/// `CLIENT_ORIGIN_FRONTEND`.
const CLIENT_ORIGIN_FRONTEND: &str = "frontend";
/// `CLIENT_ORIGIN_WEWORK`.
const CLIENT_ORIGIN_WEWORK: &str = "wework";
/// `SUPPORTED_CLIENT_ORIGINS` (`app/api/ws/events.py`).
const SUPPORTED_CLIENT_ORIGINS: [&str; 2] = [CLIENT_ORIGIN_FRONTEND, CLIENT_ORIGIN_WEWORK];
/// `PROJECT_TASK_TASK_TYPE`.
const TASK_TYPE_CHAT: &str = "chat";
/// `TaskCreationParams.source`'s default (`task_manager.py:100`). The WebSocket
/// `chat:send` path builds its params without an explicit source, and
/// `create_chat_task`'s own `source="web"` argument is not forwarded to
/// `prepare_execution_session`, so the persisted task label is `chat_shell`.
const CHAT_SHELL_SOURCE: &str = "chat_shell";
/// `is_deep_research_protocol`'s protocol marker.
const DEEP_RESEARCH_PROTOCOL: &str = "gemini-deep-research";

/// `ChatSendPayload` (`app/api/ws/events.py:211-297`).
///
/// The Source validates it with pydantic; fields carry the Source's defaults
/// and unknown extras are ignored like `BaseModel`'s default.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChatSendPayload {
    #[serde(default)]
    pub task_id: Option<i64>,
    pub team_id: i64,
    pub message: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub attachment_id: Option<i64>,
    #[serde(default)]
    pub attachment_ids: Option<Vec<i64>>,
    #[serde(default = "default_true")]
    pub enable_deep_thinking: bool,
    #[serde(default)]
    pub enable_web_search: bool,
    #[serde(default)]
    pub search_engine: Option<String>,
    #[serde(default)]
    pub enable_clarification: bool,
    #[serde(default)]
    pub force_override_bot_model: Option<String>,
    #[serde(default)]
    pub force_override_bot_model_type: Option<String>,
    #[serde(default)]
    pub model_options: Option<Value>,
    #[serde(default)]
    pub is_group_chat: bool,
    #[serde(default)]
    pub contexts: Option<Value>,
    #[serde(default)]
    pub git_url: Option<String>,
    #[serde(default)]
    pub git_repo: Option<String>,
    #[serde(default)]
    pub git_repo_id: Option<i64>,
    #[serde(default)]
    pub git_domain: Option<String>,
    #[serde(default)]
    pub branch_name: Option<String>,
    #[serde(default)]
    pub task_type: Option<String>,
    #[serde(default)]
    pub knowledge_base_id: Option<i64>,
    #[serde(default)]
    pub artifact_context: Option<Value>,
    #[serde(default)]
    pub additional_skills: Option<Value>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<i64>,
    #[serde(default = "default_client_origin")]
    pub client_origin: String,
    #[serde(default)]
    pub generate_params: Option<Value>,
    #[serde(default)]
    pub interactive_form_answer: Option<Value>,
    #[serde(default)]
    pub execution: Option<Value>,
}

fn default_true() -> bool {
    true
}

fn default_client_origin() -> String {
    CLIENT_ORIGIN_FRONTEND.to_string()
}

impl ChatSendPayload {
    /// `ChatSendPayload.model_validate` for one decoded event payload.
    ///
    /// The Source validates the mapping with pydantic; a malformed payload is
    /// rendered by the namespace decorator as an error ACK, so the text stays
    /// descriptive rather than reproducing pydantic's message list.
    pub fn parse(data: &Value) -> Result<Self, String> {
        let object = data
            .as_object()
            .ok_or_else(|| "value is not a valid dict".to_string())?;
        if object.get("team_id").and_then(Value::as_i64).is_none() {
            return Err("team_id: Input should be a valid integer".to_string());
        }
        if !matches!(object.get("message"), Some(Value::String(_))) {
            return Err("message: Input should be a valid string".to_string());
        }
        let payload: Self =
            serde_json::from_value(data.clone()).map_err(|error| error.to_string())?;
        if !SUPPORTED_CLIENT_ORIGINS.contains(&payload.client_origin.as_str()) {
            return Err(format!(
                "client_origin: Input should match the supported origins ({})",
                SUPPORTED_CLIENT_ORIGINS.join(", ")
            ));
        }
        Ok(payload)
    }

    /// `payload.task_type` or the Source's `TaskCreationParams` default.
    #[must_use]
    pub fn effective_task_type(&self) -> &str {
        self.task_type.as_deref().unwrap_or(TASK_TYPE_CHAT)
    }

    fn generation_options(&self) -> Option<Value> {
        let options = self.generate_params.as_ref()?.as_object()?;
        let mut generation = Map::new();
        for key in [
            "resolution",
            "ratio",
            "duration",
            "model",
            "model_display_name",
            "generation_mode_id",
            "size",
        ] {
            if let Some(value) = options.get(key).filter(|value| {
                if key == "duration" {
                    value.is_i64()
                } else {
                    value.is_string()
                }
            }) {
                generation.insert(key.to_owned(), value.clone());
            }
        }
        Some(Value::Object(generation))
    }

    fn echoes_user_message(&self, echo_task: Option<i64>) -> bool {
        echo_task.is_some() && echo_task == self.task_id
    }

    fn trigger_reply(
        &self,
        task: &Value,
        team: &str,
        echo_task: Option<i64>,
        validated_form_answer: bool,
    ) -> Result<bool, Value> {
        let trigger = validated_form_answer
            || should_trigger_ai_response(task, &self.message, team, self.is_group_chat);
        // A handoff is displayed by the assistant turn. Reject before writing
        // a silent group message that cannot produce that turn.
        if !trigger && self.echoes_user_message(echo_task) {
            return Err(error_ack("Group handoff requires an @team mention"));
        }
        Ok(trigger)
    }

    // The REST endpoint opts an existing task into echoing. Keep the same
    // attribution on the user row so a restart cannot turn it into a human reply.
    fn user_result(&self, generation: Option<&Value>, echo_task: Option<i64>) -> Option<Value> {
        if self.echoes_user_message(echo_task) {
            return Some(json!({"source":{"source":"wework_control"}}));
        }
        match self.effective_task_type() {
            "image" => self.image_result(generation),
            "video" => self.video_result(generation),
            _ => None,
        }
    }

    /// Match the user subtask's image_config written by Python chat.
    fn image_result(&self, generation: Option<&Value>) -> Option<Value> {
        if self.effective_task_type() != "image" {
            return None;
        }
        let generation = generation?;
        let size = generation.get("size")?.as_str()?;
        let model = self
            .force_override_bot_model
            .as_deref()
            .or_else(|| generation.get("model").and_then(Value::as_str));
        Some(json!({ "image_config": { "model": model, "size": size } }))
    }

    /// Persist the selected video model and settings so a reopened task can
    /// restore the model from the user message result.
    fn video_result(&self, generation: Option<&Value>) -> Option<Value> {
        if self.effective_task_type() != "video" {
            return None;
        }
        let mut generation = generation?.as_object()?.clone();
        if let Some(model) = self.force_override_bot_model.as_deref() {
            generation.insert("model".to_string(), json!(model));
        }
        if generation.is_empty() {
            return None;
        }
        Some(json!({ "video_config": generation }))
    }

    /// `payload.interactive_form_answer` as the Source's mapping.
    #[must_use]
    pub fn interactive_form_answer_map(&self) -> Option<&Map<String, Value>> {
        self.interactive_form_answer
            .as_ref()
            .and_then(Value::as_object)
    }

    /// `payload.contexts` as the Source's `ContextItem` list.
    #[must_use]
    pub fn context_items(&self) -> &[Value] {
        self.contexts
            .as_ref()
            .and_then(Value::as_array)
            .map_or(&[], Vec::as_slice)
    }
}

/// `_handle_token_expired`'s emitted payload (`app/api/ws/events.py`).
#[derive(serde::Serialize)]
struct AuthError<'a> {
    error: &'a str,
    code: &'a str,
}

fn error_ack(message: &str) -> Value {
    json!({ "error": message })
}

/// The two-key rejection `on_chat_send` returns for interactive-form state
/// (`{"error": <code>, "message": <text>}`).
fn error_ack_with_message(error: &str, message: &str) -> Value {
    json!({ "error": error, "message": message })
}

/// `_handle_token_expired`: emit `auth_error` to the socket and answer the
/// event.
async fn handle_token_expired(
    redis: Option<&RedisService>,
    runtime: &Arc<SocketRuntime>,
    socket_id: &str,
) -> Value {
    let payload = serde_json::to_value(AuthError {
        error: "Token expired",
        code: "TOKEN_EXPIRED",
    })
    .expect("auth error serializes");
    if let Err(error) = runtime
        .emitters()
        .chat_auth_error(socket_id, &payload)
        .await
    {
        tracing::warn!(%error, "auth_error local delivery failed");
    }
    publish_room_event(redis, "auth_error", &payload, CHAT_NAMESPACE, socket_id).await;
    error_ack("Token expired")
}

/// The recorded `_resolve_task_bound_team` query: the Team a task's `teamRef`
/// names, matched by name, namespace and owner (qs151's filter order).
fn bound_team_statement() -> String {
    format!(
        "SELECT {} \nFROM kinds \nWHERE kinds.kind = 'Team' \
         AND kinds.name = ? AND kinds.namespace = ? AND kinds.user_id = ? \
         AND kinds.is_active IS true \n LIMIT 1",
        resolution::KIND_COLUMNS
    )
}

/// The task/team pair `on_chat_send` continues (or the new-task team).
struct ResolvedScope {
    team: KindRow,
    task_json: Value,
    task_owner_user_id: i64,
    task_route: RouteKey,
    is_subscription: bool,
}

/// `on_chat_send`'s task/team resolution on the caller's transaction.
///
/// Source order (qs148-151): the user read opens the transaction, then the
/// client-selected Team by id, the Task by id, and the task's bound Team. The
/// Source runs all of them on one SQLAlchemy session, so they must be members
/// of the same transaction as the session setup.
async fn resolve_scope_on(
    sql: &mut dyn RequestSql,
    viewer_user_id: i64,
    team_id: i64,
    task_id: Option<i64>,
    // The deployment's physical `tasks` table template (`tasks` for the base
    // store, `{{tasks}}` for a sharded one). The routing layer expands it to
    // the task id's shard (`tasks_0357`), and the projection aliases follow.
    store: &dyn TaskStore,
) -> Result<Result<ResolvedScope, Value>, anyhow::Error> {
    // qs148: `db.query(User).filter(User.id == user_id).first()`. The Source
    // reads the ORM row directly, so the deployment `userReader` cache (its
    // `user:v2:data:{id}` GETs) must not run here; only the lookup at the two
    // recorded task:join points uses it.
    let Some(_user) = crate::user_reader::get_by_id_direct_on(sql, viewer_user_id).await? else {
        return Ok(Err(error_ack("User not found")));
    };
    // qs149: `_get_active_team_by_id`.
    let client_team: Option<KindRow> = fetch_optional_as(
        sql,
        RouteKey::None,
        &resolution::team_by_id_statement(),
        vec![StatementArg::Int(team_id)],
    )
    .await?;
    let Some(task_id) = task_id else {
        let Some(team) = client_team else {
            return Ok(Err(error_ack("Team not found")));
        };
        return Ok(Ok(ResolvedScope {
            team,
            task_json: Value::Object(Map::new()),
            task_owner_user_id: viewer_user_id,
            task_route: RouteKey::None,
            is_subscription: false,
        }));
    };
    // qs150: `get_task_by_states(TaskResource.is_active_query())`. The source
    // runs `db.query(TaskResource).filter(id == task_id, kind == 'Task',
    // is_active.in_((1, 2))).first()`, so the read carries the ORM's labeled
    // projection (`tasks_0357.id AS tasks_0357_id, ...`) and no JSON-delete
    // predicate. The physical table and every alias come from the deployment's
    // template, which the routing layer expands to the task id's shard.
    let route = store.task_write_route_on(sql, task_id).await?;
    let task = sql
        .fetch_optional_row(
            route,
            &active_task_projection_statement(store.table_templates().tasks),
            vec![StatementArg::Int(task_id)],
        )
        .await?;
    let Some(task) = task else {
        return Ok(Err(error_ack("Task not found")));
    };
    if task_column::<String>(&task, "namespace").as_deref() == Some("system") {
        return Ok(Err(error_ack("Task not found")));
    }
    let mut task_json =
        task_column::<Json<Value>>(&task, "json").map_or(Value::Null, |json| json.0);
    if task_column::<i64>(&task, "is_group_chat") == Some(1)
        && let Some(spec) = task_json.get_mut("spec").and_then(Value::as_object_mut)
    {
        spec.insert("is_group_chat".into(), Value::Bool(true));
    }
    let Some(task_owner_user_id) = task_column::<i64>(&task, "user_id") else {
        return Ok(Err(error_ack("Task not found")));
    };
    let active_state = task_column::<i64>(&task, "is_active");
    let is_subscription = active_state == Some(2)
        || crate::responses::create::subscription_window::is_subscription(&task_json);
    if task_owner_user_id != viewer_user_id {
        let is_group_chat = task_json
            .pointer("/spec/is_group_chat")
            .and_then(Value::as_bool)
            == Some(true);
        if active_state != Some(1)
            || !is_group_chat
            || wegent_resource_store::crd::json_status_is_delete(&task_json)
            || !wegent_access::task_membership::is_approved_member_on(
                sql,
                task_id,
                viewer_user_id,
                false,
            )
            .await?
        {
            return Ok(Err(error_ack("Task not found")));
        }
    }
    let team = match bound_team_on(
        sql,
        task_id,
        &task_json,
        task_owner_user_id,
        client_team,
        team_id,
    )
    .await?
    {
        Ok(team) => team,
        Err(ack) => return Ok(Err(ack)),
    };
    Ok(Ok(ResolvedScope {
        team,
        task_json,
        task_owner_user_id,
        task_route: route,
        is_subscription,
    }))
}

/// `_resolve_task_bound_team` on the caller's transaction (qs151).
async fn bound_team_on(
    sql: &mut dyn RequestSql,
    task_id: i64,
    task_json: &Value,
    task_owner_user_id: i64,
    client_team: Option<KindRow>,
    client_team_id: i64,
) -> Result<Result<KindRow, Value>, anyhow::Error> {
    let team_ref = task_json
        .get("spec")
        .and_then(|spec| spec.get("teamRef"))
        .and_then(Value::as_object);
    let name = team_ref.and_then(|team_ref| team_ref.get("name"));
    let Some(name) = name.and_then(Value::as_str) else {
        return Ok(match client_team {
            Some(team) => Ok(team),
            None => Err(error_ack(&format!(
                "Team not found for id={client_team_id}"
            ))),
        });
    };
    let namespace = team_ref
        .and_then(|team_ref| team_ref.get("namespace"))
        .and_then(Value::as_str)
        .unwrap_or("default");
    let recorded_owner = team_ref
        .and_then(|team_ref| team_ref.get("user_id"))
        .and_then(Value::as_i64);
    let bound: Option<KindRow> = match recorded_owner {
        Some(owner) => fetch_bound_team(sql, name, namespace, owner).await?,
        None => {
            // Legacy ref without an owner: the permission-aware reader tries
            // the task owner's personal row, then the public (`user_id = 0`)
            // row, exactly like `KindReader.get_by_name_and_namespace`.
            match fetch_bound_team(sql, name, namespace, task_owner_user_id).await? {
                Some(team) => Some(team),
                None => fetch_bound_team(sql, name, namespace, 0).await?,
            }
        }
    };
    Ok(match bound {
        Some(team) => Ok(team),
        None => Err(error_ack(&format!(
            "Task {task_id} belongs to agent '{name}' which no longer exists"
        ))),
    })
}

async fn fetch_bound_team(
    sql: &mut dyn RequestSql,
    name: &str,
    namespace: &str,
    owner_user_id: i64,
) -> Result<Option<KindRow>, anyhow::Error> {
    Ok(fetch_optional_as(
        sql,
        RouteKey::None,
        &bound_team_statement(),
        vec![
            StatementArg::Str(name.to_string()),
            StatementArg::Str(namespace.to_string()),
            StatementArg::Int(owner_user_id),
        ],
    )
    .await?)
}

/// `is_deep_research_protocol`: the team's first member bot model protocol.
async fn is_deep_research_protocol(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    team: &KindRow,
) -> Result<bool, brz_mysql::MysqlError> {
    let Some(member) = team
        .json
        .0
        .get("spec")
        .and_then(|spec| spec.get("members"))
        .and_then(Value::as_array)
        .and_then(|members| members.first())
    else {
        return Ok(false);
    };
    let Some(bot_ref) = member.get("botRef") else {
        return Ok(false);
    };
    let (Some(name), namespace) = (
        bot_ref.get("name").and_then(Value::as_str),
        bot_ref
            .get("namespace")
            .and_then(Value::as_str)
            .unwrap_or("default"),
    ) else {
        return Ok(false);
    };
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        lookup.mysql,
        lookup.redis,
        erp.as_ref(),
        lookup.entity_resolvers,
    );
    let Some(bot) = cache
        .get_by_name_and_namespace_row(team.user_id, "Bot", namespace, name)
        .await?
    else {
        return Ok(false);
    };
    let bot_json = bot.kinds_json.0.to_value();
    let Some(model_ref) = bot_json.get("spec").and_then(|spec| spec.get("modelRef")) else {
        return Ok(false);
    };
    let (Some(model_name), model_namespace) = (
        model_ref.get("name").and_then(Value::as_str),
        model_ref
            .get("namespace")
            .and_then(Value::as_str)
            .unwrap_or("default"),
    ) else {
        return Ok(false);
    };
    let Some(model) = cache
        .get_by_name_and_namespace_row(team.user_id, "Model", model_namespace, model_name)
        .await?
    else {
        return Ok(false);
    };
    Ok(model
        .kinds_json
        .0
        .to_value()
        .get("spec")
        .and_then(|spec| spec.get("protocol"))
        .and_then(Value::as_str)
        == Some(DEEP_RESEARCH_PROTOCOL))
}

/// Session preparation independently resolves the first available member.
/// Device REST reuses the creation transaction for cache misses.
async fn resolve_first_available_bot<M: brz_mysql::Mysql, R: brz_redis::Redis>(
    cache: &crate::task_skills::kinds::KindCacheStore<'_, M, R>,
    team_owner_user_id: i64,
    team_json: &Value,
    mut sql: Option<&mut dyn RequestSql>,
) -> Result<Option<resolution::KindRow>, brz_mysql::MysqlError> {
    for reference in resolution::bot_refs(team_json) {
        let owner = team_owner_user_id;
        let (namespace, name) = (&reference.namespace, &reference.name);
        let row = match sql.as_deref_mut() {
            Some(tx) => {
                cache
                    .get_by_name_and_namespace_row_on(tx, owner, "Bot", namespace, name)
                    .await?
            }
            None => {
                cache
                    .get_by_name_and_namespace_row(owner, "Bot", namespace, name)
                    .await?
            }
        };
        if let Some(row) = row {
            return Ok(Some(resolution::kinds_row(row)));
        }
    }
    Ok(None)
}

pub(crate) async fn pipeline_handoff(
    task_store: &Arc<dyn TaskStore>,
    sql: &mut dyn RequestSql,
    task_id: i64,
    user_id: i64,
    mode: &str,
    is_subscription: bool,
) -> brz_mysql::MysqlResult<String> {
    if is_subscription {
        if task_store
            .lineage_task_on(sql, task_id, user_id)
            .await?
            .is_none()
        {
            return Ok(String::new());
        }
        return super::subscription_handoff::load_message_on(
            sql,
            task_store.table_templates().subtasks,
            task_id,
            mode,
        )
        .await;
    }
    let subtasks = task_store.table_templates().subtasks;
    // Two bounded reads, matching the automatic pipeline handoff
    // (`task_store_pipeline.rs`): the newest completed assistant turn, then the
    // first user message preceding it. This replaces loading every subtask
    // (including result JSON) and scanning them in memory.
    let completed = sql
        .fetch_optional_row(
            RouteKey::Task(task_id as u64),
            &format!(
                "SELECT message_id, result FROM {subtasks} WHERE task_id = ? AND `role` = 'ASSISTANT' AND status = 'COMPLETED' ORDER BY message_id DESC, id DESC LIMIT 1"
            ),
            vec![StatementArg::Int(task_id)],
        )
        .await?;
    let Some(completed) = completed else {
        return Ok(String::new());
    };
    let before = completed.get_at::<Option<i64>>(0)?.unwrap_or_default();
    let result = completed
        .get_at::<Option<Json<Value>>>(1)?
        .map_or(Value::Null, |value| value.0);
    let prompt = sql
        .fetch_optional_row(
            RouteKey::Task(task_id as u64),
            &format!(
                "SELECT prompt FROM {subtasks} WHERE task_id = ? AND `role` = 'USER' AND message_id < ? ORDER BY message_id ASC, id ASC LIMIT 1"
            ),
            vec![StatementArg::Int(task_id), StatementArg::Int(before)],
        )
        .await?
        .and_then(|row| row.get_at::<Option<String>>(0).ok().flatten());
    let original =
        wegent_task_store::prompt::extract_display_prompt(prompt.as_deref()).unwrap_or_default();
    Ok(crate::task_store::handoff_message(mode, &original, &result))
}

/// `should_trigger_ai_response` (`app/services/chat/trigger/group_chat.py:23`).
#[must_use]
pub fn should_trigger_ai_response(
    task_json: &Value,
    prompt: &str,
    team_name: &str,
    request_is_group_chat: bool,
) -> bool {
    let mut is_group_chat = task_json
        .get("spec")
        .and_then(|spec| spec.get("is_group_chat"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !is_group_chat && request_is_group_chat {
        is_group_chat = true;
    }
    if !is_group_chat {
        return true;
    }
    prompt.contains(&format!("@{team_name}"))
}

/// `INTERACTIVE_FORM_TOOL_MARKER` (`app/services/chat/interactive_forms.py`).
const INTERACTIVE_FORM_TOOL_MARKER: &str = "interactive_form_question";

/// The pending form `get_pending_interactive_form` finds, if any.
pub(super) struct PendingInteractiveForm {
    tool_use_id: String,
    expires_at_unix_ms: Option<i64>,
}

fn deferred_form_deadline(tool_output: Option<&Value>) -> Option<i64> {
    let tool_output = tool_output?;
    let decoded;
    let output = if let Some(serialized) = tool_output.as_str() {
        decoded = serde_json::from_str::<Value>(serialized).ok()?;
        &decoded
    } else {
        tool_output
    };
    if output["__deferred_user_input__"].as_bool() != Some(true) {
        return None;
    }
    output["expires_at_unix_ms"]
        .as_i64()
        .filter(|deadline| (1..=9_007_199_254_740_991).contains(deadline))
}

/// `_extract_interactive_form_from_result`'s `reversed(blocks)` scan.
pub(super) fn pending_form_in_result(result: &Value) -> Option<PendingInteractiveForm> {
    let blocks = result.get("blocks")?.as_array()?;
    for block in blocks.iter().rev() {
        let Some(block) = block.as_object() else {
            continue;
        };
        let tool_name = block.get("tool_name").and_then(Value::as_str).unwrap_or("");
        if !tool_name.contains(INTERACTIVE_FORM_TOOL_MARKER) {
            continue;
        }
        let tool_use_id = match block.get("tool_use_id").or_else(|| block.get("id")) {
            Some(Value::String(text)) => text.trim().to_string(),
            Some(other) => other.to_string().trim().to_string(),
            None => String::new(),
        };
        if tool_use_id.is_empty() {
            continue;
        }
        let Some(render_payload) = block.get("render_payload").and_then(Value::as_object) else {
            continue;
        };
        if render_payload.get("type").and_then(Value::as_str) != Some(INTERACTIVE_FORM_TOOL_MARKER)
        {
            continue;
        }
        if render_payload
            .get("questions")
            .and_then(Value::as_array)
            .is_some_and(|questions| !questions.is_empty())
        {
            return Some(PendingInteractiveForm {
                tool_use_id,
                expires_at_unix_ms: deferred_form_deadline(block.get("tool_output")),
            });
        }
    }
    None
}

/// `_get_answer_value(answer, key)` for the request's answer mapping.
fn answer_field<'a>(answer: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    answer.get(key)
}

fn answer_text(answer: &Map<String, Value>, key: &str) -> String {
    match answer_field(answer, key) {
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

/// `validate_interactive_form_answer` (`app/services/chat/interactive_forms.py`)
/// on the caller's transaction.
///
/// `get_pending_interactive_form` reads the task's subtasks through
/// `subtask_store.list_by_task_desc`: the ORM's labeled projection ordered
/// `message_id DESC, id DESC` (recorded qs152). The scan stops at the first
/// user row, and the latest assistant row whose result still carries an
/// answered-form tool block is the pending form.
async fn validate_interactive_form_answer_on(
    sql: &mut dyn RequestSql,
    subtasks_table: &str,
    route: RouteKey,
    task_id: i64,
    answer: Option<&Map<String, Value>>,
    use_candidate_query: bool,
) -> Result<Result<bool, Value>, anyhow::Error> {
    let mut pending = if use_candidate_query {
        super::subscription_forms::pending_form_on(sql, subtasks_table, route, task_id).await?
    } else {
        None
    };
    let rows = if use_candidate_query {
        Vec::new()
    } else {
        sql.fetch_all_rows(
            route,
            &crate::task_store_statements::subtasks_by_task_desc_statement(subtasks_table),
            vec![StatementArg::Int(task_id)],
        )
        .await?
    };
    let column = |name: &str| {
        crate::task_store_statements::subtask_column_index(name)
            .expect("the subtask projection contains every mapped column")
    };
    let (role_index, result_index) = (column("role"), column("result"));
    for row in &rows {
        let role: String = row
            .get_at::<Option<String>>(role_index)?
            .unwrap_or_default();
        if role == "USER" {
            break;
        }
        if role != "ASSISTANT" {
            continue;
        }
        let result = row
            .get_at::<Option<brz_mysql::Json<Value>>>(result_index)?
            .map(|json| json.0)
            .unwrap_or(Value::Null);
        if let Some(form) = pending_form_in_result(&result) {
            pending = Some(form);
            break;
        }
    }

    // Evaluate the newest form only. Expiry does not reopen a superseded form.
    let now_ms = chrono::Utc::now().timestamp_millis();
    let Some(pending) = pending.filter(|form| {
        form.expires_at_unix_ms
            .is_none_or(|deadline| now_ms < deadline)
    }) else {
        if answer.is_some_and(|answer| !answer.is_empty()) {
            return Ok(Err(error_ack_with_message(
                "interactive_form_not_pending",
                "No pending interactive form is waiting for an answer.",
            )));
        }
        return Ok(Ok(false));
    };
    let Some(answer) = answer.filter(|answer| !answer.is_empty()) else {
        return Ok(Err(error_ack_with_message(
            "pending_interactive_form",
            "A pending interactive form must be submitted or cancelled first.",
        )));
    };
    if answer_field(answer, "type").and_then(Value::as_str) != Some(INTERACTIVE_FORM_TOOL_MARKER) {
        return Ok(Err(error_ack_with_message(
            "invalid_interactive_form_answer",
            "Invalid interactive form answer payload.",
        )));
    }
    let tool_use_id = answer_text(answer, "tool_use_id");
    let tool_use_id = tool_use_id.trim();
    if tool_use_id.is_empty() {
        return Ok(Err(error_ack_with_message(
            "interactive_form_tool_required",
            "Interactive form answers must include tool_use_id.",
        )));
    }
    if tool_use_id != pending.tool_use_id {
        return Ok(Err(error_ack_with_message(
            "interactive_form_tool_mismatch",
            "Interactive form answer does not match the pending tool call.",
        )));
    }
    Ok(Ok(true))
}

/// `_apply_artifact_node_scope`: the artifact-node source scope.
///
/// Replace the client sources with the authorized artifact's documents before
/// any attachment or context resolution.
async fn apply_artifact_node_scope(
    lookup: ResourceLookup<'_>,
    user_id: i64,
    payload: &mut ChatSendPayload,
) -> Result<(), Value> {
    let Some(context) = payload.artifact_context.as_ref() else {
        return Ok(());
    };
    let Some(knowledge_base_id) = payload
        .knowledge_base_id
        .filter(|_| payload.effective_task_type() == "knowledge")
    else {
        return Err(error_ack(
            "Artifact node questions require a knowledge base task",
        ));
    };
    let artifact_id = context["artifact_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| error_ack("Artifact ID is required"))?;
    let node_id = context["node_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| error_ack("Mind map node ID is required"))?;
    let (name, document_ids) = crate::knowledge_artifacts::resolve_node_scope(
        lookup.mysql,
        lookup.redis,
        lookup.entity_resolvers,
        user_id,
        knowledge_base_id,
        artifact_id,
        node_id,
    )
    .await
    .map_err(|error| error_ack(error.detail_message().unwrap_or("Artifact is unavailable")))?;
    payload.attachment_id = None;
    payload.attachment_ids = None;
    payload.contexts = Some(json!([{
        "type": "knowledge_base",
        "data": {"knowledge_id": knowledge_base_id, "name": name, "document_ids": document_ids, "scope_restricted": true}
    }]));
    Ok(())
}

/// The tasks table's row timestamps (`"%Y-%m-%d %H:%M:%S%.6f"`).
fn row_timestamp(now: chrono::NaiveDateTime) -> String {
    now.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

/// `create_task_and_subtasks`' post-commit memory block reloads the user
/// subtask first and then the pre-existing rows `build_context_messages`
/// touches, each by primary key (`f084b6fc` qs173-175:
/// `WHERE subtasks_0357.id = ?`). The pre-existing ids come from the
/// `existing_subtasks` rows' `id` column in message order; the `message_id`
/// carried by `existing_history` is not a primary key.
fn memory_reload_ids(user_subtask_id: i64, existing_subtask_ids: &[i64]) -> Vec<i64> {
    std::iter::once(user_subtask_id)
        .chain(existing_subtask_ids.iter().copied())
        .collect()
}

/// `_normalize_to_bool` (`app/services/memory/__init__.py:41-58`): booleans
/// pass through, strings match the truthy spellings, numbers are true when
/// non-zero, and anything else keeps the default.
fn normalize_memory_flag(value: &Value) -> bool {
    match value {
        Value::Bool(value) => *value,
        Value::String(value) => {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "true" | "1" | "yes" | "on"
            )
        }
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        _ => true,
    }
}

/// `is_memory_enabled_for_user` (`app/services/memory/__init__.py:62-108`):
/// the deployment flag gates everything, a user without preferences keeps the
/// service default, and only an explicitly parsed `memory_enabled` overrides
/// it. Parse failures default to enabled, exactly like the source.
pub(crate) fn is_memory_enabled_for_user(preferences: &str) -> bool {
    crate::users_features::memory_enabled() && memory_preference_enabled(preferences)
}

/// The preference half of `is_memory_enabled_for_user`: the user's
/// `memory_enabled` preference with the source's default and parse-failure
/// behavior, independent of the deployment flag.
fn memory_preference_enabled(preferences: &str) -> bool {
    if preferences.is_empty() {
        return true;
    }
    match serde_json::from_str::<Value>(preferences) {
        Ok(Value::Object(preferences)) => preferences
            .get("memory_enabled")
            .is_none_or(normalize_memory_flag),
        Ok(_) => true,
        Err(_) => true,
    }
}

/// `memory.utils.build_context_messages`'s candidate set
/// (`app/services/memory/utils.py:207-217`): only `COMPLETED` `USER` /
/// `ASSISTANT` rows, and only the newest `context_limit - 1` of them
/// (`history_count`). The rows arrive in message order, so the newest are the
/// tail; the block reads them oldest to newest, which is the order the
/// recorded reloads appear in (`f084b6fc` qs174-175: 581 then 582).
fn memory_history_ids(rows: &[(i64, String, String)], context_limit: usize) -> Vec<i64> {
    let completed = rows
        .iter()
        .filter(|(_, status, role)| {
            status == "COMPLETED" && (role == "USER" || role == "ASSISTANT")
        })
        .collect::<Vec<_>>();
    let history_count = context_limit.saturating_sub(1).min(completed.len());
    completed[completed.len() - history_count..]
        .iter()
        .map(|(id, ..)| *id)
        .collect()
}

/// The CRD timestamps (`datetime.now().isoformat()` shape).
fn crd_timestamp(now: chrono::NaiveDateTime) -> String {
    now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
}

/// The task room the sender joins (`task:{task_id}`).
#[must_use]
pub fn task_room(task_id: i64, wework: bool) -> String {
    if wework {
        format!("wework:task:{task_id}")
    } else {
        format!("task:{task_id}")
    }
}

/// `on_chat_send`'s success ACK.
#[must_use]
pub fn success_ack(
    task_id: i64,
    subtask_id: i64,
    message_id: i64,
    assistant_scheduled: bool,
) -> Value {
    json!({
        "task_id": task_id,
        "subtask_id": subtask_id,
        "message_id": message_id,
        "assistant_scheduled": assistant_scheduled,
    })
}

/// The send has just committed, so the replica may not yet have its rows.
pub(super) async fn refresh_task_from_writer(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<brz_mysql::MysqlRow>> {
    mysql
        .with_transaction(async |tx| task_store.refresh_task_on(tx, task_id, user_id).await)
        .await
}

pub(super) async fn refresh_subtask_from_writer(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    task_id: i64,
    subtask_id: i64,
) -> brz_mysql::MysqlResult<Option<brz_mysql::MysqlRow>> {
    mysql
        .with_transaction(async |tx| task_store.refresh_subtask_on(tx, task_id, subtask_id).await)
        .await
}

mod device_rest;
mod handle;
pub(crate) use handle::handle;
#[cfg(test)]
mod tests;
