// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `loop_item_service.response_values` projection for the cloud-context
//! loop-item branch.
//!
//! Mirrors `app.services.loop_items.service.LoopItemService.response_values`
//! merged with the pydantic `LoopItemResponse` normalization
//! (`app.schemas.delivery.LoopItemResponse`): the item row fields, the
//! project-role permissions (`issue_permissions` / `can_view_item`), the
//! metadata-derived history and AI projections, and the newest execution
//! overlay (`loop_item_execution_service.latest_for_item`).
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::{Map, Value, json};

use brz_http_server::StatusCode;

use super::http_error::HttpError;
use super::loop_repository::{
    ChatAgentRow, ExecutionFullRow, ItemMetadata, LoopItemRepository, TaskItemFullRow,
    datetime_is_unset, has_permission,
};
use crate::LoopItemReads;
use crate::auth::UserRow;
use crate::board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess};

/// The `LoopItemResponse` body (`app.schemas.delivery.LoopItemResponse`):
/// every field is always emitted (FastAPI has no `response_model_exclude_*`),
/// so `None` serializes as `null` rather than being skipped.
#[derive(Debug, Serialize)]
pub struct LoopItemResponse {
    pub id: String,
    pub cloud_project_id: String,
    pub sequence_number: i64,
    pub parent_id: Option<String>,
    pub title: String,
    pub description: String,
    pub status: String,
    pub assignee_user_id: Option<i32>,
    pub assignee_group_id: Option<String>,
    pub coordination: Option<Value>,
    pub assignee_group_name: Option<String>,
    pub assignee_name: Option<String>,
    pub assignee_agent_id: Option<String>,
    pub assignee_agent_name: Option<String>,
    pub assignee_team_id: Option<i32>,
    pub assignee_team_name: Option<String>,
    pub resource_participants: Vec<Value>,
    pub ai_state: Option<Value>,
    pub processing_actor: Option<Value>,
    pub human_waiting_since: Option<String>,
    pub human_requests: Vec<Value>,
    pub personal_task_assignment_at: Option<String>,
    pub execution_id: Option<i64>,
    pub execution_state: Option<String>,
    pub execution_control_state: Option<String>,
    pub execution_observed_state: Option<String>,
    pub execution_sync_state: Option<String>,
    pub execution_attempt_no: Option<i64>,
    pub execution_last_event_seq: Option<i64>,
    pub can_approve: bool,
    pub assignment_history: Vec<Value>,
    pub status_history: Vec<Value>,
    pub approval: Option<Value>,
    pub human_task_binding: Option<Value>,
    pub queued_at: Option<String>,
    pub execution_note: Option<String>,
    pub execution_error: Option<String>,
    pub automation: Option<Value>,
    pub workflow: Option<Value>,
    pub execution_config: Option<Value>,
    pub priority: String,
    pub start_at: Option<String>,
    pub due_at: Option<String>,
    pub sort_order: i64,
    pub milestone_id: Option<String>,
    pub tags: Vec<String>,
    pub created_by_user_id: i64,
    pub created_by_user_name: Option<String>,
    pub invited_only: bool,
    pub can_view_detail: bool,
    pub security_level: &'static str,
    pub can_edit: bool,
    pub permissions: Permissions,
    pub detail_loaded: bool,
    pub badges: Vec<Value>,
    pub content_revision: i64,
    pub activity_read_sequence: i64,
    pub is_unread: bool,
    pub current_delivery_id: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
}

