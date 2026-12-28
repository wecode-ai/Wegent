// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! External providers own the assignee label. Their local task row is an
//! index for history, dispatch and notifications, without a local edit cycle.

#[path = "external_labels.rs"]
pub(super) mod labels;

use brz_http::RequestHttp;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::json;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::{
    board_snapshot::{external_provider as provider, repository::ProjectRow},
    cloud_projects::{members::ProjectEntityRow, role_for_priority},
    loop_item_pages::projection::selected_issue_response_on,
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
    pub(super) effects: Effects,
    named_recipient: Option<NamedRecipient>,
    cancelled: Option<archive::Effects>,
}

enum NamedRecipient {
    Team(i32, String),
    Group(String, String),
}

impl Saved {
    pub(super) async fn response(self, scan: &QueueScan) -> Result<LoopItemResponse, FastApiError> {
        if let Some(cancelled) = self.cancelled {
            cancelled.publish(scan).await;
        }
        if let Some(user) = self.effects.inbox_recipient {
            let queue = scan.queue.clone();
            tokio::spawn(async move {
                super::push::assignments_changed(
                    queue.redis.as_ref(),
                    queue.socketio_redis.as_ref(),
                    [Some(user), None],
                )
                .await;
            });
        }
        if let Some(notification) = self.effects.notification {
            notifications::spawn_delivery(&scan.queue, notification);
        }
        if let Some(execution) = self.effects.queued {
            crate::background_jobs::robot::wake_after_enqueue(&scan.queue, execution).await;
        }
        // Commit expires the provider project. Resolve its current key and
        // metadata before starting the independent notification delivery.
        let projected = async {
            let project = refresh_project(&scan.queue.mysql, &self.project.id).await?;
            issue_response_with_on(
                &mut &scan.queue.mysql,
                &project,
                self.role,
                self.actor.id,
                &self.issue,
                true,
                true,
                // Commit expired the authenticated user in the Source session.
                None,
            )
            .await
        }
        .await;
        if let Some(notice) = self.effects.human_notice {
            crate::issue_notification::deliver(
                &scan.queue.mysql,
                scan.queue.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                vec![notice],
            );
        }
        let projected = projected.map_err(assignment_write_error)?;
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

async fn refresh_project(mysql: &MysqlService, id: &str) -> MysqlResult<ProjectRow> {
    use wegent_backend_persistence::sql_support::quote_sql_literal;
    use wegent_project_coordination::cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN};
    let sql = format!(
        "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",
        quote_sql_literal(id),
    );
    mysql
        .fetch_optional(sql, ())
        .await?
        .ok_or(MysqlError::RowNotFound)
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
    if !kind.is_empty() && !id.is_empty() {
        tags.push(format!("wegent:assignee:{kind}:{id}"));
    }
    if !security.is_empty() {
        tags.push(format!("wegent:security:{security}"));
    }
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
    write_fields(
        http,
        key,
        project,
        number,
        provider::IssueUpdate {
            labels: Some(labels),
            ..Default::default()
        },
    )
    .await
}

async fn write_fields(
    http: &RequestHttp<'_>,
    key: &str,
    project: &ProjectRow,
    number: i64,
    fields: provider::IssueUpdate<'_>,
) -> Result<PageIssue, FastApiError> {
    let provider = project.task_provider();
    let conflict = |reason| FastApiError::detail(StatusCode::CONFLICT, reason);
    let (config, token) = provider::resolve_provider_config(key, project).map_err(conflict)?;
    let repo = provider::provider_repository(&config).map_err(conflict)?;
    let url = provider::issue_get_url(&provider, &config, &repo, number);
    let updated = provider::update_issue(http, &token, &provider, &url, fields)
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
    actor: &UserRow,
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
    // Before commit, db.get(User, actor.id) reuses the authenticated row.
    if id == actor.id {
        return Ok(Ok(Recipient::Human(
            id,
            repository::User {
                user_name: actor.user_name.clone(),
                preferences: Some(actor.preferences.clone()),
            },
        )));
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

fn apply_index(node: &mut store::Node, index: &store::Node) -> Result<(), FastApiError> {
    if index.cloud_project_id != node.cloud_project_id {
        return Err(HttpError::todo_not_found().into_fastapi());
    }
    node.metadata.0 = index.meta();
    node.metadata.0["external_index"] = json!(true);
    node.version = index.version;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn assign(
    tx: &mut Tx,
    scan: &QueueScan,
    issue_page_cache: &IssuePageCache,
    http: &RequestHttp<'_>,
    actor: UserRow,
    project: ProjectRow,
    item_id: &str,
    input: &AssignmentInput,
    notify_self: bool,
    edit: Option<&Value>,
) -> MysqlResult<Result<Saved, FastApiError>> {
    let Some((_, number)) = split_external_item_id(item_id) else {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    };
    let Ok(project_id) = project.id.parse::<i64>() else {
        return Ok(Err(HttpError::cloud_project_not_found().into_fastapi()));
    };
    let Some(access) = project_access_details_on(&mut &mut *tx, project_id, actor.id).await? else {
        return Ok(Err(HttpError::cloud_project_not_found().into_fastapi()));
    };
    let Some(role) =
        role_for_priority(access.priority).filter(|r| members::has_permission(r, "Viewer"))
    else {
        return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
    };
    if let Some(body) = edit {
        if !body["position"].is_null() {
            return Ok(Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Manual ordering is not supported by this Issue provider",
            )));
        }
        if !body["start_at"].is_null() || !body["due_at"].is_null() {
            return Ok(Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Scheduling is not supported by this Issue provider",
            )));
        }
        if body.get("security_level").is_some() && !members::has_permission(role, "Maintainer") {
            return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
        }
        if body.get("archived").is_some() {
            return Ok(Err(invalid("Use project archive actions")));
        }
    }
    let entity = access.into_entity();
    // Serialize the provider read, label replacement and local journal together.
    // Otherwise concurrent writers both observe the previous provider assignee
    // and each records a fresh return to the same recipient.
    let prior = store::locked(tx, "task", item_id).await?;
    let reserve = prior.is_none();
    let index = if let Some(index) = prior {
        index
    } else {
        // READ COMMITTED does not lock an absent key. The unique Issue id
        // serializes concurrent creators without locking the entire project.
        tx.execute("SAVEPOINT external_assignment_index", ())
            .await?;
        store::insert_once(tx, "task", json!({
            "id":item_id,"cloud_project_id":project.id,"metadata":{"external_index":true,"tags":[]}
        })).await?;
        store::locked(tx, "task", item_id)
            .await?
            .ok_or(MysqlError::RowNotFound)?
    };
    let outcome = assign_locked(
        tx,
        scan,
        issue_page_cache,
        http,
        actor,
        project,
        item_id,
        input,
        notify_self,
        edit,
        role,
        number,
        entity,
        index,
    )
    .await?;
    // Domain failures return Ok(Err(...)), so the outer transaction would
    // otherwise commit an empty index for an unauthorized or missing issue.
    if reserve && outcome.is_err() {
        tx.execute("ROLLBACK TO SAVEPOINT external_assignment_index", ())
            .await?;
    }
    Ok(outcome)
}

