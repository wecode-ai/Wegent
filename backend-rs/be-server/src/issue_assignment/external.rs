// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! External providers own the assignee label. Their local task row is an
//! index for history, dispatch and notifications, without a local edit cycle.

use brz_http::RequestHttp;
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::json;
use wegent_project_coordination::{
    board_snapshot::{external_provider as provider, repository::ProjectRow},
    cloud_projects::{members::ProjectEntityRow, role_for_priority},
    loop_item_pages::{PageIssue, get_issue, projection::issue_response_with_on},
    loop_tasks::loop_repository::split_external_item_id,
};

use super::*;
use crate::{
    background_jobs::project::{assignments, groups, queue, store},
    project_activity_comments::project_access_details_on,
};

pub(super) struct Saved {
    project: ProjectRow,
    role: &'static str,
    actor: UserRow,
    issue: PageIssue,
    effects: Effects,
    named_recipient: Option<NamedRecipient>,
}

enum NamedRecipient {
    Team(i32, String),
    Group(String, String),
}

impl Saved {
    pub(super) async fn response(
        self,
        state: &Arc<AppState>,
    ) -> Result<LoopItemResponse, FastApiError> {
        if let Some(notice) = self.effects.human_notice {
            crate::issue_notification::deliver(state, vec![notice]);
        }
        if let Some(notification) = self.effects.notification {
            let state = Arc::clone(state);
            tokio::spawn(async move {
                notifications::deliver(&state, notification).await;
            });
        }
        if let Some(execution) = self.effects.queued {
            crate::background_jobs::robot::wake_after_enqueue(state, execution).await;
        }
        let projected = issue_response_with_on(
            &mut &state.mysql,
            &self.project,
            self.role,
            self.actor.id,
            &self.issue,
            true,
            true,
            Some((self.actor.id, &self.actor.user_name)),
        )
        .await
        .map_err(assignment_write_error)?;
        let mut response = projected.into_loop_items();
        match self.named_recipient {
            Some(NamedRecipient::Team(id, name)) => {
                response.assignee_team_id = Some(id);
                response.assignee_team_name = Some(name);
            }
            Some(NamedRecipient::Group(id, name)) => {
                response.assignee_group_id = Some(id);
                response.assignee_group_name = Some(name);
            }
            None => {}
        }
        Ok(response)
    }
}

fn invalid(reason: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason)
}

fn replacement_labels(
    mut tags: Vec<String>,
    creator: Option<&String>,
    priority: &str,
    status: &str,
    security: &str,
    kind: &str,
    id: &str,
) -> Vec<String> {
    if let Some(creator) = creator {
        tags.push(creator.clone());
    }
    if priority != "none" {
        tags.push(format!("wegent:priority:{priority}"));
    }
    tags.push(format!("wegent:status:{status}"));
    tags.push(format!("wegent:assignee:{kind}:{id}"));
    tags.push(format!("wegent:security:{security}"));
    let mut seen = std::collections::HashSet::new();
    tags.retain(|tag| seen.insert(tag.clone()));
    tags
}

async fn write_labels(
    http: &RequestHttp<'_>,
    key: &str,
    project: &ProjectRow,
    number: i64,
    labels: &[String],
) -> Result<PageIssue, FastApiError> {
    let provider = project.task_provider();
    let conflict = |reason| FastApiError::detail(StatusCode::CONFLICT, reason);
    let (config, token) = provider::resolve_provider_config(key, project).map_err(conflict)?;
    let repo = provider::provider_repository(&config).map_err(conflict)?;
    let url = provider::issue_get_url(&provider, &config, &repo, number);
    let updated = provider::replace_issue_labels(http, &token, &provider, &url, labels)
        .await
        .map_err(provider::RequestError::into_fastapi)?;
    serde_json::from_value(updated).map_err(|_| HttpError::internal_detail().into_fastapi())
}

enum Recipient {
    Human(i32, repository::User),
    Runner(Box<runner::Target>),
    Group(Box<(store::Node, groups::GroupAssignment)>),
}