impl LoopItemResponse {
    /// The item's primary key, consumed by callers that need the ids of a
    /// projected list (for example the board-snapshot task-binding read).
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// `LoopItemDetailResponse` (`app.schemas.delivery`): the `LoopItemResponse`
/// body plus the optional unlinked-issue edit context and the visible related
/// items. Pydantic always emits both added fields (`null` and `[]` defaults),
/// so the flattened base body keeps its 62 fields and these follow it.
#[derive(Debug, Serialize)]
pub struct LoopItemDetailResponse {
    #[serde(flatten)]
    pub item: LoopItemResponse,
    pub edit_context: Option<Value>,
    pub related_issues: Vec<LoopItemResponse>,
}

/// `LoopItemPermissions` (`app.schemas.delivery`).
#[derive(Debug, Serialize)]
pub struct Permissions {
    pub edit_content: bool,
    pub comment: bool,
    pub assign: bool,
    pub execute: bool,
}

/// The execution-derived overlay fields. All fields are `None` when the item
/// has no execution row.
#[derive(Debug, Default)]
struct ExecutionOverlay {
    id: Option<i64>,
    display_state: Option<String>,
    control_state: Option<String>,
    observed_state: Option<String>,
    sync_state: Option<String>,
    attempt_no: Option<i64>,
    last_event_seq: Option<i64>,
    queued_at: Option<String>,
    note: Option<String>,
    error: Option<String>,
    can_approve: bool,
    approval: Option<Value>,
    ai_state: Option<Value>,
}

/// The owning project facts `response_values` needs: the numeric id (for the
/// fallback access re-read), the resolved visibility, whether the task
/// provider is local, the creator, and the project's default issue security.
/// Only `number` and `default_issue_security` are consumed by this projection;
/// the remaining fields are carried for sibling projections.
pub struct ProjectFacts<'a> {
    #[allow(dead_code, reason = "carried for sibling item projections")]
    pub number: i64,
    #[allow(dead_code, reason = "carried for sibling item projections")]
    pub visibility: &'a str,
    #[allow(dead_code, reason = "carried for sibling item projections")]
    pub provider_is_local: bool,
    #[allow(dead_code, reason = "carried for sibling item projections")]
    pub created_by_user_id: i32,
    pub default_issue_security: &'a str,
}

/// `LoopItemService.response_values`: project one task row to the
/// `LoopItemResponse` body. `access` is the source's optional pre-resolved
/// `CloudProjectAccess`; when `None` the guard re-reads it (the source's
/// `access = access or require_cloud_project_role(...)`).
pub async fn response_values(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    access: Option<&ProjectAccess>,
) -> Result<LoopItemResponse, HttpError> {
    let repository = LoopItemRepository::new(state.mysql);
    let execution = load_latest_execution(&repository, &item.id).await?;
    response_values_with_execution(
        state,
        item,
        current_user,
        project,
        access,
        execution.as_ref(),
    )
    .await
}

#[path = "item_response_context.rs"]
mod item_response_context;
use item_response_context::SharedContext;
#[cfg(test)]
use item_response_context::{batch_agent_ids, batch_user_ids};
pub use item_response_context::{
    response_values_for_invited_item, response_values_many, response_values_many_with_role,
};

/// The single-item path's newest-run override: `response_values` resolves the
/// run itself, so it is not in a page-wide map.
struct SingleItem<'a> {
    execution: Option<&'a ExecutionFullRow>,
}

/// `LoopItemService.detail_values`: the `response_values` body plus the
/// related issues the caller can see. `role` is the access the detail guard
/// already resolved; the projection reuses it instead of reading access again
/// (the source passes the same `CloudProjectAccess` into `response_values`).
pub async fn detail_values(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    role: &str,
) -> Result<LoopItemDetailResponse, HttpError> {
    let mut responses = response_values_many_with_role(
        state,
        std::slice::from_ref(item),
        current_user,
        project,
        role,
    )
    .await?;
    let base = responses.pop().ok_or_else(HttpError::internal_detail)?;
    detail_from_response(state, item, base, current_user, project, role).await
}

/// [`detail_values`] once the base body is projected.
async fn detail_from_response(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    base: LoopItemResponse,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    role: &str,
) -> Result<LoopItemDetailResponse, HttpError> {
    // `detail_values` projects `related_issues` only when `can_view_detail`;
    // otherwise the pydantic `[]` default stands. `edit_context` is only set
    // for an item without a project, which this project-scoped route never
    // resolves.
    let related_issues = if base.can_view_detail {
        related_issue_values(state, item, current_user, project, role).await?
    } else {
        Vec::new()
    };
    Ok(LoopItemDetailResponse {
        item: base,
        edit_context: None,
        related_issues,
    })
}

/// `LoopItemService.detail_values`'s related-issue read: the sibling/child
/// rows ordered `created_at, id`, projected with a shared read context and
/// gated by `LoopItemReadContext.visible_ids` (the projection's
/// `can_view_detail`).
async fn related_issue_values(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    role: &str,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    let related = LoopItemRepository::new(state.mysql)
        .related_task_items(item)
        .await
        .map_err(HttpError::internal)?;
    if related.is_empty() {
        return Ok(Vec::new());
    }
    let responses =
        response_values_many_with_role(state, &related, current_user, project, role).await?;
    Ok(responses
        .into_iter()
        .filter(|response| response.can_view_detail)
        .collect())
}

