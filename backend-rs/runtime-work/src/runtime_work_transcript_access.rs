// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Project-session transcript authorization for
//! `POST /api/runtime-work/transcript`.
//!
//! Mirrors `app.services.project_chat.session_access.resolve_project_transcript`
//! (the source revision recorded for this route):
//!
//! 1. `project_chat_service._require_scope` — the point permission statement
//!    (`require_cloud_project_role`) with its permission-source reads, the
//!    `db.get(CloudProject)` entity read, the Issue lookup, and the second
//!    authorization from `_require_item_access` (`require_cloud_project_role`
//!    again with its permission-source reads) followed by `can_view_item`;
//! 2. `_session_executions` — the addressed runtime executions for the project
//!    Issue and device, post-filtered through the owner's device aliases;
//! 3. `active_task_binding_query` — the distinct binding owners, one
//!    owned-device alias read per owner, and the active `execution` binding
//!    rows filtered through those aliases;
//! 4. `_member_session_owners` — the collaboration member and manager fallback
//!    when neither executions nor bindings own the session.
//!
//! The primary authorization queries use the MySQL text protocol
//! (`COM_QUERY`): the values are inlined with [`quote_sql_literal`] and the
//! statements are issued with no bind parameters.

use std::collections::HashSet;

use brz_json::adapters::python_truthy;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use crate::cloud_projects::LOOP_ITEMS_COLUMNS;
use crate::device_identity::{
    DeviceKindRow, common_device_id, record_id_from_route, resolve_owned_device_alias,
    unambiguous_device_identity_ids,
};
use crate::http_compat::FastApiError;
use crate::loop_tasks::loop_repository::EXECUTION_COLUMNS;

mod manager;
mod scope;
#[cfg(test)]
mod tests;

pub use scope::require_project_chat_scope;
use scope::require_project_scope;

/// `PROJECT_CHAT_MESSAGES` unset sentinel filter for `loop_datetime_is_unset`.
const UNSET_DATETIME_FILTER: &str =
    "({column} IS NULL OR {column} IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

/// Columns decoded by ActivityRow for member and manager authorization.
const ACTIVITY_COLUMNS: &str = "project_chat_messages.id AS project_chat_messages_id, \
     project_chat_messages.sender_type AS project_chat_messages_sender_type, \
     project_chat_messages.sender_id AS project_chat_messages_sender_id, \
     project_chat_messages.agent_id AS project_chat_messages_agent_id, \
     project_chat_messages.runtime_device_id AS project_chat_messages_runtime_device_id, \
     project_chat_messages.runtime_task_id AS project_chat_messages_runtime_task_id, \
     project_chat_messages.metadata AS project_chat_messages_metadata";

const MANAGER_METADATA: &str = "project_chat_messages.metadata AS project_chat_messages_metadata";

/// One addressed project session (`ProjectSessionScope`).
pub struct ProjectScope<'a> {
    pub project_id: &'a str,
    pub issue_id: &'a str,
}

/// The resolved transcript address: the owning executor user and the exact
/// device/task identity the runtime resolves its persisted session by.
pub struct ResolvedTranscript {
    pub owner_user_id: i64,
    pub device_id: String,
    pub task_id: String,
}

/// Keep full native history scoped to the account owning the resolved task.
pub(crate) fn require_transcript_owner(caller: i64, owner: i64) -> Result<(), FastApiError> {
    if caller != owner {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Project session binding not found",
        ));
    }
    Ok(())
}

pub(crate) async fn resolve_owned_project_transcript<M: Mysql>(
    mysql: &M,
    user_id: i64,
    device_id: &str,
    local_task_id: &str,
    scope: &ProjectScope<'_>,
) -> Result<ResolvedTranscript, FastApiError> {
    let project_id = require_project_scope(mysql, user_id, scope, "TODO not found").await?;
    let resolved =
        resolve_project_session(mysql, project_id, device_id, local_task_id, scope).await?;
    require_transcript_owner(user_id, resolved.owner_user_id)?;
    Ok(resolved)
}

/// Resolve a recorded project session for a viewer-scoped status read.
pub async fn resolve_project_transcript<M: Mysql>(
    mysql: &M,
    user_id: i64,
    device_id: &str,
    local_task_id: &str,
    scope: &ProjectScope<'_>,
) -> Result<ResolvedTranscript, FastApiError> {
    let project_id = require_project_scope(mysql, user_id, scope, "Project task not found").await?;
    resolve_project_session(mysql, project_id, device_id, local_task_id, scope).await
}

