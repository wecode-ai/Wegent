// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Generation MCP starts from an authenticated, owner-scoped task and
//! resolves the effective model using the normal execution request builder.
use crate::{
    auth::UserRow,
    task_routing::ByTaskId,
    task_store::{subtask_column_index, task_column_index, task_projection},
};
use brz_mysql::{Json, MysqlRow};
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;
use wegent_execution_preparation::{
    resolution::{KIND_COLUMNS, KindRow},
    subtask_bot,
};
use wegent_execution_request::{RequestServices, request};
use wegent_identity::task_token::TaskTokenIdentity;

fn unavailable<T>(_: T) -> String {
    "Image generation context unavailable".to_owned()
}

struct Context {
    user: UserRow,
    task: Value,
    project_id: i64,
    team: KindRow,
    bot_ids: Vec<i64>,
    message_id: i64,
    executor_name: String,
    executor_namespace: String,
    executor_deleted: bool,
}

impl Context {
    async fn load(
        mysql: &brz_mysql::MysqlService,
        task_store: &std::sync::Arc<dyn crate::task_store::TaskStore>,
        auth: &TaskTokenIdentity,
    ) -> Result<Self, String> {
        let uid = auth.user_id;
        let id = auth.task_id;
        let user: UserRow = mysql
            .fetch_optional(
                format!(
                    "SELECT {} \nFROM users \nWHERE users.id = {uid} \n LIMIT 1",
                    wegent_identity::user_reader::users_projection()
                ),
                (),
            )
            .await
            .map_err(unavailable)?
            .ok_or("User not found")?;
        if i64::from(user.id) != uid || user.is_active == 0 {
            return Err("User not found".into());
        }
        let store = task_store;
        let table = store.table_templates().tasks;
        let routed = store
            .with_task_routing(mysql.clone())
            .route(ByTaskId(id as u64));
        let sql = format!(
            "SELECT {} \nFROM {table} \nWHERE {table}.id = {id} AND {table}.kind = 'Task' AND {table}.is_active != 0 AND {table}.user_id = {uid} \n LIMIT 1",
            task_projection(table)
        );
        let task: MysqlRow = routed
            .fetch_optional(sql, ())
            .await
            .map_err(unavailable)?
            .ok_or_else(|| format!("Task not found: {id}"))?;
        let project_id = task
            .get_at::<Option<i64>>(task_column_index("project_id").unwrap())
            .map_err(unavailable)?
            .unwrap_or_default();
        let Json(task): Json<Value> = task
            .get_at(task_column_index("json").unwrap())
            .map_err(unavailable)?;
        // Read the basic subtask without fetching its attachment associations.
        let turn = store
            .history_subtask(mysql, auth.subtask_id, uid)
            .await
            .map_err(unavailable)?
            .ok_or_else(|| format!("Subtask not found: {}", auth.subtask_id))?;
        let column = |name| subtask_column_index(name).expect("mapped subtask column");
        if turn.get_at::<i64>(column("task_id")).map_err(unavailable)? != id {
            return Err(format!("Subtask not found: {}", auth.subtask_id));
        }
        let bot_ids = turn
            .get_at::<Option<Json<Vec<i64>>>>(column("bot_ids"))
            .map_err(unavailable)?
            .map(|v| v.0)
            .unwrap_or_default();
        let reference = &task["spec"]["teamRef"];
        let owner = reference["user_id"].as_i64().unwrap_or(uid);
        let name = reference["name"].as_str().ok_or("Team not found")?;
        let ns = reference["namespace"].as_str().unwrap_or("default");
        let sql = format!(
            "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.user_id = {owner} AND kinds.kind = 'Team' AND kinds.name = {} AND kinds.namespace = {} AND kinds.is_active IS true \n LIMIT 1",
            quote(name),
            quote(ns)
        );
        let team = mysql
            .fetch_optional(sql, ())
            .await
            .map_err(unavailable)?
            .ok_or_else(|| format!("Team not found: {ns}/{name} (task={id})"))?;
        Ok(Self {
            user,
            task,
            project_id,
            team,
            bot_ids,
            message_id: turn
                .get_at::<Option<i64>>(column("message_id"))
                .map_err(unavailable)?
                .unwrap_or_default(),
            executor_name: turn
                .get_at::<Option<String>>(column("executor_name"))
                .map_err(unavailable)?
                .unwrap_or_default(),
            executor_namespace: turn
                .get_at::<Option<String>>(column("executor_namespace"))
                .map_err(unavailable)?
                .unwrap_or_default(),
            executor_deleted: turn
                .get_at::<Option<i64>>(column("executor_deleted_at"))
                .map_err(unavailable)?
                .unwrap_or_default()
                != 0,
        })
    }

