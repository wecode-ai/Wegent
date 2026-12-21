// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Page-wide dependency reads for loop-item response projections.

use brz_collections::BrzHashSet;
use wegent_python_compat::py_str_set_order::PyStrSetOrder;

use super::super::loop_repository::{CommentRow, ProjectChatMessageRow};
use super::*;

/// `LoopItemService.response_values_many`: project every row with one shared
/// read context, so the newest-execution lookup runs once for the whole page
/// (`LoopItemReadContext.load` -> `_latest_executions`).
/// `LoopItemReadContext.load` (`app/services/loop_items/read_context.py:23-79`):
/// the batch inputs one projection pass shares. Every map is keyed like the
/// source's field of the same name so a lookup mirrors `context.<field>.get`.
#[derive(Default)]
pub struct SharedContext {
    pub(super) executions: std::collections::HashMap<String, ExecutionFullRow>,
    pub(super) users: std::collections::HashMap<i32, String>,
    pub(super) agents: std::collections::HashMap<String, ChatAgentRow>,
    pub(super) teams: std::collections::HashMap<i64, String>,
    pub(super) messages: std::collections::HashMap<(String, String), ProjectChatMessageRow>,
    pub(super) comments: std::collections::HashMap<String, Vec<CommentRow>>,
    pub(super) related_ids: std::collections::HashSet<String>,
    pub(super) invited_item_id: Option<String>,
    /// Items whose assignment comments were preloaded (the eligible set);
    /// `false` means the item keeps its own per-item read.
    pub(super) comments_loaded: bool,
}

impl SharedContext {
    pub(super) fn execution(&self, item_id: &str) -> Option<&ExecutionFullRow> {
        self.executions.get(item_id)
    }

    pub(super) fn agent(&self, agent_id: &str) -> Option<&ChatAgentRow> {
        self.agents.get(agent_id)
    }

    pub(super) fn team(&self, team_id: i64) -> Option<&String> {
        self.teams.get(&team_id)
    }

    pub(super) fn message(
        &self,
        task_id: &str,
        message_id: &str,
    ) -> Option<&ProjectChatMessageRow> {
        self.messages
            .get(&(task_id.to_string(), message_id.to_string()))
    }

    pub(super) fn is_related(&self, item_id: &str) -> bool {
        self.related_ids.contains(item_id)
    }
}

