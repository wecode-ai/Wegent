//! Resolve effective rental settings and reuse the ordinary Task creation path.
use super::model::{self, Execution, Subscription};
use crate::{
    AppState,
    responses::create::{resolution, session},
    task_creation::{TaskCrdInput, WorkspaceRepository},
};
use crate::{
    sql_support::{StatementArg, render_source_text},
    transaction_outcome::{self, Completion},
};
use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction, MysqlTransactionService};
use serde_json::{Value, json};
use wegent_python_compat::py_json::python_dumps;
use wegent_task_store::projection::task_column;
use wegent_task_store::task_store::task_for_update_first_statement;
use wegent_task_store::task_store_subscription_reads::session_start_message_id;

pub(super) struct ContextData {
    pub subscription: Subscription,
    pub execution: Execution,
    pub team: resolution::KindRow,
    pub spec: Value,
    pub username: String,
    /// The request user's `users.preferences` (`NOT NULL`). The source loads
    /// the whole `User` row and hands it to the request builder, so
    /// `_build_skill_data` always sees the stored document.
    pub preferences: String,
    pub workspace: Value,
    pub preserve_history: bool,
    pub bound_task: i64,
    pub device: Option<String>,
    pub cold_dialogue: Option<Vec<Value>>,
}
#[derive(FromMysqlRow)]
struct User {
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_preferences")]
    preferences: String,
}

impl ContextData {
    pub(super) fn history_limit(&self) -> i64 {
        history_limit(self.preserve_history, &self.spec)
    }
}

/// TaskCreationParams.__post_init__ treats a supplied model ID as an
/// override, including a model inherited from a rental's source.
fn task_model(spec: &Value) -> (Option<&str>, bool) {
    let model = spec["modelRef"]["name"]
        .as_str()
        .filter(|name| !name.is_empty());
    let force_override =
        model.is_some() || (spec["modelRef"].is_object() && spec["forceOverrideBotModel"] == true);
    (model, force_override)
}

fn history_limit(preserve_history: bool, spec: &Value) -> i64 {
    if preserve_history {
        spec["historyMessageCount"]
            .as_i64()
            .unwrap_or(10)
            .clamp(0, 50)
    } else {
        0
    }
}

#[cfg(test)]
mod history_window_tests {
    use super::*;

    #[test]
    fn subscription_history_limits_match_the_validated_schema_bounds() {
        assert_eq!(history_limit(true, &json!({})), 10);
        for (configured, expected) in [(0, 0), (20, 20), (50, 50), (10000, 50), (-1, 0)] {
            let spec = json!({"historyMessageCount": configured});
            assert_eq!(history_limit(true, &spec), expected);
            assert_eq!(history_limit(false, &spec), 0);
        }
    }
}
/// `db.query(User).filter(User.id == user_id).first()` in
/// `_load_subscription_execution_objects`; the row carries both the display
/// name and the preferences document the request builder reads.
async fn load_user<M: Mysql>(mysql: &M, user_id: i64) -> Result<Option<User>> {
    Ok(mysql
        .fetch_optional(
            wegent_identity::user_reader::USER_BY_ID_QUERY.replace('?', &user_id.to_string()),
            (),
        )
        .await?)
}
#[cfg(test)]
#[path = "subscription_context/rental_tests.rs"]
mod rental_tests;

async fn active_subscription<M: Mysql>(mysql: &M, id: i64) -> Result<Option<Subscription>> {
    Ok(mysql
        .fetch_optional(
            model::subscription_statement(true).replace('?', &id.to_string()),
            (),
        )
        .await?)
}

struct ExecutionInputs {
    subscription: Subscription,
    source: Option<Subscription>,
    execution: Execution,
}

async fn load_inputs<M: Mysql>(
    mysql: &M,
    subscription_id: i64,
    execution_id: i64,
) -> Result<Option<ExecutionInputs>> {
    let Some(subscription) = active_subscription(mysql, subscription_id).await? else {
        return Ok(None);
    };
    // Rental eligibility is resolved before accessing the execution.
    let internal = &subscription.json.0["_internal"];
    let source = if internal["is_rental"] == true {
        let Some(id) = internal["source_subscription_id"]
            .as_i64()
            .filter(|id| *id > 0)
        else {
            return Ok(None);
        };
        let Some(source) = active_subscription(mysql, id).await? else {
            return Ok(None);
        };
        if source.json.0["spec"]["visibility"] != "market" {
            return Ok(None);
        }
        Some(source)
    } else {
        None
    };
    let Some(execution): Option<Execution> = mysql
        .fetch_optional(
            model::execution_status_read().replace('?', &execution_id.to_string()),
            (),
        )
        .await?
    else {
        return Ok(None);
    };
    if execution.subscription_id != subscription_id || execution.user_id != subscription.user_id {
        bail!("Subscription execution identity does not match")
    }
    Ok(Some(ExecutionInputs {
        subscription,
        source,
        execution,
    }))
}

