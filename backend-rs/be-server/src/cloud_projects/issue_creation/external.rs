// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! GitHub and GitLab own the Issue. The local index only supports badges
//! and native dispatch, so a normal human assignment does not add a task.
use crate::background_jobs::robot::QueueContext;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use std::{collections::HashSet, sync::Arc};
use wegent_project_coordination::loop_item_pages::IssuePageCache;

use brz_http::RequestHttp;
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_project_coordination::{
    board_snapshot::{external_provider, repository::ProjectRow},
    cloud_projects::{
        cloud_project_not_found, members, provider_access_statement, role_for_priority,
    },
    loop_item_pages::{
        PageIssue, get_issue,
        projection::{issue_response_with_on, priority_from_labels},
        with_parent,
    },
    loop_tasks::{
        http_error::HttpError,
        item_response::LoopItemResponse,
        loop_repository::{find_external_project_on, split_external_item_id},
    },
    project_issues::update_change_request_source,
};
use wegent_project_notifications::Pending;

use super::{delivery, input::Input, invalid};
use crate::{
    background_jobs::project::{authority, groups, store},
    http_compat::FastApiError,
    issue_assignment::{InitialAssignment, InitialEffects, initial_assignment},
};

pub(super) struct Notices {
    project: String,
    effects: Option<InitialEffects>,
    notices: Vec<Pending>,
}

impl Notices {
    pub(super) async fn deliver(
        self,
        queue: &Arc<QueueContext>,
        issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    ) {
        for notice in self.notices {
            delivery::submit(issue_notices, notice);
        }
        if let Some(effects) = self.effects {
            effects.deliver(queue, &self.project).await;
        }
    }
}

fn status(input: &Input) -> Result<&str, FastApiError> {
    if input.start_at.is_some() || input.due_at.is_some() {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Scheduling is not supported by this Issue provider",
        ));
    }
    let value = input
        .status
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("inbox");
    if !matches!(
        value,
        "inbox" | "pending" | "in_progress" | "in_review" | "completed"
    ) {
        return Err(invalid("Unsupported board status"));
    }
    Ok(value)
}

pub(super) fn labels(
    input: &Input,
    creator: i32,
    name: &str,
    status: &str,
    security: &str,
    assignee: Option<&str>,
) -> Vec<String> {
    let mut labels: Vec<_> = input
        .tags
        .iter()
        .filter(|tag| {
            ![
                "wegent:priority:",
                "wegent:status:",
                "wegent:assignee:",
                "wegent:security:",
                "wegent:creator:",
            ]
            .iter()
            .any(|prefix| tag.starts_with(prefix))
        })
        .cloned()
        .collect();
    let name = name.replace([':', ','], " ");
    labels.push(format!("wegent:creator:{creator}:{}", name.trim()));
    let priority = input.priority.as_str();
    if priority != "none" {
        labels.push(format!("wegent:priority:{priority}"));
    }
    labels.push(format!("wegent:status:{status}"));
    if let Some(assignee) = assignee {
        labels.push(format!("wegent:assignee:{assignee}"));
    }
    labels.push(format!("wegent:security:{security}"));
    let mut seen = HashSet::new();
    labels.retain(|label| seen.insert(label.clone()));
    labels
}

