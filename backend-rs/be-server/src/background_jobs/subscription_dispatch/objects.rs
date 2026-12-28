//! Load, refresh and detach the execution inputs before compiling a subscription.
use super::super::model;
use super::{ChatSessionSetup, ContextData, KindRow};
use crate::task_store::TaskStore;
use crate::{
    task_store_statements as statements,
    transaction_outcome::{self, Completion},
};
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction};
use serde_json::Value;
use std::sync::Arc;
use wegent_identity::user_reader::{USER_BY_ID_QUERY, USER_ENTITY_BY_ID_QUERY};
use wegent_task_store::{
    projection::task_column, task_store_project::task_by_id_refresh_statement,
};

pub(super) struct Objects {
    pub task: Value,
    pub project_id: i64,
    pub team: KindRow,
    pub user_name: String,
    pub role: String,
    pub preferences: String,
    pub git_info: Value,
    pub bot_ids: Vec<i64>,
    pub message_id: i64,
    pub executor_name: String,
    pub executor_namespace: String,
    pub executor_deleted: bool,
}

fn subtask_refresh(table: &str) -> String {
    let projection = statements::subtask_projection(table);
    let flat = projection
        .split(", ")
        .map(|column| column.split(" AS ").next().unwrap_or(column))
        .collect::<Vec<_>>()
        .join(", ");
    format!("SELECT {flat} \nFROM {table} \nWHERE {table}.id = ?")
}

pub(super) async fn load(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    data: &ContextData,
    setup: &ChatSessionSetup,
) -> Result<Option<Objects>> {
    let tables = task_store.message_edit_tables(setup.task_id).await?;
    transaction_outcome::run(
        mysql,
        async |tx| {
            let objects = load_on(tx, &tables, data, setup).await?;
            Ok(Completion::Rollback(objects))
        },
        || anyhow::anyhow!("subscription execution object refresh failed"),
    )
    .await
}

async fn load_on<T: MysqlTransaction>(
    tx: &mut T,
    tables: &wegent_task_store::task_store_edit::MessageEditTables,
    data: &ContextData,
    setup: &ChatSessionSetup,
) -> Result<Option<Objects>> {
    let task_id = setup.task_id.to_string();
    let assistant_id = setup.assistant_subtask_id.to_string();
    let user_id = data.subscription.user_id.to_string();
    let team_id = data.team.id;
    let task: Option<MysqlRow> = tx
        .fetch_optional(
            format!(
                "{} \n LIMIT 1",
                statements::task_by_id_labeled_refresh_statement(&tables.tasks)
                    .replace('?', &task_id)
            ),
            (),
        )
        .await?;
    let assistant: Option<MysqlRow> = tx
        .fetch_optional(
            statements::subtask_by_id_statement(&tables.subtasks).replace('?', &assistant_id),
            (),
        )
        .await?;
    let team_query = format!(
        "SELECT {} \nFROM kinds \nWHERE kinds.id = {team_id} AND kinds.kind = 'Team' \n LIMIT 1",
        model::kind_projection()
    );
    let team: Option<MysqlRow> = tx.fetch_optional(team_query, ()).await?;
    let user: Option<MysqlRow> = tx
        .fetch_optional(USER_BY_ID_QUERY.replace('?', &user_id), ())
        .await?;
    if task
        .as_ref()
        .and_then(|row| task_column::<String>(row, "kind"))
        .as_deref()
        != Some("Task")
        || assistant.is_none()
        || team.is_none()
        || user.is_none()
    {
        tracing::error!(
            task_id = setup.task_id,
            execution_id = data.execution.id,
            "Missing subscription execution objects"
        );
        return Ok(None);
    }
    let task: MysqlRow = tx
        .fetch_optional(
            task_by_id_refresh_statement(&tables.tasks).replace('?', &task_id),
            (),
        )
        .await?
        .context("subscription task disappeared")?;
    let assistant: MysqlRow = tx
        .fetch_optional(
            subtask_refresh(&tables.subtasks).replace('?', &assistant_id),
            (),
        )
        .await?
        .context("subscription assistant disappeared")?;
    let team: MysqlRow = tx
        .fetch_optional(
            statements::kind_by_id_flat_statement().replace('?', &team_id.to_string()),
            (),
        )
        .await?
        .context("subscription team disappeared")?;
    let user: MysqlRow = tx
        .fetch_optional(USER_ENTITY_BY_ID_QUERY.replace('?', &user_id), ())
        .await?
        .context("subscription user disappeared")?;
    if user.get_required::<i8>("is_active")? == 0 {
        anyhow::bail!("inactive subscription caller");
    }
    Ok(Some(Objects {
        task: task.get_required::<Json<Value>>("json")?.0,
        project_id: task.get_required("project_id")?,
        team: KindRow {
            id: team.get_required("id")?,
            user_id: team.get_required("user_id")?,
            kind: team.get_required("kind")?,
            name: team.get_required("name")?,
            namespace: team.get_required("namespace")?,
            json: team.get_required("json")?,
            is_active: team.get_required("is_active")?,
            created_at: team.get("created_at")?,
            updated_at: team.get("updated_at")?,
        },
        role: user.get_required("role")?,
        user_name: user.get_required("user_name")?,
        preferences: user.get_required("preferences")?,
        git_info: user
            .get::<Json<Value>>("git_info")?
            .map(|v| v.0)
            .unwrap_or_default(),
        bot_ids: assistant.get_required::<Json<Vec<i64>>>("bot_ids")?.0,
        message_id: assistant.get_required("message_id")?,
        executor_name: assistant.get_required("executor_name")?,
        executor_namespace: assistant.get_required("executor_namespace")?,
        executor_deleted: assistant.get_required::<i64>("executor_deleted_at")? > 0,
    }))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn assistant_refresh_uses_unlabelled_qualified_columns() {
        let sql = subtask_refresh("subtasks_0001");
        assert!(sql.contains("subtasks_0001.`role`"));
        assert!(sql.ends_with("WHERE subtasks_0001.id = ?"));
        assert!(!sql.contains(" AS "));
    }
}