#[allow(clippy::too_many_arguments)]
async fn assign_locked(
    tx: &mut Tx,
    scan: &QueueScan,
    issue_page_cache: &IssuePageCache,
    http: &RequestHttp<'_>,
    actor: UserRow,
    project: ProjectRow,
    item_id: &str,
    input: &AssignmentInput,
    notify_self: bool,
    edit: Option<&Value>,
    role: &'static str,
    number: i64,
    entity: ProjectEntityRow,
    index: store::Node,
) -> MysqlResult<Result<Saved, FastApiError>> {
    let issue = match get_issue(http, &scan.queue.auth.jwt_key, &project, number).await {
        Ok(issue) => issue,
        Err(error) => return Ok(Err(error)),
    };
    let mut current = selected_issue_response_on(
        &mut &mut *tx,
        &project,
        role,
        actor.id,
        &actor.user_name,
        &issue,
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
    if let Some(body) = edit {
        if !current.can_edit {
            return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
        }
        if let Some(value) = body["priority"].as_str() {
            node.priority = value.into();
        }
        if let Some(value) = body["status"].as_str().filter(|s| !s.is_empty()) {
            node.status = value.into();
        }
        if let Some(value) = body["title"].as_str() {
            node.title = value.into();
        }
        if let Some(value) = body["description"].as_str() {
            node.description = value.into();
        }
    }
    if let Err(error) = apply_index(&mut node, &index) {
        return Ok(Err(error));
    }
    let recipient = match input.assignee_type {
        AssigneeType::User => {
            human(
                tx,
                &actor,
                &entity,
                project.membership_mode(),
                &input.assignee_id,
            )
            .await?
        }
        AssigneeType::Agent | AssigneeType::Team => runner::resolve(
            tx,
            scan.queue.resource_lookup(),
            &scan.queue.erp,
            &scope,
            &node,
            input,
            runner::Origin::External,
        )
        .await?
        .map(|target| Recipient::Runner(Box::new(target))),
        AssigneeType::Group => {
            let project_node = repository::project_node(&mut &mut *tx, scope.project).await?;
            match groups::prepare_assignment(
                scan.queue.resource_lookup(),
                &scan.queue.erp,
                &project_node,
                node.clone(),
                &input.assignee_id,
                i64::from(actor.id),
                runner::context(input),
                groups::AdmissionPolicy::OnAssignmentChange,
            )
            .await
            {
                Ok(assignment) => Ok(Recipient::Group(Box::new((project_node, assignment)))),
                Err(error)
                    if error.is::<crate::background_jobs::project::routing::DeferredChoice>() =>
                {
                    Err(
                        runner::routing_error(tx, scan.queue.resource_lookup(), actor.id, error)
                            .await?,
                    )
                }
                Err(_) => Err(invalid("Collaboration group is not in this project")),
            }
        }
    };
    let recipient = match recipient {
        Ok(recipient) => recipient,
        Err(error) => return Ok(Err(error)),
    };
    // Start a newly admitted manager on the provider and its local index together.
    // A replay, explicit status edit or closed Issue cannot reopen work.
    let start_group = matches!(&recipient, Recipient::Group(pair)
        if pair.1.admission.is_some() && assignments::has_status(&pair.0, "in_progress"))
        && !input.preserve_status
        && edit.is_none_or(|body| body.get("status").is_none())
        && matches!(current.status.as_str(), "inbox" | "pending");
    if start_group {
        current.status = "in_progress".into();
        node.status = current.status.clone();
    }
    let (kind, id, name) = recipient.details();
    let write = if let Some(body) = edit {
        write_combined(
            http,
            &scan.queue.auth.jwt_key,
            &project,
            number,
            body,
            &current,
            &issue,
            (kind, &id),
        )
        .await
    } else {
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
        write_labels(http, &scan.queue.auth.jwt_key, &project, number, &labels).await
    };
    let issue = match write {
        Ok(issue) => issue,
        Err(error) => return Ok(Err(error)),
    };
    if start_group {
        let labels = issue.labels();
        if !labels.contains(&format!("wegent:assignee:group:{id}"))
            || !labels.iter().any(|l| l == "wegent:status:in_progress")
        {
            return Ok(Err(invalid(
                "Issue provider did not confirm group assignment",
            )));
        }
    }
    let cancelled = if edit.is_some() {
        Some(archive::cancel_reassigned(tx, scan, item_id).await?)
    } else {
        None
    };
    issue_page_cache.invalidate_project(&project.id);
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
        &scan.queue.mysql,
        &scope,
        &actor,
        &entity,
        node,
        &index,
        recipient,
        input,
        notify_self,
    )
    .await?;
    if edit.is_some_and(|body| body.get("title").is_some() || body.get("description").is_some()) {
        let content = format!(
            "{}\n{}",
            issue.title().unwrap_or_default(),
            issue.raw_body(&project.task_provider())
        );
        labels::persist_badges(tx, &project.id, item_id, &content).await?;
    }
    Ok(Ok(Saved {
        cancelled,
        named_recipient,
        project,
        role,
        actor,
        issue,
        effects,
    }))
}