/// Resolve the actor and assignee before making a non-idempotent provider call.
async fn assignee(
    mysql: &MysqlService,
    tx: &mut Tx,
    project: &ProjectRow,
    workspace: Option<i64>,
    actor: i32,
    input: &Input,
) -> Result<Option<String>, FastApiError> {
    if let Some(agent) = input
        .assignee_agent_id
        .as_deref()
        .filter(|id| !id.is_empty())
    {
        let active: Option<(String,)> = tx.fetch_optional(
            "SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='chat_agent' AND status='active'",
            (agent,project.id.as_str()),
        ).await.map_err(HttpError::internal)?;
        if active.is_none() {
            return Err(invalid("Robot is not active in this project"));
        }
        return Ok(Some(format!("agent:{agent}")));
    }
    if let Some(group) = input
        .assignee_group_id
        .as_deref()
        .filter(|id| !id.is_empty())
    {
        groups::authorize(mysql, &project.id, group, i64::from(actor))
            .await
            .map_err(|_| invalid("Collaboration group is not in this project"))?;
        return Ok(Some(format!("group:{group}")));
    }
    if let Some(team) = input.assignee_team_id {
        authority::team_on(&mut &mut *tx, &project.id, team)
            .await
            .map_err(|_| invalid("Assigned Team is not available in this project"))?;
        return Ok(Some(format!("team:{team}")));
    }
    if let Some(id) = input.assignee_user_id.filter(|id| *id != 0) {
        let project_id = project.id.parse().map_err(|_| cloud_project_not_found())?;
        let participants = members::active_project_participant_ids_on(
            &mut &mut *tx,
            project_id,
            workspace,
            project.membership_mode(),
            "Developer",
        )
        .await
        .map_err(HttpError::internal)?;
        if !participants.contains(&id) {
            return Err(invalid("Assignee is not a member of this project"));
        }
        return Ok(Some(format!("user:{id}")));
    }
    Ok(None)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn create(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_page_cache: &IssuePageCache,
    http: &RequestHttp<'_>,
    tx: &mut Tx,
    project_id: i64,
    actor: Arc<UserRow>,
    input: &Input,
) -> Result<(super::Created, Option<super::automation::Selection>), FastApiError> {
    let draft = prepare(lookup, tx, project_id, &actor, input).await?;
    let selected = draft.select(tx, project_id, input).await?;
    let issue = draft
        .publish(auth_config, issue_page_cache, http, input)
        .await?;
    let created = draft.record(lookup, erp, tx, actor, input, issue).await?;
    Ok((created, selected))
}

pub(super) struct Draft {
    pub project: ProjectRow,
    role: &'static str,
    metadata: Option<Json<Value>>,
    dispatch: bool,
    tags: Vec<String>,
}

pub(super) async fn prepare(
    lookup: ResourceLookup<'_>,
    tx: &mut Tx,
    project_id: i64,
    actor: &UserRow,
    input: &Input,
) -> Result<Draft, FastApiError> {
    let row: MysqlRow = tx
        .fetch_optional(provider_access_statement(actor.id, project_id), ())
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(cloud_project_not_found)?;
    let priority = row.get_required("priority").map_err(HttpError::internal)?;
    let workspace = row.get("workspace_id").map_err(HttpError::internal)?;
    let metadata: Option<Json<Value>> = row
        .get("loop_items_metadata")
        .map_err(HttpError::internal)?;
    let project = ProjectRow::from_mysql_row(row).map_err(HttpError::internal)?;
    if !matches!(project.task_provider().as_str(), "github" | "gitlab") {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Project is not external",
        ));
    }
    let role = role_for_priority(priority)
        .filter(|r| members::has_permission(r, "Developer"))
        .ok_or_else(|| FastApiError::forbidden("Insufficient permission"))?;
    project
        .project_key
        .as_deref()
        .filter(|key| !key.is_empty())
        .ok_or_else(FastApiError::internal)?;
    let status = status(input)?;
    let recipient = assignee(lookup.mysql, tx, &project, workspace, actor.id, input).await?;
    let tags = labels(
        input,
        actor.id,
        &actor.user_name,
        status,
        project.default_issue_security(),
        recipient.as_deref(),
    );
    Ok(Draft {
        project,
        role,
        metadata,
        dispatch: recipient.is_some_and(|r| !r.starts_with("user:")),
        tags,
    })
}

impl Draft {
    pub async fn select(
        &self,
        tx: &mut Tx,
        project_id: i64,
        input: &Input,
    ) -> Result<Option<super::automation::Selection>, FastApiError> {
        super::automation::select(
            tx,
            project_id,
            &self.project.task_provider(),
            input,
            self.metadata
                .as_ref()
                .and_then(|m| m.0.get("workflow_definition")),
        )
        .await
        .map_err(HttpError::internal)?
    }
    pub async fn publish(
        &self,
        auth_config: &AuthConfig,
        issue_page_cache: &IssuePageCache,
        http: &RequestHttp<'_>,
        input: &Input,
    ) -> Result<PageIssue, FastApiError> {
        let project = &self.project;
        let body = with_parent(&input.description, input.parent_id.as_deref());
        let created = external_provider::create_issue(
            http,
            &auth_config.jwt_key,
            project,
            &input.title,
            &body,
            &self.tags,
        )
        .await?;
        issue_page_cache.invalidate_project(&project.id);
        let issue: PageIssue =
            serde_json::from_value(created).map_err(|_| FastApiError::internal())?;
        if issue.number() <= 0 {
            return Err(FastApiError::internal());
        }
        Ok(issue)
    }