/// `_human_binding_items`' metadata guard
/// (`app/services/collaboration_human_assignments.py:82-89`): a stored
/// `workflow`, `external_index`, or `external_shadow` disables the direct
/// human view.
fn has_blocking_human_metadata(item: &TaskItemFullRow) -> bool {
    item.metadata().is_some_and(|metadata| {
        [
            &metadata.workflow,
            &metadata.external_index,
            &metadata.external_shadow,
        ]
        .iter()
        .any(|value| {
            value
                .as_ref()
                .is_some_and(brz_json::adapters::python_truthy)
        })
    })
}

/// `item_security(item, project)` (`app/services/loop_items/access.py:40-47`):
/// the item's own `security_level` when it is `open`/`related`, else the
/// project default (`default_issue_security` is itself `open` or `related`).
fn item_security_level(item: &TaskItemFullRow, default_security: &str) -> &'static str {
    item.metadata()
        .and_then(metadata_security_level)
        .unwrap_or(if default_security == "related" {
            "related"
        } else {
            "open"
        })
}

/// `_visible_ids`'s `restricted_ids` (`read_context.py:124-139`): the items
/// outside the caller's `open` reach. A `Maintainer` or a project whose every
/// item is `open` yields none, so the source issues no related-item read.
/// The Source builds a Python `set[str]`, so the related-item `IN (...)` list
/// renders the set's slot order rather than the page order.
fn restricted_item_ids(
    items: &[TaskItemFullRow],
    role: &str,
    default_security: &str,
) -> Vec<String> {
    if has_permission(role, "Maintainer") {
        return Vec::new();
    }
    let mut restricted = wegent_python_compat::py_str_set_order::PyStrSetOrder::new();
    for item in items {
        if !item.cloud_project_id.is_empty()
            && item_security_level(item, default_security) != "open"
        {
            restricted.add(item.id.as_str());
        }
    }
    restricted.order()
}

/// The source's `read_context.executions.get(item.id)`: the newest run for one
/// item through the batch `max(id)` projection `_latest_executions` uses, so a
/// single-item read renders the same statement as a list read.
async fn load_latest_execution(
    repository: &LoopItemRepository<'_, brz_mysql::MysqlService>,
    item_id: &str,
) -> Result<Option<ExecutionFullRow>, HttpError> {
    let mut executions = repository
        .latest_executions_for_items(std::slice::from_ref(&item_id.to_string()))
        .await
        .map_err(HttpError::internal)?;
    Ok(executions.remove(item_id))
}

/// [`response_values`] with the newest execution already resolved from the
/// shared read context (`None` when the item has no run).
async fn response_values_with_execution(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    access: Option<&ProjectAccess>,
    execution: Option<&ExecutionFullRow>,
) -> Result<LoopItemResponse, HttpError> {
    let mut ids: Vec<_> = item
        .metadata()
        .into_iter()
        .flat_map(history_user_ids)
        .collect();
    ids.extend(item.created_by_user_id.filter(|id| *id > 0));
    ids.extend(item.assignee_user_id.filter(|id| *id != 0));
    ids.sort_unstable();
    ids.dedup();
    let context = SharedContext {
        users: LoopItemRepository::new(state.mysql)
            .user_names_for_ids(&ids)
            .await
            .map_err(HttpError::internal)?,
        ..SharedContext::default()
    };
    response_values_in_context(
        state,
        item,
        current_user,
        project,
        access.map(|access| access.role.as_str()),
        &context,
        None,
        Some(SingleItem { execution }),
    )
    .await
}