/// The access evidence the projection may reuse. `response_values` resolves a
/// project access from `require_cloud_project_role` only when the caller does
/// not already hold it; the detail read resolved it once and passes the same
/// access into the projection, so it must not re-run the access statements.
enum ItemAccess<'a> {
    /// `access is None`: re-read `require_cloud_project_role`.
    Resolve,
    /// The caller already resolved the project role.
    Role(&'a str),
    /// An `issue_invitation` access: the projection uses `Developer` and only
    /// the invited item is visible.
    Invited(&'a str),
}

pub async fn response_values_many(
    state: &LoopItemReads<'_>,
    items: &[TaskItemFullRow],
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    access: Option<&ProjectAccess>,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    let access = match access {
        Some(access) => ItemAccess::Role(access.role.as_str()),
        None => ItemAccess::Resolve,
    };
    response_values_many_with_access(state, items, current_user, project, access).await
}

/// [`response_values_many`] for a caller that already resolved the role (the
/// detail guard), so the projection reuses it instead of reading access again.
pub async fn response_values_many_with_role(
    state: &LoopItemReads<'_, impl brz_mysql::Mysql>,
    items: &[TaskItemFullRow],
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    role: &str,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    response_values_many_with_access(state, items, current_user, project, ItemAccess::Role(role))
        .await
}

pub async fn response_values_for_invited_item(
    state: &LoopItemReads<'_, impl brz_mysql::Mysql>,
    item: &TaskItemFullRow,
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
) -> Result<LoopItemResponse, HttpError> {
    response_values_many_with_access(
        state,
        std::slice::from_ref(item),
        current_user,
        project,
        ItemAccess::Invited(&item.id),
    )
    .await?
    .pop()
    .ok_or_else(HttpError::internal_detail)
}

/// `LoopItemReadContext.load`'s `user_ids` (`read_context.py:63-65`) is a
/// Python `set[int]` built from every assignee, then every creator; the batch
/// users read renders its iteration order, not its insertion order.
pub(super) fn batch_user_ids(items: &[TaskItemFullRow]) -> Vec<i32> {
    let mut user_ids = BrzHashSet::<i64>::new();
    for item in items {
        if let Some(id) = item.assignee_user_id.filter(|id| *id != 0) {
            user_ids.insert(i64::from(id));
        }
    }
    for item in items {
        if let Some(id) = item.created_by_user_id.filter(|id| *id != 0) {
            user_ids.insert(i64::from(id));
        }
    }
    user_ids.into_iter().map(|id| id as i32).collect()
}

/// `LoopItemReadContext.load`'s `agent_ids` (`read_context.py:67-71`) is a
/// Python `set[str]`: every item assignee first, then each newest execution's
/// agent. The batch agents read renders the set's slot order.
pub(super) fn batch_agent_ids(
    items: &[TaskItemFullRow],
    executions: &[ExecutionFullRow],
) -> Vec<String> {
    let mut agent_ids = PyStrSetOrder::new();
    for item in items {
        if let Some(agent_id) = nonempty(item.assignee_agent_id.as_deref()) {
            agent_ids.add(agent_id);
        }
    }
    for execution in executions {
        if let Some(agent_id) = nonempty(execution.agent_id.as_deref()) {
            agent_ids.add(agent_id);
        }
    }
    agent_ids.order()
}

/// `LoopItemReadContext.load`'s `team_ids` (`read_context.py:68-72`) is a
/// Python `set[int]`: every item assignee team first, then each newest
/// execution's team. The batch teams read renders the set's slot order.
pub(super) fn batch_team_ids(
    items: &[TaskItemFullRow],
    executions: &[ExecutionFullRow],
) -> Vec<i64> {
    let mut team_ids = BrzHashSet::<i64>::new();
    for item in items {
        if let Some(team_id) = item.assignee_team_id.filter(|id| *id != 0) {
            team_ids.insert(i64::from(team_id));
        }
    }
    for execution in executions {
        if let Some(team_id) = execution.team_id.filter(|id| *id != 0) {
            team_ids.insert(team_id);
        }
    }
    team_ids.into_iter().collect()
}

async fn response_values_many_with_access(
    state: &LoopItemReads<'_, impl brz_mysql::Mysql>,
    items: &[TaskItemFullRow],
    current_user: &UserRow,
    project: &ProjectFacts<'_>,
    access: ItemAccess<'_>,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    let repository = LoopItemRepository::new(state.mysql);
    // `access = access or require_cloud_project_role(db, ..., Viewer)` runs
    // before `LoopItemReadContext.load` in the source, so the provider reads
    // for the context follow the access block.
    let invited_item_id = match access {
        ItemAccess::Invited(item_id) => Some(item_id),
        _ => None,
    };
    let resolved_access;
    let access_role: Option<&str> = match access {
        ItemAccess::Role(role) => Some(role),
        ItemAccess::Invited(_) => None,
        ItemAccess::Resolve => {
            // `require_cloud_project_role` (`app/services/cloud_projects/
            // access.py:132-155`) resolves the role, then its permission
            // sources, then `db.get(CloudProject, str(project_id))`. The
            // entity read is part of the source's access check, so it runs
            // here rather than only in callers that need the row.
            resolved_access = BoardSnapshotRepository::new(state.mysql)
                .require_cloud_project_role(project.number, current_user.id)
                .await
                .map_err(HttpError::internal)?
                .ok_or_else(HttpError::cloud_project_not_found)?;
            BoardSnapshotRepository::new(state.mysql)
                .project_entity(project.number)
                .await
                .map_err(HttpError::internal)?;
            Some(resolved_access.role.as_str())
        }
    };

    let mut context = load_page(state, items, invited_item_id).await?;

    // `human_task_bindings(db, items, user_id, projects=[project])` ->
    // `active_for_issues(db, [item.id for item in eligible])`.
    let eligible: Vec<String> = items
        .iter()
        .filter(|item| {
            item.assignee_user_id == Some(current_user.id)
                && project.provider_is_local
                && !has_blocking_human_metadata(item)
        })
        .map(|item| item.id.clone())
        .collect();
    context.comments_loaded = true;
    context.comments = repository
        .list_assignment_comments_for_items(&eligible)
        .await
        .map_err(HttpError::internal)?;

    // `_visible_ids(db, items, user_id, access)`: every item outside the
    // caller's `open` reach is a restricted id; the related-item read only
    // runs for that subset, and the source skips it entirely when it is empty
    // (`read_context.py:152-158`).
    let restricted = access_role
        .map(|role| restricted_item_ids(items, role, project.default_issue_security))
        .unwrap_or_default();
    if !restricted.is_empty() {
        context.related_ids = repository
            .related_item_ids(&restricted, current_user.id)
            .await
            .map_err(HttpError::internal)?;
    }

    let empty: Vec<CommentRow> = Vec::new();
    let mut responses = Vec::with_capacity(items.len());
    for item in items {
        let comments = eligible
            .contains(&item.id)
            .then(|| context.comments.get(&item.id).unwrap_or(&empty).as_slice());
        responses.push(
            response_values_in_context(
                state,
                item,
                current_user,
                project,
                access_role,
                &context,
                comments,
                None,
            )
            .await?,
        );
    }
    Ok(responses)
}

pub(super) async fn load_page(
    state: &LoopItemReads<'_, impl brz_mysql::Mysql>,
    items: &[TaskItemFullRow],
    invited_item_id: Option<&str>,
) -> Result<SharedContext, HttpError> {
    let repository = LoopItemRepository::new(state.mysql);
    let item_ids: Vec<String> = items.iter().map(|item| item.id.clone()).collect();

    // `LoopItemReadContext.load`: every batch input, read once for the page, in
    // the source's field order — executions, users, agents, teams, messages,
    // human bindings, visible ids.
    let execution_rows = repository
        .latest_execution_rows_for_items(&item_ids)
        .await
        .map_err(HttpError::internal)?;
    let mut context = SharedContext {
        invited_item_id: invited_item_id.map(str::to_owned),
        ..SharedContext::default()
    };

    let user_ids = batch_user_ids(items);
    // `agent_ids.update(row.agent_id ...)` / `team_ids.update(row.team_id ...)`:
    // the newest executions iterate in their recorded row order and contribute
    // their own agent and team ids.
    let agent_ids = batch_agent_ids(items, &execution_rows);
    let team_ids = batch_team_ids(items, &execution_rows);
    context.executions = execution_rows
        .into_iter()
        .map(|row| (row.loop_item_id.clone().unwrap_or_default(), row))
        .collect();
    context.users = repository
        .user_names_for_ids(&user_ids)
        .await
        .map_err(HttpError::internal)?;
    context.agents = repository
        .chat_agents_for_ids(&agent_ids)
        .await
        .map_err(HttpError::internal)?;
    context.teams = repository
        .team_names_for_ids(&team_ids)
        .await
        .map_err(HttpError::internal)?;

    // `_messages(db, items)`: the cached task messages named by each item's
    // `ai_state.project_chat_message_id`.
    let mut pairs: Vec<(String, String)> = Vec::new();
    for item in items {
        if let Some(message_id) = item
            .metadata()
            .and_then(|metadata| metadata.ai_state.as_ref())
            .and_then(|state| state.get("project_chat_message_id"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            pairs.push((item.id.clone(), message_id.to_string()));
        }
    }
    context.messages = repository
        .messages_for_items(&pairs)
        .await
        .map_err(HttpError::internal)?;

    Ok(context)
}

/// Load a mixed-project page once, reusing the assignments read for personal work.
pub(crate) async fn personal_work_views(
    state: &LoopItemReads<'_>,
    items: &[TaskItemFullRow],
    user: &UserRow,
    grants: &[ProjectAccess],
    assignments: &std::collections::HashMap<String, Vec<CommentRow>>,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    if items.is_empty() {
        return Ok(vec![]);
    }
    let mut context = load_page(state, items, None).await?;
    context.comments_loaded = true;
    let mut restricted = PyStrSetOrder::new();
    let mut groups: Vec<(&ProjectAccess, Vec<usize>)> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let grant = grants
            .iter()
            .find(|g| g.project.id == item.cloud_project_id)
            .ok_or_else(HttpError::cloud_project_not_found)?;
        if !has_permission(&grant.role, "Maintainer")
            && item_security_level(item, grant.project.default_issue_security()) != "open"
        {
            restricted.add(&item.id);
        }
        if let Some((_, indices)) = groups
            .iter_mut()
            .find(|(g, _)| g.project.id == item.cloud_project_id)
        {
            indices.push(index)
        } else {
            groups.push((grant, vec![index]))
        }
    }
    let ids = restricted.order();
    if !ids.is_empty() {
        context.related_ids = LoopItemRepository::new(state.mysql)
            .related_item_ids(&ids, user.id)
            .await
            .map_err(HttpError::internal)?;
    }
    let mut views = Vec::with_capacity(items.len());
    for (grant, indices) in groups {
        let p = &grant.project;
        let facts = ProjectFacts {
            number: p.id.parse().unwrap_or_default(),
            visibility: &p.visibility(),
            provider_is_local: p.task_provider() == "local",
            default_issue_security: p.default_issue_security(),
        };
        for index in indices {
            let item = &items[index];
            let eligible = item.assignee_user_id == Some(user.id)
                && facts.provider_is_local
                && !has_blocking_human_metadata(item);
            let comments = eligible.then(|| {
                assignments
                    .get(&item.id)
                    .map(Vec::as_slice)
                    .unwrap_or_default()
            });
            let view = response_values_in_context(
                state,
                item,
                user,
                &facts,
                Some(&grant.role),
                &context,
                comments,
                None,
            )
            .await?;
            views.push((index, view));
        }
    }
    views.sort_unstable_by_key(|(i, _)| *i);
    Ok(views.into_iter().map(|(_, view)| view).collect())
}