    async fn build(
        &self,
        state: &RequestServices,
        auth: &TaskTokenIdentity,
        prompt: &str,
        task: &Value,
    ) -> Result<Value, String> {
        let bot_id = self.bot_ids.first().ok_or("Bot not found")?;
        let bot: KindRow = state
            .mysql
            .fetch_optional(
                subtask_bot::bot_by_id_statement().replace('?', &bot_id.to_string()),
                (),
            )
            .await
            .map_err(unavailable)?
            .ok_or("Bot not found")?;
        let member = &self.team.json.0["spec"]["members"][0];
        let git = self.user.git_info.0.to_value();
        let input = request::BuildExecutionRequestInput {
            user_id: auth.user_id,
            task_owner_user_id: auth.user_id,
            user_name: &self.user.user_name,
            user_git_info: &git,
            user_preferences: Some(&self.user.preferences),
            task_id: auth.task_id,
            assistant_subtask_id: auth.subtask_id,
            user_subtask_id: auth.subtask_id,
            team: &self.team,
            bot: &bot,
            bot_role: member["role"].as_str().unwrap_or("worker"),
            team_member_prompt: member["prompt"].as_str(),
            bot_ids: &self.bot_ids,
            message: prompt,
            reasoning: None,
            enable_tools: false,
            enable_web_search: false,
            enable_deep_thinking: false,
            task_json: task,
            request_id: "",
            message_id: self.message_id,
            is_group_chat: task["spec"]["is_group_chat"].as_bool().unwrap_or(false),
            task_project_id: self.project_id,
            executor_name: &self.executor_name,
            executor_namespace: &self.executor_namespace,
            executor_deleted: self.executor_deleted,
            new_session: false,
            allow_new_session_fallback: false,
            knowledge_base_refs: &[],
            knowledge_base_names: &[],
            web_runtime_guidance: false,
            subtask_bot_resolved: true,
            attachment_ids: &[],
        };
        wegent_execution_preparation::subscription::generation_scope(
            state.mysql.clone(),
            auth.user_id,
            self.user.user_name.clone(),
            self.user.role.clone(),
            wegent_execution_request::request::generation_model(state, &input),
        )
        .await
        .map_err(|e| {
            e.detail_message()
                .unwrap_or("Could not resolve generation model")
                .to_owned()
        })
    }

    async fn visible_models(
        &self,
        lookup: crate::permissions::ResourceLookup<'_>,
        kind: &str,
    ) -> Result<Vec<(u8, String)>, String> {
        use wegent_models::{
            aggregation::list_available_model_resources_for_user, models::UnifiedQuery,
        };
        let query = UnifiedQuery {
            shell_type: None,
            include_config: false,
            scope: "all".into(),
            group_name: None,
            model_category_type: Some(kind.into()),
            client_origin: None,
        };
        let models = list_available_model_resources_for_user(
            lookup.mysql,
            lookup.redis,
            lookup.entity_resolvers,
            self.user.id,
            &self.user.user_name,
            &query,
        )
        .await
        .map_err(unavailable)?;
        Ok(models
            .into_iter()
            .map(|(m, _)| {
                let priority = match m.model_type {
                    "user" => 0,
                    "group" => 1,
                    "public" => 2,
                    "runtime" => 3,
                    _ => 9,
                };
                (priority, m.name)
            })
            .collect())
    }
}

pub(super) async fn model(
    state: &RequestServices,
    auth: &TaskTokenIdentity,
    prompt: &str,
) -> Result<Value, String> {
    generation_model(state, auth, prompt, "image").await
}

pub(crate) async fn generation_model(
    state: &RequestServices,
    auth: &TaskTokenIdentity,
    prompt: &str,
    kind: &str,
) -> Result<Value, String> {
    let context = Context::load(&state.mysql, &state.task_store, auth).await?;
    let initial = context.build(state, auth, prompt, &context.task).await?;
    if initial["modelType"] == kind {
        return Ok(initial);
    }
    let default = crate::config::env_or_dotenv(if kind == "video" {
        "DEFAULT_VIDEO_GENERATION_MODEL"
    } else {
        "DEFAULT_IMAGE_GENERATION_MODEL"
    })
    .unwrap_or_default();
    let name = if default.trim().is_empty() {
        let selected = context
            .visible_models(state.resource_lookup(),kind)
            .await?
            .into_iter()
            .filter(|(_, name)| !name.is_empty())
            .min()
            .ok_or_else(||format!("No available {kind} model was found. Please configure a {kind} model and retry."))?
            .1;
        if !context
            .visible_models(state.resource_lookup(), kind)
            .await?
            .iter()
            .any(|(_, name)| *name == selected)
        {
            return Err(format!(
                "Selected {kind} model '{selected}' is not available"
            ));
        }
        selected
    } else {
        default.trim().to_owned()
    };
    let mut selected = context.task.clone();
    selected["metadata"]["labels"]["modelId"] = json!(name);
    selected["metadata"]["labels"]["forceOverrideBotModel"] = json!("true");
    let model = context.build(state, auth, prompt, &selected).await?;
    if model["modelType"] != kind {
        return Err(format!("Model '{name}' is not a {kind} model"));
    }
    Ok(model)
}