/// [`response_values_with_execution`] with an optional shared
/// `read_context.users` map. When present, assignee and creator names come
/// from the batch read instead of a per-id `db.get(User, ...)`.
#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the source projection parameters"
)]
async fn response_values_in_context(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    access_role: Option<&str>,
    context: &SharedContext,
    preloaded_comments: Option<&[super::loop_repository::CommentRow]>,
    single: Option<SingleItem<'_>>,
) -> Result<LoopItemResponse, HttpError> {
    // `read_context.executions.get(item.id)`: the page map, or the single-item
    // path's own newest-run read.
    let execution = single
        .as_ref()
        .and_then(|single| single.execution)
        .or_else(|| context.execution(&item.id));
    let user_names = Some(&context.users);
    let repository = LoopItemRepository::new(state.mysql);
    let project_number = project.number;

    // `access = access or require_cloud_project_role(db, item.cloud_project_id,
    // user_id, RestrictedAnalyst)`.
    let resolved_access;
    let invited_only = context.invited_item_id.as_deref() == Some(item.id.as_str());
    let role = match (access_role, invited_only) {
        (Some(role), _) => role,
        (None, true) => "Developer",
        (None, false) => {
            resolved_access = BoardSnapshotRepository::new(state.mysql)
                .require_cloud_project_role(project_number, current_user.id)
                .await
                .map_err(HttpError::internal)?
                .ok_or_else(HttpError::cloud_project_not_found)?;
            resolved_access.role.as_str()
        }
    };
    let default_metadata = ItemMetadata::default();
    let metadata = item.metadata().unwrap_or(&default_metadata);

    // `item_security(item, access.project)` (`app.services.loop_items.access`):
    // the item's own `security_level` when set, else the project default.
    let security_level = item_security_level(item, project.default_issue_security);

    // `_item_permissions` -> `can_view_item`: maintainers and up always see
    // the item; otherwise an `open` item or an item related to the caller.
    let can_view_detail =
        if invited_only || has_permission(role, "Maintainer") || security_level == "open" {
            true
        } else if single.is_none() {
            // `read_context.visible_ids` already resolved the related set for the
            // whole page.
            context.is_related(&item.id)
        } else {
            repository
                .is_related_item(&item.id, current_user.id)
                .await
                .map_err(HttpError::internal)?
        };

    // `issue_permissions(access, issue_creator_user_id=item.created_by_user_id,
    // user_id=user_id)`: an invitation grants Issue management only.
    let permissions = issue_permissions(role, invited_only);

    // `db.get(User, item.assignee_user_id)`: the source identity map already
    // holds the session user, so the session name is used without a query.
    let assignee_name = match item.assignee_user_id.filter(|id| *id != 0) {
        Some(user_id) if user_id == current_user.id => Some(current_user.user_name.clone()),
        Some(user_id) => match user_names.and_then(|names| names.get(&user_id)) {
            Some(name) => Some(name.clone()),
            None if user_names.is_some() => None,
            None => state
                .user_reader
                .get_entity_by_id(i64::from(user_id))
                .await
                .map_err(|error| {
                    tracing::error!(%error, "cloud-context assignee lookup failed");
                    HttpError::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
                })?
                .map(|record| record.user_name),
        },
        None => None,
    };

    // `db.get(ProjectChatAgent, ...)`: the source identity map serves every
    // lookup of one agent id with a single SQL read, so the row is resolved
    // once here and reused by the approval and AI-state projections.
    let assignee_agent_id = nonempty(item.assignee_agent_id.as_deref());
    let assignee_agent = match assignee_agent_id.as_deref() {
        Some(agent_id) => match context.agent(agent_id) {
            Some(row) => Some(row.clone()),
            None if single.is_none() => None,
            None => repository
                .chat_agent(agent_id)
                .await
                .map_err(HttpError::internal)?,
        },
        None => None,
    };
    let assignee_agent_name = assignee_agent.as_ref().and_then(|agent| agent.name.clone());

    // `db.get(Kind, item.assignee_team_id)` when set.
    let assignee_team_name = match item.assignee_team_id.filter(|id| *id != 0) {
        Some(team_id) => match context.team(i64::from(team_id)) {
            Some(name) => Some(name.clone()),
            None if single.is_none() => None,
            None => repository
                .kind_name(i64::from(team_id))
                .await
                .map_err(HttpError::internal)?,
        },
        None => None,
    };

    // `metadata.get("collaboration_group")`; a concrete assignee wins over the
    // group projection (`if item.assignee_user_id or item.assignee_agent_id or
    // item.assignee_team_id: group = None`).
    let has_assignee = item.assignee_user_id.is_some_and(|id| id != 0)
        || item
            .assignee_agent_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        || item.assignee_team_id.is_some_and(|id| id != 0);
    let collaboration_group = (!has_assignee)
        .then(|| json_object(metadata.collaboration_group.as_ref()))
        .flatten();
    let assignee_group_id = collaboration_group
        .as_ref()
        .and_then(|group| json_string(group.get("id")));
    let assignee_group_name = collaboration_group
        .as_ref()
        .and_then(|group| json_string(group.get("name")));

    // `_present_cached_ai_state` then `execution_ai_state` (when a run exists).
    let cached_ai_state = present_cached_ai_state(
        state,
        &repository,
        item,
        metadata.ai_state.as_ref(),
        context,
        single.is_some(),
    )
    .await?;
    let overlay = execution_overlay(
        &repository,
        item,
        current_user.id,
        assignee_agent.as_ref(),
        single.is_none().then_some(context),
        execution,
        cached_ai_state,
    )
    .await?;

    let content_revision = content_revision(metadata);
    let is_unread = is_unread(metadata, current_user.id);
    let activity_read_sequence = activity_read_sequence(metadata, current_user.id);
    let description = if can_view_detail {
        item.description.clone().unwrap_or_default()
    } else {
        String::new()
    };

    // `values["assignment_history"]` / `values["status_history"]`: the stored
    // metadata rows are copied verbatim; the source never enriches them on
    // read (`app/services/loop_items/service.py:345-351`).
    let assignment_history = json_array(metadata.assignment_history.as_ref());
    let status_history = json_array(metadata.status_history.as_ref());

    // `context.users.get(item.created_by_user_id)`: the creator's `user_name`.
    let created_by_user_name = match item.created_by_user_id.filter(|id| *id != 0) {
        Some(user_id) if user_id == current_user.id => Some(current_user.user_name.clone()),
        Some(user_id) => match user_names.and_then(|names| names.get(&user_id)) {
            Some(name) => Some(name.clone()),
            None if user_names.is_some() => None,
            None => state
                .user_reader
                .get_entity_by_id(i64::from(user_id))
                .await
                .map_err(|error| {
                    tracing::error!(%error, "loop-item creator lookup failed");
                    HttpError::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
                })?
                .map(|record| record.user_name),
        },
        None => None,
    };

    // `issue_badges(metadata) if can_view_detail else []`.
    let badges = if can_view_detail {
        issue_badges(metadata)
    } else {
        Vec::new()
    };
    // `values["resource_participants"]`: the stored invitations when the
    // viewer can see the detail and the metadata value is a list, else `[]`.
    let resource_participants = resource_participants(metadata, can_view_detail);

    // `execution_processing_actor` / `execution_human_waiting_since`: only the
    // authoritative newest run identifies the current AI actor or the handoff
    // back to people.
    let processing_actor = execution
        .and_then(|execution| execution_processing_actor(execution, overlay.ai_state.as_ref()));
    let human_waiting_since = execution.and_then(execution_human_waiting_since);

    let human_task_binding = super::human_task_binding::human_task_binding_with_comments(
        state.mysql,
        item,
        current_user.id,
        project,
        preloaded_comments,
    )
    .await?;

    let coordination = if can_view_detail
        && let (Some(key), Some(group_id)) = (
            metadata
                .collaboration_group_assignment_key
                .as_deref()
                .filter(|key| !key.is_empty()),
            metadata
                .collaboration_group
                .as_ref()
                .and_then(|group| super::super::project_authority::integer(&group["id"])),
        ) {
        let dispatch = format!("collaboration-group:{group_id}:{key}");
        let id = crate::project_group_access::coordination_key(
            "issue_coordination",
            &[&item.cloud_project_id, &item.id, &dispatch],
        );
        #[derive(Debug, brz_mysql::FromMysqlRow)]
        struct CoordinationRootRow {
            #[mysql(rename = "project_chat_messages_status")]
            status: String,
            #[mysql(rename = "project_chat_messages_metadata")]
            metadata: brz_mysql::Json<Value>,
        }
        let root: Option<CoordinationRootRow> = state
            .mysql
            .fetch_optional(
                crate::loop_tasks::loop_repository::coordination_statement(&id),
                (),
            )
            .await
            .map_err(HttpError::internal)?;
        if let Some(CoordinationRootRow {
            status,
            metadata: root,
        }) = root
        {
            let group = &root.0["group"];
            let (waiting, assignments) = match root.0["last_batch"].as_str() {
                Some(batch) => crate::loop_item_executions::assignment_progress(
                    state.mysql,
                    &item.cloud_project_id,
                    &item.id,
                    batch,
                )
                .await
                .map_err(HttpError::internal)?,
                None => (false, Vec::new()),
            };
            let can_coordinate = permissions.execute
                && !waiting
                && status == "active"
                && group["leader"]["kind"] == "human"
                && crate::project_authority::integer(&group["leader"]["id"])
                    == Some(i64::from(current_user.id));
            Some(json!({
                "dispatchId":dispatch, "roundId":root.0["round"].as_i64().unwrap_or(1).to_string(),
                "leader":group["leader"], "members":group["members"], "stages":group["stages"],
                "canCoordinate":can_coordinate, "waitingForMembers":waiting, "assignments":assignments
            }))
        } else {
            None
        }
    } else {
        None
    };
    Ok(LoopItemResponse {
        id: item.id.clone(),
        cloud_project_id: item.cloud_project_id.clone(),
        sequence_number: item.sequence_number.unwrap_or(0),
        parent_id: normalize_empty_id(item.parent_id.as_deref()),
        title: item.title.clone().unwrap_or_default(),
        description,
        status: item.status.clone().unwrap_or_default(),
        assignee_user_id: item.assignee_user_id.filter(|id| *id != 0),
        assignee_group_id,
        assignee_group_name,
        assignee_name,
        assignee_agent_id: normalize_empty_id(item.assignee_agent_id.as_deref()),
        assignee_agent_name,
        assignee_team_id: item.assignee_team_id.filter(|id| *id != 0),
        assignee_team_name,
        resource_participants,
        ai_state: overlay.ai_state,
        processing_actor,
        human_waiting_since,
        human_requests: json_array(metadata.human_requests.as_ref()),
        personal_task_assignment_at: json_string(metadata.personal_task_assignment_at.as_ref()),
        execution_id: overlay.id,
        execution_state: overlay
            .display_state
            .or_else(|| json_string(metadata.execution_state.as_ref())),
        execution_control_state: overlay.control_state,
        execution_observed_state: overlay.observed_state,
        execution_sync_state: overlay.sync_state,
        execution_attempt_no: overlay.attempt_no,
        execution_last_event_seq: overlay.last_event_seq,
        can_approve: overlay.can_approve,
        assignment_history,
        status_history,
        approval: overlay
            .approval
            .or_else(|| json_object(metadata.approval.as_ref())),
        human_task_binding,
        coordination,
        queued_at: overlay
            .queued_at
            .or_else(|| json_string(metadata.queued_at.as_ref())),
        execution_note: overlay
            .note
            .or_else(|| json_string(metadata.execution_note.as_ref())),
        execution_error: overlay
            .error
            .or_else(|| json_string(metadata.execution_error.as_ref())),
        automation: json_object(metadata.automation.as_ref()),
        workflow: json_object(metadata.workflow.as_ref()).map(|workflow| workflow_view(&workflow)),
        execution_config: execution_config_view(metadata.execution_config.as_ref()),
        priority: item.priority.clone().unwrap_or_default(),
        start_at: isoformat_unset(item.start_at),
        due_at: isoformat_unset(item.due_at),
        sort_order: item.sort_order,
        milestone_id: metadata.milestone_id.clone(),
        tags: normalize_tags(metadata.tags.as_ref()),
        created_by_user_id: i64::from(item.created_by_user_id.unwrap_or(0)),
        created_by_user_name,
        invited_only,
        can_view_detail,
        security_level,
        can_edit: permissions.edit_content,
        permissions,
        detail_loaded: true,
        badges,
        content_revision,
        activity_read_sequence,
        is_unread,
        current_delivery_id: normalize_empty_id(item.current_delivery_id.as_deref()),
        version: item.version,
        created_at: utc_datetime_string(item.created_at).unwrap_or_default(),
        updated_at: utc_datetime_string(item.updated_at).unwrap_or_default(),
        completed_at: isoformat_unset(item.completed_at),
    })
}