pub(super) async fn load(
    app: &AppState,
    subscription_id: i64,
    execution_id: i64,
) -> Result<Option<ContextData>> {
    let Some(ExecutionInputs {
        subscription,
        source,
        execution,
    }) = load_inputs(&app.mysql, subscription_id, execution_id).await?
    else {
        return Ok(None);
    };
    let mut spec = subscription.json.0["spec"].clone();
    let internal = &subscription.json.0["_internal"];
    let rental = source.is_some();
    let effective = source.as_ref().unwrap_or(&subscription);
    if rental {
        let original = &effective.json.0["spec"];
        for key in [
            "teamRef",
            "promptTemplate",
            "workspaceRef",
            "retryCount",
            "timeoutSeconds",
        ] {
            spec[key] = original[key].clone()
        }
        if spec["modelRef"].is_null() {
            spec["modelRef"] = original["modelRef"].clone()
        }
        spec["preserveHistory"] = json!(false);
    }
    let team_id = effective.json.0["_internal"]["team_id"]
        .as_i64()
        .unwrap_or(0);
    let columns = model::kind_projection();
    let Some(team): Option<resolution::KindRow> = app.mysql.fetch_optional(
        format!("SELECT {columns} FROM kinds WHERE kinds.id = {team_id} AND kinds.kind = 'Team' AND kinds.is_active = true LIMIT 1"),
        (),
    ).await? else {
        return Ok(None);
    };
    let Some(user) = load_user(&app.mysql, subscription.user_id).await? else {
        return Ok(None);
    };
    let workspace = if let Some(id) = effective.json.0["_internal"]["workspace_id"]
        .as_i64()
        .filter(|v| *v > 0)
    {
        let row = app
            .task_store
            .list_tasks_by_ids(&[id])
            .await?
            .into_iter()
            .find(|row| {
                wegent_task_store::projection::task_column::<String>(row, "kind").as_deref()
                    == Some("Workspace")
                    && wegent_task_store::projection::task_column::<i64>(row, "is_active")
                        == Some(1)
            });
        row.as_ref()
            .and_then(|row| wegent_task_store::projection::task_column::<Json<Value>>(row, "json"))
            .map(|v| v.0["spec"]["repository"].clone())
            .unwrap_or(json!({}))
    } else {
        json!({})
    };
    let device = if spec["executionTarget"]["type"]
        .as_str()
        .unwrap_or("managed")
        != "managed"
    {
        Some(
            spec["executionTarget"]["device_id"]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .context("Subscription is missing execution target device_id")?
                .into(),
        )
    } else {
        None
    };
    let preserve_history = !rental && spec["preserveHistory"] == true;
    let bound_task = if preserve_history {
        internal["bound_task_id"].as_i64().unwrap_or(0)
    } else {
        0
    };
    Ok(Some(ContextData {
        subscription,
        execution,
        team,
        spec,
        username: user.user_name,
        preferences: user.preferences,
        workspace,
        preserve_history,
        bound_task,
        device,
        cold_dialogue: None,
    }))
}
pub(super) fn title(name: &str, prompt: &str) -> String {
    if prompt.is_empty() {
        return format!("[Subscription] {name}");
    }
    let prefix = prompt.chars().take(50).collect::<String>();
    format!(
        "[Subscription] {name}: {prefix}{}",
        if prompt.chars().count() > 50 {
            "..."
        } else {
            ""
        }
    )
}
#[path = "subscription_context/resume.rs"]
mod resume;
pub(super) use resume::reload_history;
pub(super) use resume::target_changed;

pub(super) fn execution_owns_placement(task: &Value, execution: i64) -> bool {
    session_start_message_id(task).is_none()
        || task["metadata"]["labels"]["backgroundExecutionId"]
            .as_str()
            .and_then(|id| id.parse().ok())
            == Some(execution)
}