async fn resolve_project_session<M: Mysql>(
    mysql: &M,
    project_id: i64,
    device_id: &str,
    local_task_id: &str,
    scope: &ProjectScope<'_>,
) -> Result<ResolvedTranscript, FastApiError> {
    // `_session_executions` — the addressed executions for the project Issue.
    let candidate_task_ids = candidate_task_ids(local_task_id);
    let mut executions = session_executions(mysql, project_id, scope.issue_id, &candidate_task_ids)
        .await
        .map_err(mysql_failure)?;
    if !executions.is_empty() {
        let owners: HashSet<i64> = executions
            .iter()
            .map(|execution| i64::from(execution.executor_owner_user_id))
            .collect();
        let mut aliases: std::collections::HashMap<i64, Vec<String>> =
            std::collections::HashMap::new();
        for owner in owners {
            aliases.insert(
                owner,
                owned_device_aliases(mysql, owner, device_id)
                    .await
                    .map_err(mysql_failure)?,
            );
        }
        executions.retain(|execution| {
            let owner = i64::from(execution.executor_owner_user_id);
            execution.matches_local_task(local_task_id)
                && execution.runtime_device_id.as_deref().is_some_and(|value| {
                    aliases
                        .get(&owner)
                        .is_some_and(|ids| ids.iter().any(|alias| alias == value))
                })
        });
    }

    // `active_task_binding_query(...).all()` — the active `execution` binding
    // rows for the addressed session, expanded through the caller's device
    // aliases.
    let bindings =
        active_task_bindings(mysql, project_id, scope.issue_id, device_id, local_task_id)
            .await
            .map_err(mysql_failure)?;

    let mut owners: HashSet<i64> = executions
        .iter()
        .map(|execution| i64::from(execution.executor_owner_user_id))
        .collect();
    owners.extend(
        bindings
            .iter()
            .map(|binding| i64::from(binding.task_user_id)),
    );
    if owners.is_empty() {
        owners = member_session_owners(mysql, project_id, scope.issue_id, device_id, local_task_id)
            .await?;
    }
    if owners.is_empty() || owners.contains(&0) {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::NOT_FOUND,
            "Project session binding not found",
        ));
    }
    if owners.len() != 1 {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            "Project session has conflicting execution owners",
        ));
    }
    let mut task_ids: HashSet<String> = executions
        .iter()
        .map(ExecutionRow::conversation_task_id)
        .collect();
    if task_ids.len() > 1 {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            "Project session has conflicting Runtime task identities",
        ));
    }
    let owner_user_id = *owners.iter().next().expect("one owner");
    Ok(ResolvedTranscript {
        owner_user_id,
        device_id: device_id.to_string(),
        task_id: task_ids
            .drain()
            .next()
            .unwrap_or_else(|| local_task_id.to_string()),
    })
}

/// Only the device identity and alias configuration are used by this lookup.
async fn owned_device_rows<M: Mysql>(mysql: &M, user_id: i64) -> MysqlResult<Vec<DeviceKindRow>> {
    mysql.fetch_all(owned_device_statement(user_id), ()).await
}

fn owned_device_statement(user_id: i64) -> String {
    format!(
        "SELECT kinds.id AS kinds_id, kinds.name AS kinds_name, kinds.json AS kinds_json \nFROM kinds \n\
         WHERE kinds.user_id = {user_id} AND kinds.kind = 'Device' \
         AND kinds.namespace = 'default' AND kinds.is_active = true"
    )
}

/// `owned_device_aliases`: expand an address only through aliases identifying
/// the same owned device.
async fn owned_device_aliases<M: Mysql>(
    mysql: &M,
    user_id: i64,
    device_id: &str,
) -> MysqlResult<Vec<String>> {
    let devices = owned_device_rows(mysql, user_id).await?;
    Ok(unambiguous_device_identity_ids(&devices, device_id))
}

/// `_session_executions`: the addressed executions for one project Issue.
///
/// The Source filters only by project, Issue and candidate task ids; the
/// device address is applied in Python through the owner's aliases.
async fn session_executions<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    task_ids: &[String],
) -> MysqlResult<Vec<ExecutionRow>> {
    if task_ids.is_empty() {
        return Ok(Vec::new());
    }
    mysql
        .fetch_all(
            session_executions_statement(project_id, issue_id, task_ids),
            (),
        )
        .await
}