/// `issue_permissions(access, issue_creator_user_id, user_id)`
/// (`app.services.cloud_projects.access`): Issue management and execution
/// are independent capabilities.
fn issue_permissions(role: &str, invited_only: bool) -> Permissions {
    let developer = has_permission(role, "Developer");
    Permissions {
        edit_content: developer,
        comment: developer,
        assign: developer,
        execute: developer && !invited_only,
    }
}

/// `issue_badges(metadata)` (`app.services.issue_badges`): the metadata badge
/// objects that carry a string `id` and `label`, in stored order.
fn issue_badges(metadata: &ItemMetadata) -> Vec<Value> {
    issue_badges_value(metadata.badges.as_ref())
}

/// `issue_badges(metadata)` over the raw `metadata["badges"]` value.
///
/// `issue_badges` returns plain dicts, but the response field is
/// `list[IssueBadge]` (`app/schemas/delivery.py:140-146`), so pydantic fills
/// every unset member from the schema defaults before serialization. Apply
/// those defaults here: `url = ""`, `icon = ""`, `tone = "neutral"`,
/// `tooltip = ""`.
pub fn issue_badges_value(badges: Option<&Value>) -> Vec<Value> {
    const DEFAULT_TEXT: &str = "";
    let Some(Value::Array(entries)) = badges else {
        return Vec::new();
    };
    entries
        .iter()
        .filter(|entry| {
            entry.is_object()
                && entry.get("id").is_some_and(Value::is_string)
                && entry.get("label").is_some_and(Value::is_string)
        })
        .map(|entry| {
            let mut badge = entry.as_object().cloned().unwrap_or_default();
            for (key, default) in [
                ("url", DEFAULT_TEXT),
                ("icon", DEFAULT_TEXT),
                ("tone", "neutral"),
                ("tooltip", DEFAULT_TEXT),
            ] {
                badge.entry(key).or_insert_with(|| json!(default));
            }
            Value::Object(badge)
        })
        .collect()
}