pub(super) async fn verify_execution_target(
    tx: &mut MysqlTransactionService,
    data: &ContextData,
) -> Result<()> {
    let current: Option<(Option<Json<Value>>,)> = tx
        .fetch_optional(
            "SELECT JSON_EXTRACT(json, '$.spec.executionTarget') FROM kinds \
             WHERE id=? AND user_id=? AND kind='Subscription' AND is_active=true FOR SHARE",
            (data.subscription.id, data.subscription.user_id),
        )
        .await?;
    let (target,) = current.context("subscription disappeared before switching devices")?;
    if target.map_or(Value::Null, |target| target.0) != data.spec["executionTarget"] {
        bail!("subscription target changed before switching devices");
    }
    Ok(())
}

pub(super) async fn create(
    app: &AppState,
    data: &mut ContextData,
) -> Result<(
    session::ChatSessionSetup,
    resolution::TeamBots,
    resolution::KindRow,
)> {
    if data.bound_task > 0 {
        return resume::create(app, data).await;
    }
    let (bots, bot) = super::execution::bots(app, data).await?;
    let display = data.spec["displayName"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or(&data.subscription.name);
    let title = title(display, &data.execution.prompt);
    let ws = &data.workspace;
    let shell = session::InitialSession::new(true).await?;
    let writes = shell.writes();
    let (model_id, force_override_bot_model) = task_model(&data.spec);
    let input = session::SetupChatSessionInput {
        user_id: data.subscription.user_id,
        owner_user_id: data.subscription.user_id.try_into()?,
        continuation: None,
        pipeline: data.team.json.0["spec"]["collaborationModel"] == "pipeline",
        history_window: Some(data.history_limit()),
        deferred_history_limit: None,
        form_lock: None,
        team_id: data.team.id,
        bot_ids: &bots.bot_ids,
        create_assistant: true,
        model_override_type: None,
        model_options: None,
        input_text: &data.execution.prompt,
        user_result: None,
        additional_skills: &[],
        crd: TaskCrdInput {
            knowledge_base_refs: &[],
            task_id: 0,
            team_name: &data.team.name,
            team_namespace: &data.team.namespace,
            team_user_id: data.team.user_id,
            message: &data.execution.prompt,
            title: Some(&title),
            task_type: data.device.as_ref().map(|_| "task"),
            source: "chat_shell",
            project_id: 0,
            api_key_name: None,
            model_id,
            force_override_bot_model,
            is_group_chat: false,
            is_api_call: false,
            auto_delete_executor: None,
            omit_mcp_binary_output: false,
            device_id: data.device.as_deref(),
            git_workspace: ws["gitUrl"].as_str().is_some_and(|v| !v.is_empty()),
            created_at: &shell.crd_created,
            updated_at: &shell.crd_updated,
        },
        repository: WorkspaceRepository {
            git_url: ws["gitUrl"].as_str().unwrap_or(""),
            git_repo: ws["gitRepo"].as_str().unwrap_or(""),
            git_repo_id: ws["gitRepoId"].as_i64().unwrap_or(0),
            git_domain: ws["gitDomain"].as_str().unwrap_or(""),
            branch_name: ws["branchName"].as_str().unwrap_or(""),
        },
        client_origin: "frontend",
        project_id: 0,
        created_at: &shell.created,
        updated_at: &shell.updated,
        completed_at: &shell.user_completed,
    };
    // The Source's `SessionLocal` runs the whole session setup in one
    // transaction and commits it when setup returns; `brz-mysql` owns the
    // savepoints, so that transaction is explicit here.
    let mut setup = transaction_outcome::run(
        &app.mysql,
        async |transaction| {
            let setup =
                session::setup_with_writes(app.task_store.as_ref(), transaction, &input, &writes)
                    .await?;
            // The assistant insert releases its savepoint before the enclosing
            // session commits. The metrics hook uses the database creation time.
            if let (Some(redis), Some(created)) = (app.redis.as_ref(), setup.assistant_created_at)
                && let Err(error) = crate::task_run_metrics::record_inserted_assistant_subtask(
                    redis,
                    setup.assistant_subtask_id,
                    created,
                )
                .await
            {
                tracing::warn!(%error, "subscription task metrics publish failed");
            }
            Ok(Completion::Commit(setup))
        },
        crate::http_compat::FastApiError::internal,
    )
    .await
    .map_err(|e| anyhow::anyhow!("Subscription task creation failed: {e:?}"))?;
    let tables = app.task_store.message_edit_tables(setup.task_id).await?;
    finish_creation(app, data, &mut setup, &tables, false).await?;
    Ok((setup, bots, bot))
}

async fn finish_creation(
    app: &AppState,
    data: &mut ContextData,
    setup: &mut session::ChatSessionSetup,
    tables: &wegent_task_store::task_store::MessageEditTables,
    already_subscription: bool,
) -> Result<()> {
    // Reload the committed session on the writer before exposing it to
    // execution. Missing or detached rows cannot be linked to a subscription.
    transaction_outcome::run(
        &app.mysql,
        async |tx| {
            let task = resume::refresh_task(tx, tables, setup.task_id)
                .await?
                .context("subscription task missing after commit")?;
            if wegent_task_store::projection::task_column::<i64>(&task, "user_id")
                != Some(data.subscription.user_id)
            {
                bail!("subscription task owner changed");
            }
            for id in [setup.user_subtask_id, setup.assistant_subtask_id] {
                let subtask = resume::refresh_subtask(tx, tables, id)
                    .await?
                    .context("subscription subtask missing after commit")?;
                if subtask.get_required::<i64>("task_id")? != setup.task_id {
                    bail!("subscription subtask detached after commit");
                }
            }
            Ok(Completion::Commit(()))
        },
        || anyhow::anyhow!("subscription session refresh failed"),
    )
    .await?;
    if data.preserve_history && data.bound_task == 0 {
        app.mysql.with_transaction(async|tx|{tx.execute("UPDATE kinds SET json=JSON_SET(json,'$._internal.bound_task_id',?),updated_at=UTC_TIMESTAMP() WHERE id=? AND kind='Subscription'",(setup.task_id,data.subscription.id)).await?;Ok(())}).await?;
    }
    let rows = SessionRows {
        task: crate::task_store_statements::task_by_id_labeled_refresh_statement(&tables.tasks)
            .replacen('?', &setup.task_id.to_string(), 1),
        subtask: crate::task_store_statements::subtask_by_id_labeled_refresh_statement(
            &tables.subtasks,
        ),
        user: wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY.replacen(
            '?',
            &data.subscription.user_id.to_string(),
            1,
        ),
        team: model::kind_by_id_statement().replacen('?', &data.team.id.to_string(), 1),
        execution: model::execution_by_id().replacen('?', &data.execution.id.to_string(), 1),
    };
    transaction_outcome::run(
        &app.mysql,
        async |tx| {
            let assistant = resume::refresh_subtask(tx, tables, setup.assistant_subtask_id)
                .await?
                .context("assistant subtask missing before labelling")?;
            if assistant.get_required::<i64>("task_id")? != setup.task_id {
                bail!("assistant subtask detached before labelling");
            }
            let user: User = tx.fetch_one(&rows.user, ()).await?;
            // schedule_chat_memory_save touches the newly committed user message
            // and the newest completed turns before the history cache lookup.
            let mut refreshed = std::collections::HashMap::new();
            let memory = crate::socketio::chat_send::is_memory_enabled_for_user(&user.preferences);
            if memory
                || data.spec["knowledgeBaseRefs"]
                    .as_array()
                    .is_some_and(|r| !r.is_empty())
                || data.execution.inbox_message_id > 0
            {
                rows.load_subtask(tx, setup.task_id, setup.user_subtask_id)
                    .await?;
            }
            if memory {
                for previous in setup.memory_history.iter().flatten() {
                    // Parent rows were already hydrated on their own shard.
                    if previous.get_at::<i64>(2)? != setup.task_id {
                        continue;
                    }
                    let id = previous.get_at::<i64>(0)?;
                    let row = rows.load_subtask(tx, setup.task_id, id).await?;
                    refreshed.insert(id, row);
                }
                data.team = tx.fetch_one(&rows.team, ()).await?;
            }
            if data.preserve_history && !setup.existing_subtasks.is_empty() {
                let dialogue = super::history::initialize(
                    app,
                    tx,
                    &rows,
                    setup.task_id,
                    &setup.existing_subtasks,
                    refreshed,
                )
                .await?;
                if session_start_message_id(&setup.task_json) == Some(setup.user_message_id) {
                    data.cold_dialogue = dialogue.and_then(super::history::retain_replay_messages);
                }
            }
            link_contexts(tx, data, setup).await?;
            let current: Execution = tx.fetch_one(&rows.execution, ()).await?;
            if current.user_id != data.subscription.user_id
                || current.subscription_id != data.subscription.id
                || current.task_id != 0
                || !matches!(current.status.as_str(), "PENDING" | "RUNNING" | "RETRYING")
            {
                bail!("subscription execution is no longer available for linking");
            }
            // Label the current task document while holding the same row lock
            // used to write a new placement and insert its message pair.
            let task = tx
                .fetch_one(
                    task_for_update_first_statement(&tables.tasks),
                    (setup.task_id,),
                )
                .await?;
            let mut payload = task_document(&task, data.subscription.user_id)?;
            if session_start_message_id(&setup.task_json) != session_start_message_id(&payload)
                || !execution_owns_placement(&payload, data.execution.id)
            {
                bail!("subscription execution placement changed before linking");
            }
            labels(&mut payload, data.subscription.id, data.execution.id);
            let _json_updated = chrono::Local::now();
            let active = if already_subscription {
                ""
            } else {
                " is_active=2,"
            };
            let labelled_at = chrono::Local::now();
            let sql = render_source_text(
                &format!(
                    "UPDATE {} SET json=?,{active} updated_at=? WHERE {}.id = ?",
                    tables.tasks, tables.tasks
                ),
                &[
                    StatementArg::Str(python_dumps(&payload)),
                    StatementArg::DateTime(labelled_at.naive_local()),
                    StatementArg::Int(setup.task_id),
                ],
            )?;
            tx.execute(sql, ()).await?;
            Ok(Completion::Commit(()))
        },
        || anyhow::anyhow!("failed to label subscription task"),
    )
    .await?;

    // SQLAlchemy expires the task on commit. The execution link then
    // refreshes only the columns not assigned by _link_task_to_execution.
    transaction_outcome::run(&app.mysql, async |tx|{
        let task = tx.fetch_one(&rows.task, ()).await?;
        setup.task_json = task_document(&task, data.subscription.user_id)?;
        let started = chrono::Utc::now();
        let existing: brz_mysql::MysqlRow = tx.fetch_one(link_refresh(data.execution.id), ()).await?;
        if existing.get_required::<i64>("background_executions_user_id")? != data.subscription.user_id
            || existing.get_required::<i64>("background_executions_subscription_id")? != data.subscription.id {
            bail!("subscription execution owner changed before link");
        }
        let updated = chrono::Utc::now();
        let sql = render_source_text(
            "UPDATE background_executions SET task_id=?, status=?, started_at=?, updated_at=? WHERE background_executions.id = ?",
            &[StatementArg::Int(setup.task_id), StatementArg::Str("RUNNING".into()), StatementArg::DateTime(started.naive_utc()), StatementArg::DateTime(updated.naive_utc()),StatementArg::Int(data.execution.id)],
        )?;
        tx.execute(sql,()).await?;
        Ok(Completion::Commit(()))
    }, || anyhow::anyhow!("failed to link subscription execution")).await?;
    transaction_outcome::run(
        &app.mysql,
        async |tx| {
            rows.refresh_dispatch(tx, data, setup).await?;
            Ok(Completion::Rollback(()))
        },
        || anyhow::anyhow!("failed to refresh subscription dispatch"),
    )
    .await
}

fn task_document(task: &brz_mysql::MysqlRow, owner: i64) -> Result<Value> {
    if task_column::<i64>(task, "user_id") != Some(owner) {
        bail!("subscription task owner changed");
    }
    Ok(task_column::<Json<Value>>(task, "json")
        .context("missing subscription task CRD")?
        .0)
}

fn link_refresh(id: i64) -> String {
    let columns = model::EXECUTION_COLUMNS
        .split(',')
        .filter(|name| !matches!(*name, "task_id" | "status" | "started_at"))
        .map(|name| format!("background_executions.{name} AS background_executions_{name}"))
        .collect::<Vec<_>>()
        .join(", ");
    format!("SELECT {columns} FROM background_executions WHERE background_executions.id = {id}")
}

/// These statements reload expired ORM rows after each commit. Read the
/// committed identities once more before handing a session to another worker.
pub(super) struct SessionRows {
    task: String,
    subtask: String,
    user: String,
    team: String,
    execution: String,
}

impl SessionRows {
    pub(super) async fn load_subtask(
        &self,
        tx: &mut MysqlTransactionService,
        task: i64,
        id: i64,
    ) -> Result<brz_mysql::MysqlRow> {
        let row: brz_mysql::MysqlRow = tx
            .fetch_one(self.subtask.replacen('?', &id.to_string(), 1), ())
            .await?;
        let index = crate::task_store_statements::subtask_column_index("task_id")
            .context("missing task_id column")?;
        if row.get_at::<i64>(index)? != task {
            bail!("subscription subtask no longer belongs to the committed task");
        }
        Ok(row)
    }

    /// A memory read in the same transaction already refreshed this ORM row.
    pub(super) async fn history_subtask(
        &self,
        tx: &mut MysqlTransactionService,
        task: i64,
        id: i64,
        refreshed: &mut std::collections::HashMap<i64, brz_mysql::MysqlRow>,
    ) -> Result<brz_mysql::MysqlRow> {
        match refreshed.remove(&id) {
            Some(row) => Ok(row),
            None => self.load_subtask(tx, task, id).await,
        }
    }

    async fn refresh_dispatch(
        &self,
        tx: &mut MysqlTransactionService,
        data: &mut ContextData,
        setup: &mut session::ChatSessionSetup,
    ) -> Result<()> {
        data.team = tx.fetch_one(&self.team, ()).await?;
        let subscription: Subscription = tx
            .fetch_one(
                model::kind_by_id_statement().replacen('?', &data.subscription.id.to_string(), 1),
                (),
            )
            .await?;
        data.execution = tx.fetch_one(&self.execution, ()).await?;
        if subscription.user_id != data.subscription.user_id
            || data.execution.task_id != setup.task_id
            || data.execution.subscription_id != subscription.id
            || data.execution.user_id != subscription.user_id
        {
            bail!("subscription execution link changed before dispatch")
        }
        data.subscription = subscription;
        let task = tx.fetch_one(&self.task, ()).await?;
        setup.task_json = task_document(&task, data.subscription.user_id)?;
        self.load_subtask(tx, setup.task_id, setup.assistant_subtask_id)
            .await?;
        let user: User = tx.fetch_one(&self.user, ()).await?;
        data.username = user.user_name;
        data.preferences = user.preferences;
        self.load_subtask(tx, setup.task_id, setup.user_subtask_id)
            .await?;
        Ok(())
    }
}

pub(super) async fn pending_session(
    app: &AppState,
    data: &ContextData,
) -> Result<Option<session::ChatSessionSetup>> {
    let tables = app.task_store.table_templates();
    let mysql = app
        .mysql
        .route(crate::task_routing::ByTaskId(data.execution.task_id as u64));
    let task: Option<brz_mysql::MysqlRow> = mysql.fetch_optional(format!("SELECT json FROM {} WHERE id=? AND user_id=? AND kind='Task' AND is_active IN (1,2)",tables.tasks),(data.execution.task_id,data.subscription.user_id)).await?;
    let Some(task) = task else { return Ok(None) };
    let task = task.get_at::<Json<Value>>(0)?.0;
    if task["metadata"]["labels"]["backgroundExecutionId"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        != Some(data.execution.id)
    {
        return Ok(None);
    }
    let assistant: Option<brz_mysql::MysqlRow> = mysql.fetch_optional(format!("SELECT id,message_id,parent_id,executor_name,executor_namespace,created_at FROM {} WHERE task_id=? AND user_id=? AND role='ASSISTANT' AND status='PENDING' ORDER BY message_id DESC LIMIT 1",tables.subtasks),(data.execution.task_id,data.subscription.user_id)).await?;
    let Some(assistant) = assistant else {
        return Ok(None);
    };
    let parent = assistant.get_at::<i64>(2)?;
    let user: Option<brz_mysql::MysqlRow> = mysql.fetch_optional(format!("SELECT id FROM {} WHERE task_id=? AND user_id=? AND role='USER' AND message_id=? LIMIT 1",tables.subtasks),(data.execution.task_id,data.subscription.user_id,parent)).await?;
    let Some(user) = user else { return Ok(None) };
    // The resumed execution reuses this Task row (`session.task` in the
    // source), so the builder gets the effective `project_id` through the same
    // carrier the responses path uses. The flow already selected the CRD, so
    // `_merge_project_workspace`'s label fallback is the applicable one here.
    let workspace_project_id = session::resumed_project_id(None, &task);
    Ok(Some(session::ChatSessionSetup {
        task_json: task,
        workspace_project_id,
        // The background subscription flow does not run the memory step; its
        // projection does not read the physical project column.
        raw_project_id: None,
        task_id: data.execution.task_id,
        workspace_id: 0,
        user_subtask_id: user.get_at(0)?,
        assistant_subtask_id: assistant.get_at(0)?,
        assistant_message_id: assistant.get_at(1)?,
        // The assistant row's parent is the user subtask's message id.
        user_message_id: parent,
        assistant_executor_name: assistant.get_at(3)?,
        assistant_executor_namespace: assistant.get_at(4)?,
        // The projection does not read `executor_deleted_at`; the follow-up
        // stage's assistant row is the one this request just selected.
        assistant_executor_deleted: false,
        assistant_created_at: assistant.get_at(5)?,
        existing_subtasks: Vec::new(),
        memory_history: None,
    }))
}
fn materialize_task_defaults(value: &mut Value) {
    // Task.model_dump(mode="json") materializes absent optional fields.
    for (section, keys) in [
        ("metadata", &["displayName"][..]),
        (
            "spec",
            &[
                "knowledgeBaseRefs",
                "knowledgeBaseScopes",
                "device_id",
                "execution",
                "fork",
                "currentStage",
            ][..],
        ),
        (
            "status",
            &[
                "message",
                "result",
                "completedAt",
                "subTasks",
                "app",
                "archive",
            ][..],
        ),
    ] {
        if let Some(object) = value[section].as_object_mut() {
            for key in keys {
                object.entry(*key).or_insert(Value::Null);
            }
        }
    }
    if let Some(spec) = value["spec"].as_object_mut() {
        spec.entry("externalKnowledgeRefs")
            .or_insert_with(|| json!([]));
    }
}

pub(crate) fn labels(value: &mut Value, subscription: i64, execution: i64) {
    materialize_task_defaults(value);
    let labels = &mut value["metadata"]["labels"];
    labels["type"] = json!("subscription");
    labels["userInteracted"] = json!("false");
    labels["subscriptionId"] = json!(subscription.to_string());
    labels["executionId"] = json!(execution.to_string());
    labels["backgroundExecutionId"] = json!(execution.to_string());
    if value["spec"]["device_id"]
        .as_str()
        .is_some_and(|v| !v.is_empty())
    {
        value["metadata"]["labels"]["taskType"] = json!("task")
    }
}
async fn link_contexts(
    tx: &mut MysqlTransactionService,
    data: &ContextData,
    setup: &session::ChatSessionSetup,
) -> Result<()> {
    if let Some(refs) = data.spec["knowledgeBaseRefs"].as_array() {
        for reference in refs {
            let query = format!(
                "SELECT {} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = ? AND kinds.namespace = ? AND kinds.is_active = true",
                model::kind_projection()
            );
            let sql = render_source_text(
                &query,
                &[
                    StatementArg::Int(data.subscription.user_id),
                    StatementArg::Str("KnowledgeBase".into()),
                    StatementArg::Str(reference["namespace"].as_str().unwrap_or("default").into()),
                ],
            )?;
            let rows: Vec<brz_mysql::MysqlRow> = tx.fetch_all(sql, ()).await?;
            for row in rows {
                let value = row.get_at::<Json<Value>>(5)?.0;
                if value["spec"]["name"] != reference["name"] {
                    continue;
                }
                let id = row.get_at::<i64>(0)?;
                let name = reference["name"].as_str().unwrap_or("");
                tx.execute("INSERT INTO subtask_contexts (subtask_id,user_id,context_type,name,status,error_message,binary_data,image_base64,extracted_text,text_length,type_data,created_at,updated_at) VALUES (?,?,'knowledge_base',?,'ready','',X'','','',0,?,NOW(),NOW())",(setup.user_subtask_id,data.subscription.user_id,name,Json(json!({"knowledge_id":id,"name":name})))).await?;
                break;
            }
        }
    }
    if data.execution.inbox_message_id > 0 {
        let message: Option<brz_mysql::MysqlRow> = tx
            .fetch_optional(
                "SELECT content_snapshot FROM queue_messages WHERE id=?",
                (data.execution.inbox_message_id,),
            )
            .await?;
        if let Some(message) = message {
            let snapshots = message.get_at::<Json<Value>>(0)?.0;
            for snapshot in snapshots.as_array().into_iter().flatten() {
                for id in snapshot["attachmentContextIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| {
                        v.as_i64()
                            .or_else(|| v.as_str().and_then(|v| v.parse().ok()))
                    })
                {
                    tx.execute("UPDATE subtask_contexts SET subtask_id=?,updated_at=NOW() WHERE id=? AND user_id=? AND context_type='attachment'",(setup.user_subtask_id,id,data.subscription.user_id)).await?;
                }
            }
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn execution_link_refresh_excludes_only_the_three_assigned_fields() {
        let sql = link_refresh(17);
        assert!(sql.ends_with("WHERE background_executions.id = 17"));
        for column in model::EXECUTION_COLUMNS.split(',') {
            let selected = sql.contains(&format!("background_executions.{column} AS "));
            assert_eq!(
                selected,
                !matches!(column, "task_id" | "status" | "started_at"),
                "{column}"
            );
        }
    }

    #[tokio::test]
    async fn cold_history_skips_refreshed_memory_rows_even_for_sparse_overlap() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let db = MysqlRows::start(|sql| {
            let id = sql.split_whitespace().last().unwrap().parse().unwrap();
            vec![
                ("id", Cell::I64(id)),
                ("user_id", Cell::I64(2)),
                ("task_id", Cell::I64(7)),
            ]
        })
        .await;
        let rows = SessionRows {
            task: String::new(),
            user: String::new(),
            team: String::new(),
            execution: String::new(),
            subtask: "SELECT id, user_id, task_id FROM subtasks WHERE id = ?".into(),
        };
        db.mysql
            .with_transaction(async |tx| {
                let mut refreshed = std::collections::HashMap::new();
                for id in [4, 2] {
                    refreshed.insert(id, rows.load_subtask(tx, 7, id).await.unwrap());
                }
                for id in 1..=4 {
                    let row = rows
                        .history_subtask(tx, 7, id, &mut refreshed)
                        .await
                        .unwrap();
                    assert_eq!(row.get_at::<i64>(0)?, id);
                }
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(
            db.queries(),
            [4, 2, 1, 3].map(|id| rows.subtask.replace('?', &id.to_string()))
        );
    }

    #[test]
    fn explicit_and_inherited_models_override_the_bot_for_new_and_resumed_tasks() {
        for force in [false, true] {
            let spec = json!({"modelRef":{"name":"selected"},"forceOverrideBotModel":force});
            let (model, override_bot) = task_model(&spec);
            assert_eq!((model, override_bot), (Some("selected"), true));
            let mut task = json!({"metadata":{"labels":{}}});
            crate::responses::create::continuation::apply_request_labels(
                &mut task,
                model,
                override_bot,
                None,
            );
            assert_eq!(task["metadata"]["labels"]["forceOverrideBotModel"], "true");
        }
        assert_eq!(
            task_model(&json!({"forceOverrideBotModel":true})),
            (None, false)
        );
        assert_eq!(task_model(&json!({"modelRef":{"name":""}})), (None, false));
    }

    #[test]
    fn subscription_labels_preserve_explicit_fields_and_materialize_schema_defaults() {
        let mut doc = json!({"metadata":{"labels":{}},"spec":{"fork":{"source":"parent"}},"status":{"message":"pending"}});
        labels(&mut doc, 12, 34);
        assert_eq!(doc["metadata"].get("displayName"), Some(&Value::Null));
        assert_eq!(doc["spec"]["externalKnowledgeRefs"], json!([]));
        assert_eq!(doc["spec"]["fork"]["source"], "parent");
        assert_eq!(doc["status"]["message"], "pending");
        assert_eq!(doc["status"].get("archive"), Some(&Value::Null));
        assert_eq!(doc["metadata"]["labels"]["executionId"], "34");
        assert_eq!(doc["metadata"]["labels"]["subscriptionId"], "12");
    }

    #[test]
    fn unicode_title_and_reused_labels_keep_existing_fields() {
        assert_eq!(title("日报", "你好"), "[Subscription] 日报: 你好");
        let mut value =
            json!({"metadata":{"labels":{"modelId":"model"}},"spec":{"device_id":"device"}});
        labels(&mut value, 7, 8);
        assert_eq!(value["metadata"]["labels"]["modelId"], "model");
        assert_eq!(value["metadata"]["labels"]["taskType"], "task");
        assert_eq!(value["metadata"]["labels"]["backgroundExecutionId"], "8");
    }

    /// The subscription builder must read the same `User` row the source
    /// loads, including `preferences`: `_build_skill_data`'s user-managed
    /// provider branch reads `user.preferences`, so the subscription request
    /// cannot pass an absent document while the Python path passes the stored
    /// one.
    #[tokio::test]
    async fn user_read_carries_the_preferences_document() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let user = load_user(&mysql, 42).await.expect("read");
        assert!(user.is_none());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(
            queries[0].sql,
            wegent_identity::user_reader::USER_BY_ID_QUERY.replace('?', "42")
        );
        assert_eq!(queries[0].args, 0);
    }
}