fn session_executions_statement(project_id: i64, issue_id: &str, task_ids: &[String]) -> String {
    let ids = task_ids
        .iter()
        .map(|task_id| quote_sql_literal(task_id))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
         WHERE loop_item_executions.cloud_project_id = {} \
         AND loop_item_executions.loop_item_id = {} \
         AND loop_item_executions.runtime_task_id IN ({ids})",
        quote_sql_literal(&project_id.to_string()),
        quote_sql_literal(issue_id),
    )
}

/// `active_task_binding_query(...).all()` for the addressed session.
///
/// The Source expands the caller-scoped identity in three statements: the
/// distinct owners of the addressed task, one owned-device alias read per
/// owner, and the final binding rows filtered through those aliases.
async fn active_task_bindings<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    device_id: &str,
    task_id: &str,
) -> MysqlResult<Vec<BindingRow>> {
    let base = binding_base_statement(task_id, project_id, issue_id);
    let owners: Vec<BindingRow> = mysql.fetch_all(binding_owner_statement(&base), ()).await?;
    let mut matches: Vec<String> = Vec::new();
    for owner in owners {
        let owner_id = i64::from(owner.task_user_id);
        let aliases = owned_device_aliases(mysql, owner_id, device_id).await?;
        if aliases.is_empty() {
            continue;
        }
        let devices = aliases
            .iter()
            .map(|alias| quote_sql_literal(alias))
            .collect::<Vec<_>>()
            .join(", ");
        matches.push(format!(
            "loop_items.task_user_id = {owner_id} AND loop_items.device_id IN ({devices})"
        ));
    }
    mysql
        .fetch_all(binding_rows_statement(&base, &matches), ())
        .await
}

/// The `active_task_binding_query` filters shared by the owner and row reads.
fn binding_base_statement(task_id: &str, project_id: i64, issue_id: &str) -> String {
    let unlinked = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.unlinked_at");
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "loop_items.deleted_at");
    format!(
        "FROM loop_items \n\
         WHERE loop_items.task_id = {} AND {unlinked} \
         AND {deleted} AND loop_items.cloud_project_id = {} \
         AND loop_items.loop_item_id = {}",
        quote_sql_literal(task_id),
        quote_sql_literal(&project_id.to_string()),
        quote_sql_literal(issue_id),
    )
}

/// `query.with_entities(LoopItemTaskBinding.task_user_id).distinct()`.
fn binding_owner_statement(base: &str) -> String {
    format!(
        "SELECT DISTINCT loop_items.task_user_id AS loop_items_task_user_id \n{base} \
         AND loop_items.resource_type IN ('execution')"
    )
}

/// The final binding read. `filter(or_(*matches) if matches else false())`
/// renders a single disjunct without the wrapping parenthesis.
fn binding_rows_statement(base: &str, matches: &[String]) -> String {
    let predicate = match matches.len() {
        0 => "false".to_string(),
        1 => matches[0].clone(),
        _ => format!("({})", matches.join(") OR (")),
    };
    format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \n{base} AND {predicate} \
         AND loop_items.resource_type IN ('execution') \
         ORDER BY loop_items.linked_at DESC, loop_items.id DESC"
    )
}