    pub async fn record(
        self,
        lookup: ResourceLookup<'_>,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
        tx: &mut Tx,
        actor: Arc<UserRow>,
        input: &Input,
        issue: PageIssue,
    ) -> Result<super::Created, FastApiError> {
        let Self {
            project,
            role,
            metadata,
            dispatch,
            ..
        } = self;
        let key = project
            .project_key
            .as_deref()
            .ok_or_else(FastApiError::internal)?;
        let item_id = format!("{key}-{}", issue.number());
        persist_index(tx, &project, &item_id, input, dispatch, &issue).await?;
        let effects = if dispatch {
            let assignment = InitialAssignment {
                implicit_robot: false,
                assignee_agent_id: input.assignee_agent_id.clone(),
                assignee_team_id: input.assignee_team_id,
                assignee_group_id: input.assignee_group_id.clone(),
                runner_selection: input.runner_selection.clone(),
                notify_assignee: input.notify_assignee,
            };
            Some(
                initial_assignment(tx, lookup, erp, &project.id, &item_id, actor.id, assignment)
                    .await
                    .map_err(HttpError::internal)??,
            )
        } else {
            None
        };
        let item = project_issue(lookup.mysql, tx, &project, role, &actor, &issue).await?;
        let statuses = metadata
            .as_ref()
            .and_then(|m| m.0.as_object())
            .map(super::metadata_board_statuses)
            .unwrap_or_default();
        let bucket = statuses
            .iter()
            .find(|(id, _)| id == &item.status)
            .map(|(_, name)| name.as_str())
            .filter(|name| !name.is_empty())
            .unwrap_or(&item.status);
        let notices = participation(tx, &project, &item, &actor, input, bucket).await?;
        let value = serde_json::to_value(item).map_err(|_| FastApiError::internal())?;
        let notices = Notices {
            project: project.id,
            effects,
            notices,
        };
        Ok(super::Created::External(value, notices, actor))
    }
}

pub(super) async fn persist_index(
    tx: &mut Tx,
    board: &ProjectRow,
    id: &str,
    input: &Input,
    dispatch: bool,
    issue: &PageIssue,
) -> Result<(), FastApiError> {
    let project = board.id.as_str();
    use wegent_backend_persistence::sql_support::quote_sql_literal as quote;
    use wegent_project_coordination::cloud_projects::LOOP_ITEMS_COLUMNS;
    let existing: Option<MysqlRow> = tx
        .fetch_optional(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND \
             loop_items.cloud_project_id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",
                quote(id),
                quote(project)
            ),
            (),
        )
        .await
        .map_err(HttpError::internal)?;
    let mut metadata = match &existing {
        Some(row) => row
            .get::<Json<Value>>("loop_items_metadata")
            .map_err(HttpError::internal)?
            .map(|value| value.0)
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({})),
        None => json!({"external_index":true,"tags":[]}),
    };
    update_change_request_source(
        &mut metadata,
        "issue",
        &format!("{}\n{}", input.title, input.description),
    );
    if existing.is_some() {
        tx.execute(
            "UPDATE loop_items SET metadata=? WHERE id=? AND cloud_project_id=? AND resource_type='task'",
            (Json(metadata), id, project),
        )
        .await
        .map_err(HttpError::internal)?;
    } else if dispatch
        || metadata["badges"]
            .as_array()
            .is_some_and(|badges| !badges.is_empty())
    {
        let mut values =
            json!({"id":id,"cloud_project_id":project,"metadata":metadata,"version":1});
        if dispatch {
            values["priority"] = json!(input.priority.as_str());
            if input.assignee_group_id.is_some() {
                // The provider may have normalized the text or rejected a label.
                values["title"] = json!(issue.title().unwrap_or(id));
                values["description"] = json!(issue.description(&board.task_provider()));
                values["priority"] = json!(priority_from_labels(&issue.labels()));
                values["status"] = json!(issue.status());
            }
        }
        store::insert(tx, "task", values)
            .await
            .map_err(HttpError::internal)?;
    }
    Ok(())
}

async fn participation(
    tx: &mut Tx,
    project: &ProjectRow,
    item: &LoopItemResponse,
    actor: &UserRow,
    input: &Input,
    bucket: &str,
) -> Result<Vec<Pending>, FastApiError> {
    let mut payload = json!({"projectId":project.id,"projectName":project.name,"itemId":item.id,"itemKey":item.id,
        "itemTitle":if item.title.is_empty(){&item.id}else{&item.title},"itemStatus":bucket,
        "itemPriority":(item.priority!="none").then_some(&item.priority)});
    payload
        .as_object_mut()
        .unwrap()
        .retain(|_, value| !value.is_null() && value != "");
    let mut pending = Vec::new();
    if let Some(created) = wegent_project_notifications::issue_created(
        i64::from(actor.id),
        &actor.preferences,
        payload.clone(),
    ) {
        pending.push(created);
    }
    if input.notify_assignee
        && let Some(recipient) = input
            .assignee_user_id
            .filter(|id| *id != 0 && *id != actor.id)
    {
        pending.push(
            wegent_project_notifications::create_on(
                tx,
                i64::from(recipient),
                i64::from(actor.id),
                "issue_participation",
                "你已加入事项",
                "打开 Wework 查看事项。",
                payload,
            )
            .await
            .map_err(HttpError::internal)?,
        );
    }
    Ok(pending)
}