async fn save_human_index(
    tx: &mut Tx,
    node: &mut store::Node,
    prior: &store::Node,
) -> MysqlResult<crate::issue_write_schema::LoopNodeSchema> {
    use crate::issue_write_schema::{LoopNodeSchema, json_literal};
    use wegent_backend_persistence::sql_support::quote_sql_literal;
    let meta = node
        .metadata
        .0
        .as_object_mut()
        .ok_or(MysqlError::RowNotFound)?;
    crate::project_activity_comments::protect_runner_binding(tx, &node.id, meta).await?;
    let schema = LoopNodeSchema::load(tx).await?;
    let mut changes = Vec::new();
    if prior.assignee_user_id != node.assignee_user_id {
        changes.push(format!("assignee_user_id={}", node.assignee_user_id));
    }
    if !prior.assignee_agent_id.is_empty() {
        changes.push("assignee_agent_id=''".to_owned());
    }
    if prior.assignee_team_id != 0 {
        changes.push(format!(
            "assignee_team_id={}",
            schema.unset("assignee_team_id", "0")
        ));
    }
    changes.push(format!("metadata={}", json_literal(&node.metadata.0)));
    tx.execute(
        format!(
            "UPDATE loop_items SET {}, updated_at=now() WHERE loop_items.id = {}",
            changes.join(", "),
            quote_sql_literal(&node.id)
        ),
        (),
    )
    .await?;
    Ok(schema)
}