/// `_member_session_owners`: authorize one collaboration member activity to a
/// still-current dispatch and its recorded assignment.
async fn member_session_owners<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    device_id: &str,
    local_task_id: &str,
) -> Result<HashSet<i64>, FastApiError> {
    let sql = member_session_owners_statement(project_id, issue_id, local_task_id);
    let activities: Vec<ActivityRow> = mysql.fetch_all(sql, ()).await.map_err(mysql_failure)?;
    let mut owners = HashSet::new();
    for activity in activities {
        let metadata = activity.metadata_value();
        if activity.sender_type != "agent"
            || !matches!(
                metadata.get("activity_type").and_then(Value::as_str),
                Some("member_execution" | "manager_execution")
            )
        {
            continue;
        }
        let dispatch =
            collaboration_dispatch_for_activity(mysql, project_id, issue_id, &metadata).await?;
        // `collaboration_dispatch_for_activity`: a missing dispatch or one
        // without a runtime device is a 409, not a skipped activity.
        let Some(dispatch) = dispatch else {
            return Err(no_execution_binding());
        };
        if dispatch
            .runtime_device_id
            .as_deref()
            .filter(|value| !value.is_empty())
            .is_none()
        {
            return Err(no_execution_binding());
        }
        // `db.get(LoopItem, request.task_id)`.
        let item: Option<String> = mysql
            .fetch_optional(
                format!(
                    "SELECT loop_items.id FROM loop_items WHERE loop_items.id = {}",
                    quote_sql_literal(issue_id)
                ),
                (),
            )
            .await
            .map_err(mysql_failure)?;
        if item.is_none() {
            return Err(FastApiError::detail(
                brz_http_server::StatusCode::NOT_FOUND,
                "Issue not found",
            ));
        }
        if !same_owned_device(mysql, &dispatch, &activity, device_id).await? {
            continue;
        }
        if metadata["activity_type"] == "member_execution" {
            collaboration_member_assignment(
                mysql, project_id, issue_id, &dispatch, &activity, &metadata,
            )
            .await?;
        } else {
            let origin = dispatch.runtime_origin_context();
            if metadata["dispatch_role"] != "manager"
                || activity.agent_id.as_deref() != Some(activity.sender_id.as_str())
                || origin["manager_agent_id"] != activity.sender_id
            {
                continue;
            }
            manager::validate(
                mysql,
                project_id,
                issue_id,
                activity.id,
                &dispatch,
                local_task_id,
            )
            .await?;
        }
        owners.insert(i64::from(dispatch.executor_owner_user_id));
    }
    Ok(owners)
}

/// `db.query(ProjectChatMessage)` with the project, Issue, runtime task and
/// unset-`deleted_at` filters.
fn member_session_owners_statement(project_id: i64, issue_id: &str, local_task_id: &str) -> String {
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "project_chat_messages.deleted_at");
    format!(
        "SELECT {ACTIVITY_COLUMNS} \
         \nFROM project_chat_messages \n\
         WHERE project_chat_messages.project_id = {} \
         AND project_chat_messages.task_id = {} \
         AND project_chat_messages.runtime_task_id = {} AND {deleted}",
        quote_sql_literal(&project_id.to_string()),
        quote_sql_literal(issue_id),
        quote_sql_literal(local_task_id),
    )
}

impl ActivityRow {
    /// `ProjectChatMessage.metadata_json` restricted to object values.
    fn metadata_value(&self) -> Value {
        self.metadata
            .as_ref()
            .map(|metadata| metadata.0.clone())
            .unwrap_or(Value::Object(serde_json::Map::new()))
    }
}

/// `collaboration_dispatch_for_activity(..., require_current_assignment=False)`:
/// the durable group dispatch addressed by the activity metadata.
async fn collaboration_dispatch_for_activity<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    metadata: &Value,
) -> Result<Option<ExecutionRow>, FastApiError> {
    let execution_id = metadata.get("execution_id").and_then(Value::as_i64);
    let Some(dispatch_id) = metadata
        .get("dispatch_id")
        .filter(|value| python_truthy(value))
        .and_then(Value::as_str)
    else {
        let Some(execution_id) = execution_id else {
            return Ok(None);
        };
        let sql = format!(
            "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
             WHERE loop_item_executions.cloud_project_id = ? \
             AND loop_item_executions.loop_item_id = ? \
             AND loop_item_executions.id = ?"
        );
        let execution: Option<ExecutionRow> = mysql
            .fetch_optional(sql, (project_id.to_string(), issue_id, execution_id))
            .await
            .map_err(mysql_failure)?;
        return Ok(execution
            .filter(|execution| execution.executor_type() == "collaboration_group_dispatch"));
    };
    // A historical dispatch identifier is an independent match on the same Issue.
    let executions = loop_item_executions(mysql, project_id, issue_id)
        .await
        .map_err(mysql_failure)?;
    Ok(executions.into_iter().find(|execution| {
        execution.executor_type() == "collaboration_group_dispatch"
            && (Some(execution.id) == execution_id
                || execution
                    .runtime_origin_context()
                    .get("dispatch_id")
                    .and_then(Value::as_str)
                    == Some(dispatch_id))
    }))
}

/// `db.query(LoopItemExecution).filter_by(cloud_project_id, loop_item_id).all()`.
async fn loop_item_executions<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
) -> MysqlResult<Vec<ExecutionRow>> {
    let sql = format!(
        "SELECT {EXECUTION_COLUMNS} \nFROM loop_item_executions \n\
         WHERE loop_item_executions.cloud_project_id = {} \
         AND loop_item_executions.loop_item_id = {}",
        quote_sql_literal(&project_id.to_string()),
        quote_sql_literal(issue_id),
    );
    mysql.fetch_all(sql, ()).await
}