/// `values["resource_participants"]` (`app.services.loop_items.service`) then
/// pydantic's `list[IssueResourceParticipant]` projection
/// (`app.schemas.delivery`): the stored entries are emitted only when the
/// viewer can see the item detail and the metadata value is a list, and each
/// entry re-serializes to the declared `kind`/`id`/`name` fields.
fn resource_participants(metadata: &ItemMetadata, can_view_detail: bool) -> Vec<Value> {
    if !can_view_detail {
        return Vec::new();
    }
    let Some(Value::Array(entries)) = metadata.resource_participants.as_ref() else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let entry = entry.as_object()?;
            let kind = entry.get("kind")?.as_str()?;
            // pydantic's lax `int` accepts a JSON number or a numeric string.
            let id = match entry.get("id")? {
                Value::Number(number) => number.as_i64()?,
                Value::String(text) => text.parse().ok()?,
                _ => return None,
            };
            let name = entry.get("name")?.as_str()?;
            Some(json!({"kind": kind, "id": id, "name": name}))
        })
        .collect()
}

#[path = "item_response_execution.rs"]
mod item_response_execution;
pub use item_response_execution::metadata_security_level;
use item_response_execution::*;

/// `content_revision`: the metadata revision when it is an integer >= 1.
fn content_revision(metadata: &ItemMetadata) -> i64 {
    metadata
        .content_revision
        .as_ref()
        .and_then(Value::as_i64)
        .filter(|value| *value >= 1)
        .unwrap_or(1)
}