async fn project_issue(
    mysql: &MysqlService,
    tx: &mut Tx,
    project: &ProjectRow,
    role: &str,
    actor: &UserRow,
    issue: &PageIssue,
) -> Result<LoopItemResponse, FastApiError> {
    let mut item = issue_response_with_on(
        &mut &mut *tx,
        project,
        role,
        actor.id,
        issue,
        true,
        true,
        Some((actor.id, &actor.user_name)),
    )
    .await
    .map_err(HttpError::internal)?
    .into_loop_items();
    let labels = issue.labels();
    if let Some(label) = labels
        .iter()
        .find_map(|s| s.strip_prefix("wegent:assignee:"))
    {
        let mut parts = label.splitn(3, ':');
        let kind = parts.next();
        let id = parts.next().unwrap_or_default();
        if kind == Some("team")
            && let Ok(team) = id.parse::<i32>()
        {
            item.assignee_team_id = Some(team);
            item.assignee_team_name =
                if let Some(name) = parts.next().filter(|name| !name.is_empty()) {
                    Some(name.into())
                } else {
                    let name: Option<(String,)> = tx
                        .fetch_optional("SELECT name FROM kinds WHERE id=?", (team,))
                        .await
                        .map_err(HttpError::internal)?;
                    name.map(|(name,)| name)
                };
        } else if kind == Some("group") && !id.is_empty() {
            item.assignee_group_id = Some(id.into());
            item.assignee_group_name =
                groups::authorize(mysql, &project.id, id, i64::from(actor.id))
                    .await
                    .ok()
                    .and_then(|g| g["name"].as_str().map(str::to_owned));
        }
    }
    Ok(item)
}

pub(super) async fn refresh(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    http: &RequestHttp<'_>,
    tx: &mut Tx,
    id: &str,
    actor: &UserRow,
) -> Result<Value, FastApiError> {
    let missing = || HttpError::todo_not_found().into_fastapi();
    let (_, number) = split_external_item_id(id).ok_or_else(missing)?;
    let project = find_external_project_on(&mut &mut *tx, id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(missing)?;
    let priority = super::project_priority_on(
        &mut &mut *tx,
        project.id.parse().map_err(|_| missing())?,
        actor.id,
    )
    .await
    .map_err(HttpError::internal)?
    .ok_or_else(cloud_project_not_found)?;
    let role = role_for_priority(priority)
        .filter(|r| members::has_permission(r, "Viewer"))
        .ok_or_else(|| FastApiError::forbidden("Insufficient permission"))?;
    let issue = get_issue(http, &auth_config.jwt_key, &project, number).await?;
    let result = project_issue(mysql, tx, &project, role, actor, &issue).await?;
    if !result.can_view_detail {
        return Err(missing());
    }
    serde_json::to_value(result).map_err(|_| FastApiError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_uses_one_parent_marker_and_server_owned_labels() {
        let input = Input::decode(json!({
            "title":"Fix",
            "description":"details\r\n  Wegent-Parent: old\n",
            "parent_id":"TEST-1",
            "tags":["bug","bug","wegent:status:completed","wegent:assignee:user:7",
                    "wegent:security:open","wegent:priority:urgent","wegent:creator:7:other"],
            "priority":"high"
        }))
        .unwrap();
        assert_eq!(
            with_parent(&input.description, input.parent_id.as_deref()),
            "details\n\nWegent-Parent: TEST-1"
        );
        assert_eq!(with_parent(&input.description, None), "details");
        assert_eq!(
            labels(&input, 5, "  A:B,C ", "inbox", "related", Some("agent:8")),
            [
                "bug",
                "wegent:creator:5:A B C",
                "wegent:priority:high",
                "wegent:status:inbox",
                "wegent:assignee:agent:8",
                "wegent:security:related"
            ]
        );
    }

    #[test]
    fn provider_rejects_scheduling_before_unsupported_status() {
        let mut input = Input::decode(json!({"title":"Fix"})).unwrap();
        assert_eq!(status(&input).unwrap(), "inbox");
        input.status = Some("unknown".into());
        assert_eq!(
            status(&input).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        input.due_at = Some("2026-01-01T00:00:00".into());
        assert_eq!(status(&input).unwrap_err().status(), StatusCode::CONFLICT);
    }
}
