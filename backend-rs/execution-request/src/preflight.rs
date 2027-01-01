// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The dependency reads the create flow performs before it resolves the bot's
//! model.
//!
//! The source runs two read groups ahead of `TaskRequestBuilder.build`'s
//! `_get_model_config` (`request_builder.py:324`):
//!
//! * `prepare_execution_request`'s guarded generation-context enrichment
//!   (`chat/trigger/request_preparation.py:868-878`): the current subtask's
//!   attachment contexts and the task's ready attachments, only when
//!   a registered hook consumes them;
//! * `_build_workspace` (`request_builder.py:286`, `:2970-3039`): the Task's
//!   `workspaceRef` through `task_store.get_workspace_by_ref`, then the
//!   guarded Project of `_merge_project_workspace` (`:3119-3143`).
//!
//! Both groups therefore run before a model lookup can raise
//! `400 Model <name> not found`.
use serde_json::Value;

use super::contexts;
use super::skill_generation;
use wegent_http_compat::FastApiError;
use wegent_task_store::task_store::TaskStore;

/// `prepare_execution_request`'s generation-context enrichment inputs
/// (`request_preparation.py:868-878`): the current subtask's attachment
/// contexts and the task's ready attachment contexts.
pub(super) async fn generation_context(
    mysql: &brz_mysql::MysqlService,
    task_store: &dyn TaskStore,
    task_id: i64,
    user_subtask_id: i64,
    user_id: i64,
    generation: Option<&Value>,
) -> Result<Option<Value>, FastApiError> {
    if !skill_generation::has_context_enrichers() {
        return Ok(generation.cloned());
    }
    let (current_attachments, task_attachments) =
        if wegent_execution_preparation::subscription::history_limit().is_some() {
            orm_attachments(mysql, task_store, task_id, user_subtask_id)
                .await
                .map_err(super::request::dependency)?
        } else {
            let current_attachments = contexts::attachments_by_subtask(mysql, user_subtask_id)
                .await
                .map_err(super::request::dependency)?;
            use brz_mysql::FromMysqlRow;
            let task_attachments = task_store
                .list_task_attachment_contexts_on(&mut &*mysql, task_id)
                .await
                .map_err(super::request::dependency)?
                .into_iter()
                .map(contexts::SubtaskContextRow::from_mysql_row)
                .collect::<brz_mysql::MysqlResult<Vec<_>>>()
                .map_err(super::request::dependency)?;
            (current_attachments, task_attachments)
        };
    Ok(skill_generation::enrich_skill_generation_context(
        generation,
        &current_attachments,
        &task_attachments,
        user_subtask_id,
        user_id,
    ))
}

/// The two reads of `_build_workspace` that precede the model resolution.
pub(super) struct WorkspaceReads {
    /// `get_workspace_by_ref`'s `spec.repository` projection and branch.
    pub(super) workspace_resource: Option<(Value, String)>,
    /// The Task's stored Project configuration, when it has a `project_id`.
    pub(super) project_config: Option<Value>,
}

pub(super) async fn workspace<M: brz_mysql::Mysql>(
    mysql: &M,
    task_store: &dyn TaskStore,
    task_json: &Value,
    project_id: i64,
    user_id: i64,
    created_git_repository: Option<&Value>,
    direct_builder: bool,
) -> WorkspaceReads {
    let workspace_resource = if let Some(repository) = created_git_repository {
        let branch = repository["branchName"].as_str().unwrap_or_default();
        Some((repository.clone(), branch.to_owned()))
    } else {
        super::project_workspace::workspace_repository(
            task_store,
            task_json,
            user_id,
            direct_builder,
        )
        .await
    };
    let project_config =
        super::project_workspace::load_project_config(mysql, project_id, user_id).await;
    WorkspaceReads {
        workspace_resource,
        project_config,
    }
}

// The internal ORM attachment lookup uses the ORM's scalar subquery against
// the task's physical subtask table, including migrated legacy tasks.
async fn orm_attachments(
    mysql: &brz_mysql::MysqlService,
    store: &dyn TaskStore,
    task_id: i64,
    user_subtask_id: i64,
) -> brz_mysql::MysqlResult<(
    Vec<contexts::SubtaskContextRow>,
    Vec<contexts::SubtaskContextRow>,
)> {
    // Both queries filter to attachments, excluding remote workspace artifacts.
    let projection = wegent_task_store::task_store_listing::full_subtask_context_columns();
    let current = mysql
        .fetch_all(
            format!("SELECT {projection} FROM subtask_contexts WHERE subtask_contexts.subtask_id = {user_subtask_id} AND subtask_contexts.context_type = 'attachment' ORDER BY subtask_contexts.created_at"),
            (),
        )
        .await?;
    let table = store.message_edit_tables(task_id).await?.subtasks;
    let query = format!(
        "SELECT {projection} \nFROM subtask_contexts \nWHERE subtask_contexts.subtask_id IN (SELECT {table}.id \nFROM {table} \nWHERE {table}.task_id = {task_id}) AND subtask_contexts.context_type = 'attachment' AND subtask_contexts.status = 'ready' ORDER BY subtask_contexts.created_at"
    );
    Ok((current, mysql.fetch_all(query, ()).await?))
}