/// `same_owned_device`: compare the recorded activity address with the
/// request's device through the dispatch owner's device aliases.
async fn same_owned_device<M: Mysql>(
    mysql: &M,
    dispatch: &ExecutionRow,
    activity: &ActivityRow,
    device_id: &str,
) -> Result<bool, FastApiError> {
    let Some(left) = activity.runtime_device_id.as_deref() else {
        return Ok(false);
    };
    if left == device_id {
        return Ok(true);
    }
    let aliases = owned_device_aliases(mysql, i64::from(dispatch.executor_owner_user_id), left)
        .await
        .map_err(mysql_failure)?;
    Ok(aliases.iter().any(|alias| alias == device_id))
}

/// `collaboration_member_assignment(..., require_current_assignment=False)`:
/// verify the recorded member assignment, native task and runner aliases.
async fn collaboration_member_assignment<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    dispatch: &ExecutionRow,
    activity: &ActivityRow,
    metadata: &Value,
) -> Result<Value, FastApiError> {
    let Some(dispatch_id) = metadata_string(metadata, "dispatch_id") else {
        return Err(incomplete_member_identity());
    };
    let Some(round_id) = metadata_string(metadata, "coordination_round_id") else {
        return Err(incomplete_member_identity());
    };
    let Some(assignment_id) = metadata_string(metadata, "assignment_id") else {
        return Err(incomplete_member_identity());
    };
    if activity.runtime_device_id.is_none() || activity.runtime_task_id.is_none() {
        return Err(incomplete_member_identity());
    }
    let Some(assignment) = manager_assignment(
        mysql,
        project_id,
        issue_id,
        &dispatch_id,
        &round_id,
        &assignment_id,
    )
    .await?
    else {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            "The collaboration member assignment is unavailable",
        ));
    };
    let expected_task = format!(
        "{}-member-{round_id}-{assignment_id}",
        dispatch.runtime_task_id.as_deref().unwrap_or("None")
    );
    if activity.task_id() != Some(expected_task.as_str())
        || assignment.get("agent_id").and_then(Value::as_str) != activity.agent_id.as_deref()
        || assignment.get("runtime_task_id").and_then(Value::as_str) != Some(expected_task.as_str())
    {
        return Err(member_assignment_mismatch());
    }
    let Some(manager_device_id) = dispatch.runtime_device_id.as_deref() else {
        return Err(no_execution_binding());
    };
    let Some(member_device_id) = activity.runtime_device_id.as_deref() else {
        return Err(incomplete_member_identity());
    };
    if !assignment_devices_match(
        mysql,
        i64::from(dispatch.executor_owner_user_id),
        manager_device_id,
        member_device_id,
    )
    .await
    .map_err(mysql_failure)?
    {
        return Err(member_assignment_mismatch());
    }
    Ok(assignment)
}

// Resolve both addresses against one owner snapshot. Even identical aliases
// must identify an active, unambiguous device owned by the dispatch owner.
async fn assignment_devices_match<M: Mysql>(
    mysql: &M,
    owner: i64,
    manager: &str,
    member: &str,
) -> MysqlResult<bool> {
    let (manager, member) = (manager.trim(), member.trim());
    if manager.is_empty() || member.is_empty() {
        return Ok(false);
    }
    if let (Some(left), Some(right)) = (record_id_from_route(manager), record_id_from_route(member))
    {
        return Ok(left == right
            && resolve_owned_device_alias(mysql, owner, manager)
                .await?
                .is_some());
    }
    let devices = owned_device_rows(mysql, owner).await?;
    let aliases = HashSet::from([manager.to_owned(), member.to_owned()]);
    Ok(common_device_id(&devices, aliases).is_some())
}

pub async fn comment_member_assignment<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    agent_id: &str,
    runtime_device_id: &str,
    runtime_task_id: &str,
    metadata: &Value,
) -> Result<Option<(i64, Value)>, FastApiError> {
    let Some(dispatch) =
        collaboration_dispatch_for_activity(mysql, project_id, issue_id, metadata).await?
    else {
        return Ok(None);
    };
    let activity = ActivityRow {
        id: 0,
        sender_type: "agent".to_owned(),
        sender_id: agent_id.to_owned(),
        agent_id: Some(agent_id.to_owned()),
        runtime_device_id: Some(runtime_device_id.to_owned()),
        runtime_task_id: Some(runtime_task_id.to_owned()),
        metadata: None,
    };
    let assignment = collaboration_member_assignment(
        mysql, project_id, issue_id, &dispatch, &activity, metadata,
    )
    .await?;
    Ok(Some((dispatch.id, assignment)))
}