/// `is_unread`: whether the caller's read revision trails the content
/// revision.
fn is_unread(metadata: &ItemMetadata, user_id: i32) -> bool {
    let revision = content_revision(metadata);
    let Some(Value::Object(read_revisions)) = metadata.read_revisions.as_ref() else {
        return true;
    };
    match read_revisions.get(&user_id.to_string()) {
        Some(Value::Number(value)) => value.as_i64().is_none_or(|read| read < revision),
        _ => true,
    }
}

/// `activity_read_sequence(metadata, user_id)`: the caller's stored activity
/// read sequence, or `0` when absent (`app.services.loop_item_unread`).
fn activity_read_sequence(metadata: &ItemMetadata, user_id: i32) -> i64 {
    let Some(Value::Object(sequences)) = metadata.activity_read_sequences.as_ref() else {
        return 0;
    };
    match sequences.get(&user_id.to_string()).and_then(Value::as_i64) {
        Some(value) if value >= 0 => value,
        _ => 0,
    }
}

#[path = "item_response_views.rs"]
mod item_response_views;
use item_response_views::*;

/// A metadata value that is a JSON string, cloned; otherwise `None`.
fn json_string(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) => Some(text.clone()),
        _ => None,
    }
}

/// `_normalize_empty_id` / `normalize_empty_text`: `""` becomes `None`.
fn normalize_empty_id(value: Option<&str>) -> Option<String> {
    value.filter(|text| !text.is_empty()).map(str::to_string)
}