impl Recipient {
    fn details(&self) -> (&'static str, String, &str) {
        match self {
            Self::Human(id, user) => ("user", id.to_string(), &user.user_name),
            Self::Runner(t) => (t.kind, t.id.clone(), &t.name),
            Self::Group(pair) => (
                "group",
                pair.1.issue.metadata.0["collaboration_group"]["id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                pair.1.group["name"].as_str().unwrap_or_default(),
            ),
        }
    }
}

async fn human(
    tx: &mut Tx,
    project: &ProjectEntityRow,
    mode: &str,
    id: &str,
) -> MysqlResult<Result<Recipient, FastApiError>> {
    let Ok(id) = id.trim().parse::<i32>() else {
        return Ok(Err(invalid("User assignee id must be numeric")));
    };
    let participants = members::active_project_participant_ids_on(
        &mut &mut *tx,
        project.id.parse().map_err(|_| MysqlError::RowNotFound)?,
        project.workspace_id,
        mode,
        "Developer",
    )
    .await?;
    if !participants.contains(&id) {
        return Ok(Err(invalid("Assignee is not a member of this project")));
    }
    let Some(user) = repository::active_assignee(tx, id).await? else {
        return Ok(Err(invalid("Assignee does not exist")));
    };
    Ok(Ok(Recipient::Human(id, user)))
}

fn snapshot(scope: &Scope<'_>, current: &LoopItemResponse) -> store::Node {
    store::Node {
        id: scope.issue.into(),
        resource_type: "task".into(),
        cloud_project_id: scope.project.into(),
        parent_id: current.parent_id.clone().unwrap_or_default(),
        loop_item_id: String::new(),
        name: String::new(),
        project_key: String::new(),
        next_item_number: 1,
        local_project_id: 0,
        assignee_user_id: i64::from(current.assignee_user_id.unwrap_or_default()),
        assignee_team_id: 0,
        priority: current.priority.clone(),
        title: current.title.clone(),
        description: current.description.clone(),
        status: current.status.clone(),
        source: String::new(),
        created_by_user_id: current.created_by_user_id,
        user_id: 0,
        task_user_id: 0,
        task_id: String::new(),
        task_title: String::new(),
        device_id: String::new(),
        backend_task_id: 0,
        assignee_agent_id: String::new(),
        metadata: Json(json!({"external_index":true, "tags":[]})),
        due_at: None,
        version: 1,
    }
}

pub(super) async fn assign(
    tx: &mut Tx,
    state: &AppState,
    http: &RequestHttp<'_>,
    actor: UserRow,
    item_id: &str,
    input: &AssignmentInput,
) -> MysqlResult<Result<Saved, FastApiError>> {
    // The endpoint detects the provider, then assign resolves the project
    // again by key before checking the requester’s role.
    let Some(project) = find_external_project_on(&mut &mut *tx, item_id).await? else {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    };
    let Some((_, number)) = split_external_item_id(item_id) else {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    };
    let Ok(project_id) = project.id.parse::<i64>() else {
        return Ok(Err(HttpError::cloud_project_not_found().into_fastapi()));
    };
    let Some(access) = project_access_details_on(&mut &mut *tx, project_id, actor.id).await? else {
        return Ok(Err(HttpError::cloud_project_not_found().into_fastapi()));
    };
    let Some(entity) = members::project_entity_on(&mut &mut *tx, project_id).await? else {
        return Ok(Err(HttpError::cloud_project_not_found().into_fastapi()));
    };
    let Some(role) =
        role_for_priority(access.priority).filter(|r| members::has_permission(r, "Viewer"))
    else {
        return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
    };
    // Serialize direct owner changes before reading the provider. A concurrent
    // assignment must observe the preceding write, even if the local journal
    // still has an active event for someone the provider removed.
    let existing = if input.direct_user() && members::has_permission(role, "Developer") {
        store::locked_existing(tx, "task", item_id).await?
    } else {
        store::get_on(&mut &mut *tx, "task", item_id).await?
    };
    let issue = match get_issue(http, &state.auth.jwt_key, &project, number).await {
        Ok(issue) => issue,
        Err(error) => return Ok(Err(error)),
    };
    let current = issue_response_with_on(
        &mut &mut *tx,
        &project,
        role,
        actor.id,
        &issue,
        true,
        true,
        Some((actor.id, &actor.user_name)),
    )
    .await?
    .into_loop_items();
    if !current.can_view_detail {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    }
    if !members::has_permission(role, "Developer") {
        return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
    }
    if input.redeliver {
        return Ok(Err(invalid("Redelivery requires a native project Issue")));
    }
    let scope = Scope {
        project: &project.id,
        issue: item_id,
        actor: actor.id,
    };
    let mut node = snapshot(&scope, &current);
    if let Some(index) = &existing {
        if index.cloud_project_id != project.id {
            return Ok(Err(HttpError::todo_not_found().into_fastapi()));
        }
        node.metadata.0 = index.meta();
        node.metadata.0["external_index"] = json!(true);
        node.version = index.version;
    }
    let recipient = match input.assignee_type {
        AssigneeType::User => {
            human(tx, &entity, project.membership_mode(), &input.assignee_id).await?
        }
        AssigneeType::Agent | AssigneeType::Team => {
            runner::resolve(tx, state, &scope, &node, input, runner::Origin::External)
                .await?
                .map(|target| Recipient::Runner(Box::new(target)))
        }
        AssigneeType::Group => {
            let project_node = repository::project_node(&mut &mut *tx, scope.project).await?;
            match groups::prepare_assignment(
                state,
                &project_node,
                node.clone(),
                &input.assignee_id,
                i64::from(actor.id),
                runner::context(input),
            )
            .await
            {
                Ok(assignment) => Ok(Recipient::Group(Box::new((project_node, assignment)))),
                Err(error)
                    if error.is::<crate::background_jobs::project::routing::DeferredChoice>() =>
                {
                    Err(runner::routing_error(tx, state, actor.id, error).await?)
                }
                Err(_) => Err(invalid("Collaboration group is not in this project")),
            }
        }
    };
    let recipient = match recipient {
        Ok(recipient) => recipient,
        Err(error) => return Ok(Err(error)),
    };
    let (kind, id, name) = recipient.details();
    let labels = issue.labels();
    let creator = labels.iter().find(|tag| tag.starts_with("wegent:creator:"));
    let labels = replacement_labels(
        current.tags,
        creator,
        &current.priority,
        &current.status,
        current.security_level,
        kind,
        &id,
    );
    let issue = match write_labels(http, &state.auth.jwt_key, &project, number, &labels).await {
        Ok(issue) => issue,
        Err(error) => return Ok(Err(error)),
    };
    state.issue_page_cache.invalidate_project(&project.id);
    // The shared page projection resolves user and agent labels. Team and
    // group names were just resolved during authorization. Only use them
    // when the provider actually returned this assignment.
    let named_recipient = if issue
        .labels()
        .contains(&format!("wegent:assignee:{kind}:{id}"))
    {
        match kind {
            "team" => id
                .parse()
                .ok()
                .map(|id| NamedRecipient::Team(id, name.to_owned())),
            "group" => Some(NamedRecipient::Group(id, name.to_owned())),
            _ => None,
        }
    } else {
        None
    };
    node.title = issue.title().unwrap_or(item_id).to_owned();
    node.description = issue.description(&project.task_provider());
    let effects = persist(
        tx,
        state,
        &scope,
        &actor,
        &entity,
        node,
        existing.is_some(),
        recipient,
        input,
    )
    .await?;
    Ok(Ok(Saved {
        named_recipient,
        project,
        role,
        actor,
        issue,
        effects,
    }))
}

fn update_metadata(meta: &mut Value, actor: i32, kind: &str, id: &str, name: &str) {
    meta["external_index"] = json!(true);
    if let Some(fields) = meta.as_object_mut() {
        fields.remove("collaboration_group");
        fields.remove("collaboration_group_assignment_key");
    }
    assignments::history(meta, i64::from(actor), kind, id, name);
}

async fn save_index(tx: &mut Tx, node: &store::Node, exists: bool, group: bool) -> MysqlResult<()> {
    // The in-memory projection uses zero for an absent team. The stored
    // foreign key must reference a real Kind or be NULL.
    let team_id = (node.assignee_team_id != 0).then_some(node.assignee_team_id);
    if !exists {
        let mut values = json!({
            "id":node.id,"cloud_project_id":node.cloud_project_id,"version":1,
            "assignee_user_id":node.assignee_user_id,"assignee_agent_id":node.assignee_agent_id,
            "assignee_team_id":team_id,"metadata":node.metadata.0
        });
        if group {
            values["title"] = json!(node.title);
            values["description"] = json!(node.description);
            values["priority"] = json!(node.priority);
            values["status"] = json!(node.status);
        }
        store::insert(tx, "task", values).await?;
    } else if group {
        tx.execute(
            "UPDATE loop_items SET assignee_user_id=0,assignee_agent_id='',assignee_team_id=NULL,metadata=?,title=?,description=?,priority=?,status=?,updated_at=CURRENT_TIMESTAMP(6) WHERE id=? AND resource_type='task'",
            (Json(&node.metadata.0),node.title.as_str(),node.description.as_str(),node.priority.as_str(),node.status.as_str(),node.id.as_str()),
        ).await?;
    } else {
        tx.execute(
            "UPDATE loop_items SET assignee_user_id=?,assignee_agent_id=?,assignee_team_id=?,metadata=?,updated_at=CURRENT_TIMESTAMP(6) WHERE id=? AND resource_type='task'",
            (node.assignee_user_id,node.assignee_agent_id.as_str(),team_id,Json(&node.metadata.0),node.id.as_str()),
        ).await?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn persist(
    tx: &mut Tx,
    state: &AppState,
    scope: &Scope<'_>,
    actor: &UserRow,
    project: &ProjectEntityRow,
    mut node: store::Node,
    exists: bool,
    mut recipient: Recipient,
    input: &AssignmentInput,
) -> MysqlResult<Effects> {
    let previous = node.assignee_user_id;
    node.assignee_user_id = 0;
    match &mut recipient {
        Recipient::Group(pair) => {
            let (project, assignment) = pair.as_mut();
            node.metadata = assignment.issue.metadata.clone();
            node.metadata.0["collaboration_group"] = assignment.group.clone();
            assignment.issue = node;
            save_index(tx, &assignment.issue, exists, true).await?;
            groups::record_coordination_on(tx, project, assignment).await?;
            return runner::finish_group(tx, state, project, assignment, input, None, None).await;
        }
        Recipient::Human(id, _) => node.assignee_user_id = i64::from(*id),
        Recipient::Runner(target) => {
            if target.kind == "agent" {
                node.assignee_agent_id = target.id.clone();
            } else {
                node.assignee_team_id = target.team_id.ok_or(MysqlError::RowNotFound)?;
            }
        }
    }
    let (kind, id, name) = recipient.details();
    update_metadata(&mut node.metadata.0, actor.id, kind, &id, name);
    save_index(tx, &node, exists, false).await?;
    let (event, _) = journal::record(
        tx,
        scope,
        &NewAssignment {
            member_type: if kind == "user" { "human" } else { "agent" },
            member_id: &id,
            name,
            workflow_step: input.workflow_step.as_deref().unwrap_or_default(),
            notify: input.notify_assignee,
            trigger: input.trigger.as_str(),
            repeat: if input.direct_user() && previous != node.assignee_user_id {
                journal::Repeat::ProviderChange
            } else {
                journal::Repeat::Reuse
            },
        },
    )
    .await?;
    let mut effects = Effects::default();
    if !event.created {
        return Ok(effects);
    }
    match recipient {
        Recipient::Runner(target) => {
            let origin = if target.kind == "agent" {
                "robot"
            } else {
                "team"
            };
            let execution = queue::enqueue_intent_on(
                tx,
                &node,
                None,
                &format!("project_{origin}:{}", node.id),
                target.admission.as_ref().ok_or(MysqlError::RowNotFound)?,
            )
            .await?;
            effects.track_execution(&execution);
        }
        Recipient::Human(id, user) if input.notify_assignee && previous != i64::from(id) => {
            let advance = inbox::stage(tx, scope, id, &event.id).await?;
            let mut item = repository::item_on(&mut &mut *tx, scope.issue, false)
                .await?
                .ok_or(MysqlError::RowNotFound)?;
            item.entity.title = Some(node.title);
            item.entity.description = Some(node.description);
            item.entity.status = Some(node.status);
            item.entity.priority = Some(node.priority);
            item.entity.due_at = None;
            effects.human_notice =
                notification::stage(tx, project, &item, actor, (id, &user), &event.id).await?;
            advance.flush(tx).await?;
            if let Some(notice) = &effects.human_notice {
                notice.flush(tx).await?;
            }
        }
        _ => {}
    }
    Ok(effects)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_creator_and_public_tags_and_short_assignee_label() {
        let creator = "wegent:creator:9:Alice".to_owned();
        let labels = replacement_labels(
            vec!["bug".into(), "bug".into()],
            Some(&creator),
            "high",
            "pending",
            "related",
            "user",
            "12",
        );
        assert_eq!(
            labels,
            [
                "bug",
                "wegent:creator:9:Alice",
                "wegent:priority:high",
                "wegent:status:pending",
                "wegent:assignee:user:12",
                "wegent:security:related"
            ]
        );
    }

    #[test]
    fn omits_unset_priority_and_preserves_open_security() {
        assert_eq!(
            replacement_labels(vec![], None, "none", "completed", "open", "group", "42"),
            [
                "wegent:status:completed",
                "wegent:assignee:group:42",
                "wegent:security:open"
            ]
        );
    }

    #[test]
    fn index_history_preserves_ai_state_without_local_content_revision() {
        let mut metadata = json!({"collaboration_group":{"id":"3"},
            "collaboration_group_assignment_key":"abc","ai_state":{"status":"waiting"}});
        update_metadata(&mut metadata, 9, "agent", "robot", "Robot");
        assert_eq!(metadata["external_index"], true);
        assert_eq!(metadata["ai_state"]["status"], "waiting");
        assert_eq!(metadata["assignment_history"][0]["to_id"], "robot");
        assert!(metadata.get("content_revision").is_none());
        assert!(metadata.get("collaboration_group").is_none());
        assert!(metadata.get("collaboration_group_assignment_key").is_none());
    }
}