async fn update_metadata(
    meta: &mut Value,
    actor: i32,
    kind: &str,
    id: &str,
    name: &str,
) -> MysqlResult<()> {
    meta["external_index"] = json!(true);
    if let Some(fields) = meta.as_object_mut() {
        fields.remove("collaboration_group");
        fields.remove("collaboration_group_assignment_key");
    }
    let at = chrono::Utc::now();
    assignments::history_at(meta, i64::from(actor), kind, id, name, at.naive_utc());
    Ok(())
}

async fn save_index(tx: &mut Tx, node: &store::Node, group: bool) -> MysqlResult<()> {
    // The in-memory projection uses zero for an absent team. The stored
    // foreign key must reference a real Kind or be NULL.
    let team_id = (node.assignee_team_id != 0).then_some(node.assignee_team_id);
    if group {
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
    mysql: &MysqlService,
    scope: &Scope<'_>,
    actor: &UserRow,
    project: &ProjectEntityRow,
    mut node: store::Node,
    prior: &store::Node,
    mut recipient: Recipient,
    input: &AssignmentInput,
    notify_self: bool,
) -> MysqlResult<Effects> {
    let previous = node.assignee_user_id;
    node.assignee_user_id = 0;
    let next_key = match &recipient {
        Recipient::Group(pair) => Some(pair.1.key.as_str()),
        _ => None,
    };
    let changed = groups::replace_dispatch_on(
        tx,
        scope.project,
        scope.issue,
        &node.metadata.0,
        next_key,
        None,
    )
    .await?;
    match &mut recipient {
        Recipient::Group(pair) => {
            let (project, assignment) = pair.as_mut();
            node.metadata = assignment.issue.metadata.clone();
            node.metadata.0["collaboration_group"] = assignment.group.clone();
            assignment.issue = node;
            save_index(tx, &assignment.issue, true).await?;
            groups::record_coordination_on(tx, project, assignment).await?;
            return runner::finish_group(tx, mysql, project, assignment, input, None, changed)
                .await;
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
    update_metadata(&mut node.metadata.0, actor.id, kind, &id, name).await?;
    let schema = if let Recipient::Human(..) = &recipient {
        Some(save_human_index(tx, &mut node, prior).await?)
    } else {
        save_index(tx, &node, false).await?;
        None
    };
    let (event, _) = journal::record_with_context(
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
        match &recipient {
            Recipient::Human(_, user) => Some(user),
            _ => None,
        },
        schema.map(std::sync::Arc::new),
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
                queue::IntentScope::Reusable(&format!("project_{origin}:{}", node.id)),
                target.admission.as_ref().ok_or(MysqlError::RowNotFound)?,
            )
            .await?;
            effects.track_execution(&execution);
        }
        Recipient::Human(id, user)
            if input.wake_assistant(event.created, previous != i64::from(id)) =>
        {
            let (advance, row) = inbox::stage_assignment(tx, scope, id, &event.id).await?;
            effects.inbox_recipient = Some(id);
            if previous == i64::from(id) || (!notify_self && actor.id == id) {
                advance.flush(tx).await?;
                return Ok(effects);
            }
            let mut item = repository::item_from_row(row)?;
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

    #[tokio::test]
    async fn index_history_preserves_ai_state_without_local_content_revision() {
        let mut metadata = json!({"collaboration_group":{"id":"3"},
            "collaboration_group_assignment_key":"abc","ai_state":{"status":"waiting"}});
        update_metadata(&mut metadata, 9, "agent", "robot", "Robot")
            .await
            .unwrap();
        assert_eq!(metadata["external_index"], true);
        assert_eq!(metadata["ai_state"]["status"], "waiting");
        assert_eq!(metadata["assignment_history"][0]["to_id"], "robot");
        assert!(metadata.get("content_revision").is_none());
        assert!(metadata.get("collaboration_group").is_none());
        assert!(metadata.get("collaboration_group_assignment_key").is_none());
    }
}

fn replace_target(labels: &mut Vec<String>, kind: &str, id: &str) {
    labels.retain(|label| !label.starts_with("wegent:assignee:"));
    let index = labels
        .iter()
        .position(|s| s.starts_with("wegent:security:"))
        .unwrap_or(labels.len());
    labels.insert(index, format!("wegent:assignee:{kind}:{id}"));
}

#[allow(clippy::too_many_arguments)]
async fn write_combined(
    http: &RequestHttp<'_>,
    key: &str,
    project: &ProjectRow,
    number: i64,
    body: &Value,
    current: &LoopItemResponse,
    issue: &PageIssue,
    target: (&str, &str),
) -> Result<PageIssue, FastApiError> {
    let mut labels = labels::labels(
        body,
        &issue.labels(),
        current.tags.clone(),
        &current.priority,
        &current.status,
        current.security_level,
    )?;
    replace_target(&mut labels, target.0, target.1);
    let fields = provider::IssueUpdate {
        title: content::text_field(body, "title")?,
        description: labels::description(body, &current.description, current.parent_id.as_deref())?,
        labels: Some(&labels),
        reopen: body.get("status").is_some(),
    };
    write_fields(http, key, project, number, fields).await
}

#[test]
fn changing_recipient_in_a_content_edit_preserves_security_and_tags() {
    let mut labels = vec![
        "tag".into(),
        "wegent:status:pending".into(),
        "wegent:assignee:user:4".into(),
        "wegent:security:related".into(),
    ];
    replace_target(&mut labels, "group", "7");
    assert_eq!(
        labels,
        [
            "tag",
            "wegent:status:pending",
            "wegent:assignee:group:7",
            "wegent:security:related"
        ]
    );
}