pub async fn comment_manager_dispatch<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    agent_id: &str,
    metadata: &Value,
) -> Result<Option<(i64, String)>, FastApiError> {
    let Some(dispatch) =
        collaboration_dispatch_for_activity(mysql, project_id, issue_id, metadata).await?
    else {
        return Ok(None);
    };
    if agent_id.is_empty() || dispatch.runtime_origin_context()["manager_agent_id"] != agent_id {
        return Ok(None);
    }
    Ok(dispatch
        .runtime_device_id
        .filter(|id| !id.is_empty())
        .map(|id| (dispatch.id, id)))
}

/// `_manager_assignment`: the recorded manager card carrying one assignment.
async fn manager_assignment<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    dispatch_id: &str,
    round_id: &str,
    assignment_id: &str,
) -> Result<Option<Value>, FastApiError> {
    let sql = manager_assignment_statement(project_id, issue_id);
    let messages: Vec<ManagerMessageRow> = mysql.fetch_all(sql, ()).await.map_err(mysql_failure)?;
    for message in messages {
        let metadata = message
            .metadata
            .as_ref()
            .map(|metadata| metadata.0.clone())
            .unwrap_or(Value::Object(serde_json::Map::new()));
        if metadata.get("activity_type").and_then(Value::as_str) != Some("manager_assignment")
            || metadata.get("dispatch_id").and_then(Value::as_str) != Some(dispatch_id)
            || metadata
                .get("coordination_round_id")
                .and_then(Value::as_str)
                != Some(round_id)
        {
            continue;
        }
        let Some(assignments) = metadata.get("dispatch_assignments") else {
            break;
        };
        let Some(assignments) = assignments.as_array() else {
            break;
        };
        let found = assignments.iter().find(|assignment| {
            assignment.get("assignment_id").and_then(Value::as_str) == Some(assignment_id)
                && assignment.get("assignee_type").and_then(Value::as_str) == Some("agent")
        });
        return Ok(found.cloned());
    }
    Ok(None)
}

/// `db.query(ProjectChatMessage)` with the project and Issue filters ordered by
/// `created_at DESC`. Only assignment metadata is consumed.
fn manager_assignment_statement(project_id: i64, issue_id: &str) -> String {
    format!(
        "SELECT {MANAGER_METADATA} \
         \nFROM project_chat_messages \n\
         WHERE project_chat_messages.project_id = {} \
         AND project_chat_messages.task_id = {} \
         ORDER BY project_chat_messages.created_at DESC",
        quote_sql_literal(&project_id.to_string()),
        quote_sql_literal(issue_id),
    )
}

fn metadata_string(metadata: &Value, key: &str) -> Option<String> {
    metadata
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn incomplete_member_identity() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::CONFLICT,
        "The collaboration member session identity is incomplete",
    )
}

fn no_execution_binding() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::CONFLICT,
        "The collaboration activity has no execution binding",
    )
}

fn member_assignment_mismatch() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::CONFLICT,
        "The collaboration member session does not match its assignment",
    )
}

/// `candidate_task_ids = {local_task_id}`, plus the un-suffixed manager task id.
fn candidate_task_ids(local_task_id: &str) -> Vec<String> {
    let mut ids = vec![local_task_id.to_string()];
    if let Some(base) = local_task_id.strip_suffix("-manager-initial") {
        ids.push(base.to_string());
    }
    ids
}

fn mysql_failure(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "runtime transcript dependency failure");
    FastApiError::unhandled()
}

/// One `execution` binding row (`LoopItemTaskBinding`) consumed by the session
/// owner resolution.
#[derive(Debug, FromMysqlRow)]
struct BindingRow {
    #[mysql(rename = "loop_items_task_user_id")]
    task_user_id: i32,
}