/// `x or None`: an empty string becomes `None`.
fn nonempty(value: Option<&str>) -> Option<String> {
    value.filter(|text| !text.is_empty()).map(str::to_string)
}

/// A JSON value for an optional string: `Some` renders the string, `None`
/// renders JSON null.
fn optional_string(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::String)
}

/// `database_datetime_as_utc(db, value).isoformat()` (`app.db.timezone`,
/// used for `created_at`/`updated_at` in `response_values`): the stored naive
/// database datetime is session-local UTC+8, so it is reinterpreted in that
/// offset, converted to UTC, and rendered as pydantic's aware datetime
/// (`...Z`, with six fractional digits only when nonzero).
pub fn utc_datetime_string(value: Option<NaiveDateTime>) -> Option<String> {
    /// `MYSQL_SESSION_TIMEZONE` offset (`settings.DATABASE_TIMEZONE`).
    const DB_SESSION_OFFSET_SECONDS: i32 = 8 * 3600;
    value.map(|value| {
        use chrono::TimeZone as _;
        let utc = chrono::FixedOffset::east_opt(DB_SESSION_OFFSET_SECONDS)
            .expect("valid fixed offset")
            .from_local_datetime(&value)
            .single()
            .expect("database datetime is representable")
            .with_timezone(&chrono::Utc)
            .naive_utc();
        let base = utc.format("%Y-%m-%dT%H:%M:%S").to_string();
        if utc.and_utc().timestamp_subsec_nanos() == 0 {
            format!("{base}Z")
        } else {
            format!("{base}.{:06}Z", utc.and_utc().timestamp_subsec_micros())
        }
    })
}

/// pydantic naive-datetime serialization (`isoformat()`): `YYYY-MM-DDTHH:MM:SS`
/// plus six fractional digits when the value has sub-second precision.
pub fn isoformat(value: Option<NaiveDateTime>) -> Option<String> {
    value.map(|value| {
        let base = value.format("%Y-%m-%dT%H:%M:%S").to_string();
        if value.and_utc().timestamp_subsec_nanos() == 0 {
            base
        } else {
            format!("{base}.{:06}", value.and_utc().timestamp_subsec_micros())
        }
    })
}

/// `normalize_unset_datetime`: the `1970-01-01 00:00:01` sentinel and NULL
/// become `None`.
fn isoformat_unset(value: Option<NaiveDateTime>) -> Option<String> {
    if datetime_is_unset(value) {
        None
    } else {
        isoformat(value)
    }
}

/// `loop_datetime_value_is_unset` (`app.models.delivery`): the model-level
/// unset check that also treats the `1970-01-01 00:00:00` epoch constant as
/// absent, used by `_optional_datetime` for the execution AI-state fields.
fn datetime_model_is_unset(value: Option<NaiveDateTime>) -> bool {
    match value {
        None => true,
        Some(value) => matches!(
            value.format("%Y-%m-%d %H:%M:%S").to_string().as_str(),
            "1970-01-01 00:00:00" | "1970-01-01 00:00:01"
        ),
    }
}

/// `iso(value)`: `_optional_datetime(value).isoformat()` — the model-variant
/// unset datetimes render as `None`.
pub fn isoformat_model_unset(value: Option<NaiveDateTime>) -> Option<String> {
    if datetime_model_is_unset(value) {
        None
    } else {
        isoformat(value)
    }
}

#[cfg(test)]
#[path = "item_response_tests.rs"]
mod tests;

/// Snapshot scheduler inputs on the writer before commit, without viewer-specific lookups.
pub fn creation_event_payload(item: &TaskItemFullRow) -> Value {
    let default_metadata = ItemMetadata::default();
    let metadata = item.metadata().unwrap_or(&default_metadata);
    json!({
        "id":item.id, "cloud_project_id":item.cloud_project_id, "parent_id":item.parent_id,
        "sequence_number":item.sequence_number, "title":item.title, "description":item.description,
        "priority":item.priority, "status":item.status, "assignee_user_id":item.assignee_user_id,
        "created_by_user_id":item.created_by_user_id,
        "created_at":utc_datetime_string(item.created_at),
        "tags":normalize_tags(metadata.tags.as_ref()),
        "workflow":json_object(metadata.workflow.as_ref()).map(|workflow| workflow_view(&workflow)),
        "execution_config":execution_config_view(metadata.execution_config.as_ref()),
    })
}