/// One `project_chat_messages` activity row.
#[derive(Debug, FromMysqlRow)]
struct ActivityRow {
    #[mysql(rename = "project_chat_messages_id")]
    id: i64,
    #[mysql(rename = "project_chat_messages_sender_type")]
    sender_type: String,
    #[mysql(rename = "project_chat_messages_sender_id")]
    sender_id: String,
    #[mysql(rename = "project_chat_messages_agent_id")]
    agent_id: Option<String>,
    #[mysql(rename = "project_chat_messages_runtime_device_id")]
    runtime_device_id: Option<String>,
    #[mysql(rename = "project_chat_messages_runtime_task_id")]
    runtime_task_id: Option<String>,
    #[mysql(rename = "project_chat_messages_metadata")]
    metadata: Option<Json<Value>>,
}

impl ActivityRow {
    /// The activity's bound native conversation task id.
    fn task_id(&self) -> Option<&str> {
        self.runtime_task_id
            .as_deref()
            .filter(|value| !value.is_empty())
    }
}

/// The manager-card columns consumed by `_manager_assignment`.
#[derive(Debug, FromMysqlRow)]
struct ManagerMessageRow {
    #[mysql(rename = "project_chat_messages_metadata")]
    metadata: Option<Json<Value>>,
}

/// One `loop_item_executions` row (`LoopItemExecution`) consumed by the
/// session identity resolution.
#[derive(Debug, FromMysqlRow)]
struct ExecutionRow {
    #[mysql(rename = "loop_item_executions_id")]
    id: i64,
    #[mysql(rename = "loop_item_executions_executor_owner_user_id")]
    executor_owner_user_id: i32,
    #[mysql(rename = "loop_item_executions_agent_id")]
    agent_id: String,
    #[mysql(rename = "loop_item_executions_team_id")]
    team_id: i32,
    #[mysql(rename = "loop_item_executions_runtime_device_id")]
    runtime_device_id: Option<String>,
    #[mysql(rename = "loop_item_executions_runtime_task_id")]
    runtime_task_id: Option<String>,
    #[mysql(rename = "loop_item_executions_execution_payload")]
    execution_payload: String,
}

impl ExecutionRow {
    /// `LoopItemExecution.execution_intent`: the decoded intent envelope.
    fn execution_intent(&self) -> Value {
        if self.execution_payload.is_empty() {
            return Value::Object(serde_json::Map::new());
        }
        serde_json::from_str::<Value>(&self.execution_payload)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()))
    }

    /// `LoopItemExecution.runtime_selection`.
    fn runtime_selection(&self) -> Value {
        let intent = self.execution_intent();
        match intent.get("runtime_selection") {
            Some(Value::Object(_)) => intent["runtime_selection"].clone(),
            _ => intent,
        }
    }

    /// `LoopItemExecution.executor_type`.
    fn executor_type(&self) -> &'static str {
        let selection = self.runtime_selection();
        if let Some(configured) = selection.get("executor_kind").and_then(Value::as_str)
            && matches!(configured, "generic_robot" | "collaboration_group_dispatch")
        {
            return if configured == "collaboration_group_dispatch" {
                "collaboration_group_dispatch"
            } else {
                "generic_robot"
            };
        }
        if !self.agent_id.is_empty() {
            return "project_robot";
        }
        if self.team_id != 0 {
            "wegent_team"
        } else {
            "generic_robot"
        }
    }

    /// `LoopItemExecution.runtime_origin_context`.
    fn runtime_origin_context(&self) -> Value {
        self.execution_intent()
            .get("origin_context")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()))
    }

    /// `execution_conversation_task_id`.
    fn conversation_task_id(&self) -> String {
        let base = match self.runtime_task_id.as_deref() {
            Some(value) if !value.is_empty() => value.to_string(),
            _ => self.execution_runtime_task_id(),
        };
        if self.executor_type() == "collaboration_group_dispatch" {
            return format!("{base}-manager-initial");
        }
        base
    }

    /// `execution_runtime_task_id`.
    fn execution_runtime_task_id(&self) -> String {
        if let Some(continue_id) = self
            .runtime_origin_context()
            .get("comment_continue_task_id")
            .filter(|value| python_truthy(value))
        {
            return crate::device_commands::python_str(continue_id);
        }
        format!("codex-queue-{}", self.id)
    }

    /// `request.local_task_id in {runtime_task_id, execution_conversation_task_id}`.
    fn matches_local_task(&self, local_task_id: &str) -> bool {
        self.runtime_task_id.as_deref() == Some(local_task_id)
            || self.conversation_task_id() == local_task_id
    }
}
