use super::batch::Batch;
use crate::erp_provider::ErpProvider;
use crate::issue_notification::Notification;
use crate::issue_write_schema::json_literal;
use crate::permissions::ResourceLookup;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;

use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::SessionUser;
use crate::background_jobs::project::{assignments, issues, store};
use crate::background_jobs::robot::QueueContext;
use crate::cloud_projects::members::{self, has_permission};
use crate::cloud_projects::role_for_priority;
use crate::http_compat::FastApiError;

use super::roster::own_selection;
use super::{
    ProjectAssistantRosterEntry, authorize_project, automatic_for, digest, dispatch_status_for,
    dispatch_write_error, effective_autonomy_policy, text, wegent_agent_id,
};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DispatchAssignment {
    #[serde(default)]
    roster_entry_id: Option<String>,
    user_id: i64,
    brief: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssistantDispatchRequest {
    // Older servers reject this discriminator instead of silently resolving a roster entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recipient_type: Option<String>,
    intent_id: String,
    goal: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    due_at: Option<String>,
    #[serde(default)]
    manager_user_id: Option<i64>,
    #[serde(default)]
    confirmation_state: String,
    #[serde(default = "default_risk_level")]
    risk_level: String,
    assignments: Vec<DispatchAssignment>,
}

fn default_risk_level() -> String {
    "high".into()
}

fn recipients(
    request: &AssistantDispatchRequest,
    actor: i32,
    maintainer: bool,
) -> Result<(i32, HashSet<i32>, Option<&str>), FastApiError> {
    let mut selected = HashSet::new();
    let mut own_setting = None;
    for row in &request.assignments {
        let id = i32::try_from(row.user_id).map_err(|_| FastApiError::validation(json!([])))?;
        if !selected.insert(id) {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "One member can have only one assignment per dispatch",
            ));
        }
        if let Some(setting) = row.roster_entry_id.as_deref() {
            // An old client may still choose its owner's own private setting.
            // Never resolve a selector submitted on behalf of another member.
            if request.recipient_type.is_some() || id != actor {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Select a project member by userId without a private assistant",
                ));
            }
            own_setting = Some(setting);
        }
    }
    if request.confirmation_state != "confirmed" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Assistant dispatch requires confirmed assignments",
        ));
    }
    let manager = i32::try_from(request.manager_user_id.unwrap_or(i64::from(actor)))
        .map_err(|_| FastApiError::validation(json!([])))?;
    if manager != actor && !selected.contains(&manager) && !maintainer {
        return Err(FastApiError::forbidden(
            "Dispatch coordinator must be a selected member or project maintainer",
        ));
    }
    selected.insert(manager);
    selected.insert(actor);
    Ok((manager, selected, own_setting))
}

fn unauthorized() -> brz_mysql::MysqlError {
    brz_mysql::MysqlError::InvalidQuery {
        reason: "invalid dispatch recipient".into(),
    }
}

struct Dispatch<'a> {
    lookup: ResourceLookup<'a>,
    erp: &'a Arc<dyn ErpProvider + Send + Sync>,
    batch: Batch,
    schema: crate::issue_write_schema::LoopNodeSchema,
    project: &'a store::Node,
    request: &'a AssistantDispatchRequest,
    actor: i32,
    dispatch_id: &'a str,
    due_at: &'a str,
    own_setting: Option<&'a ProjectAssistantRosterEntry>,
    members: HashMap<i32, members::DispatchMember>,
    pending: Vec<crate::background_jobs::project::notifications::Pending>,
    queued: Vec<i64>,
}

impl Dispatch<'_> {
    async fn flush(&mut self, tx: &mut impl MysqlTransaction) -> brz_mysql::MysqlResult<()> {
        let issues = self.batch.flush(tx, &self.schema).await?;
        let actor = self.members.get(&self.actor).ok_or_else(unauthorized)?;
        let mut notices = Vec::new();
        for issue in issues {
            if let Some(id) = self.batch.assignments.remove(&issue.id) {
                let user = i32::try_from(issue.assignee_user_id).map_err(|_| unauthorized())?;
                let recipient = self.members.get(&user).ok_or_else(unauthorized)?;
                notices.push(Notification::new(
                    wegent_project_notifications::initial_assignment(
                        self.project,
                        &issue,
                        actor,
                        recipient,
                        &id,
                    ),
                    self.actor,
                ));
            } else {
                // Only the owner's explicitly selected and authorized project Agent can run here.
                let entry = self
                    .own_setting
                    .filter(|entry| entry.user_id == issue.assignee_user_id)
                    .ok_or_else(unauthorized)?;
                let job = WegentEnqueue {
                    project: self.project,
                    issue: &issue,
                    entry,
                    dispatch_id: self.dispatch_id,
                    brief: if issue.description.is_empty() {
                        &self.request.goal
                    } else {
                        &issue.description
                    },
                    context: issue.metadata.0["automation"].clone(),
                    assigner: i64::from(self.actor),
                    dispatch_role: if issue.parent_id.is_empty() {
                        "manager"
                    } else {
                        "member"
                    },
                };
                if let Some(notice) =
                    enqueue_wegent_agent(tx, self.lookup, self.erp, &mut self.queued, job).await?
                {
                    self.pending.push(notice);
                }
            }
        }
        Notification::flush_many(tx, &notices).await?;
        self.pending
            .extend(notices.into_iter().map(Notification::into_pending));
        Ok(())
    }

    fn issue(
        &mut self,
        sequence: i64,
        parent: Option<&str>,
        user_id: i32,
        brief: &str,
    ) -> brz_mysql::MysqlResult<DispatchChild> {
        let recipient = self.members.get(&user_id).ok_or_else(unauthorized)?;
        let user_name = &recipient.user_name;
        let target = i64::from(user_id);
        let own = self.own_setting.filter(|entry| entry.user_id == target);
        let role = if parent.is_some() {
            "member"
        } else {
            "manager"
        };
        let mut context = json!({
            "dispatch_id": self.dispatch_id,
            "intent_id": self.request.intent_id,
            "assistant_dispatch": true,
            "risk_level": self.request.risk_level,
        });
        let mut tags = vec!["assistant-dispatch"];
        let mut title = self.request.goal.clone();
        if let Some(root_id) = parent {
            context["parent_issue_id"] = json!(root_id);
            context["owner_user_id"] = json!(user_id);
            tags.push("scoped-assignment");
            title = format!("{title} · {user_name}");
        }
        let mut metadata = issues::issue_metadata(
            self.project,
            i64::from(self.actor),
            &title,
            brief,
            &tags,
            &context,
        );
        assignments::history(
            &mut metadata,
            i64::from(self.actor),
            "user",
            &target.to_string(),
            user_name,
        );
        let status = own.map_or("pending", |entry| {
            dispatch_status_for(entry, &self.request.risk_level)
        });
        if let Some(entry) = own {
            metadata["assistant_owner_user_id"] = json!(user_id);
            metadata["assistant_dispatch_role"] = json!(role);
            metadata["assistant_endpoint_ref"] = json!(entry.endpoint_ref);
            metadata["assistant_autonomy_policy"] =
                effective_autonomy_policy(entry, &self.request.risk_level);
            metadata["publish_policy"] = json!("summary_only");
            metadata["awaiting_public_summary"] = json!(true);
            metadata["risk_level"] = json!(&self.request.risk_level);
            if status != "queued" {
                metadata["queued_reason"] = json!(status);
            }
        }
        let issue_id = format!("{}-{sequence}", self.project.project_key);
        let initial = issues::initial_issue_status(
            self.project,
            i64::from(self.actor),
            &context,
            &mut metadata,
        );
        let mut fields = BTreeMap::from([
            ("id", literal(&issue_id)),
            ("resource_type", "'task'".to_string()),
            ("cloud_project_id", literal(&self.project.id)),
            ("sequence_number", sequence.to_string()),
            ("created_by_user_id", self.actor.to_string()),
            ("assignee_user_id", user_id.to_string()),
            (
                "title",
                literal(&title.chars().take(255).collect::<String>()),
            ),
            ("description", literal(brief)),
            ("priority", "'medium'".to_string()),
            (
                "status",
                literal(if status == "queued" {
                    "queued"
                } else {
                    initial
                }),
            ),
            ("metadata", json_literal(&metadata)),
        ]);
        if let Some(parent) = parent {
            fields.insert("parent_id", literal(parent));
        }
        if !self.due_at.is_empty() {
            fields.insert("due_at", literal(self.due_at));
        }
        self.batch.tasks.push(fields);
        if !own.is_some_and(|entry| {
            entry.endpoint_kind == "wegent_agent" && automatic_for(entry, &self.request.risk_level)
        }) {
            self.batch
                .assign(&self.project.id, &issue_id, self.actor, user_id, user_name);
        }
        Ok(DispatchChild {
            issue_id,
            user_id: target,
            roster_entry_id: own.map(|entry| entry.id.clone()),
            status: status.into(),
        })
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DispatchChild {
    pub(super) issue_id: String,
    pub(super) user_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) roster_entry_id: Option<String>,
    pub(super) status: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssistantDispatchResult {
    pub(super) dispatch_id: String,
    pub(super) intent_id: String,
    pub(super) root_issue_id: String,
    pub(super) manager_user_id: i64,
    pub(super) children: Vec<DispatchChild>,
    pub(super) replayed: bool,
}

fn validate_dispatch(input: &AssistantDispatchRequest) -> Result<(), FastApiError> {
    if input
        .recipient_type
        .as_deref()
        .is_some_and(|kind| kind != "user")
        || input.intent_id.trim().is_empty()
        || input.goal.trim().is_empty()
        || input.assignments.is_empty()
        || !matches!(input.risk_level.as_str(), "low" | "medium" | "high")
        || input
            .assignments
            .iter()
            .any(|row| row.user_id < 1 || row.brief.trim().is_empty())
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Dispatch intent, goal, risk level, and scoped briefs are required",
        ));
    }
    Ok(())
}

fn validate_date(value: &str) -> Result<String, FastApiError> {
    super::super::issue_creation::parse_issue_datetime(value)
        .map(|date| date.format("%Y-%m-%d %H:%M:%S%.f").to_string())
        .map_err(|_| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid dispatch due date",
            )
        })
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/assistant-dispatches")]
async fn create_assistant_dispatch(
    #[inject(execution_queue)] queue: &Arc<QueueContext>,
    project_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<AssistantDispatchResult, FastApiError> {
    let mut request: AssistantDispatchRequest = serde_json::from_value(body).map_err(|_| {
        FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid dispatch body")
    })?;
    request.intent_id = request.intent_id.trim().to_string();
    request.goal = request.goal.trim().to_string();
    for assignment in &mut request.assignments {
        assignment.brief = assignment.brief.trim().to_string();
    }
    validate_dispatch(&request)?;
    let access = authorize_project(&queue.mysql, project_id, user.id, "Developer").await?;
    let dispatch_id = digest(&[
        "assistant-dispatch",
        &access.project.id,
        &user.id.to_string(),
        &request.intent_id,
    ]);
    let request_fingerprint = serde_json::to_string(&request)
        .map(|value| digest(&[&value]))
        .map_err(|_| FastApiError::validation(json!([])))?;
    if let Some(existing) = crate::background_jobs::project::store::get(
        &queue.mysql,
        "assistant_dispatch",
        &dispatch_id,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "assistant dispatch recovery failed");
        FastApiError::internal()
    })? {
        if existing.metadata.0["request_fingerprint"].as_str() != Some(request_fingerprint.as_str())
        {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Dispatch intent already has different content",
            ));
        }
        return Ok(dispatch_from_metadata(
            &dispatch_id,
            &request.intent_id,
            existing.metadata.0,
            true,
        ));
    }
    let task_provider = access
        .project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata| metadata.task_provider.as_deref())
        .unwrap_or("local");
    if matches!(task_provider, "github" | "gitlab" | "dingtalk_aitable") {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Assistant dispatch requires a local Issue provider",
        ));
    }
    let (manager, selected, private_setting) = recipients(
        &request,
        user.id,
        has_permission(
            role_for_priority(access.priority).unwrap_or("Viewer"),
            "Maintainer",
        ),
    )?;
    let project_number = crate::cloud_projects::parse_project_id(project_id)?;
    let due_at = request.due_at.as_deref().map(validate_date).transpose()?;
    let (result, pending, queued) = queue
        .mysql
        .with_transaction(async |tx| {
            // Project locking serializes sequence allocation and intent requests.
            let mut locked_project = issues::lock_issue_project(tx, &access.project.id).await?;
            if let Some(existing) = store::locked(tx, "assistant_dispatch", &dispatch_id).await? {
                if existing.metadata.0["request_fingerprint"].as_str()
                    != Some(request_fingerprint.as_str())
                {
                    return Err(brz_mysql::MysqlError::InvalidQuery {
                        reason: "intent id already has different dispatch content".into(),
                    });
                }
                return Ok((
                    dispatch_from_metadata(
                        &dispatch_id,
                        &request.intent_id,
                        existing.metadata.0,
                        true,
                    ),
                    Vec::new(),
                    Vec::new(),
                ));
            }
            let workspace = crate::background_jobs::project::authority::parent_on(
                &mut &mut *tx,
                &locked_project.id,
            )
            .await
            .map_err(|_| unauthorized())?;
            if Some(workspace) != access.workspace_id {
                return Err(unauthorized());
            }
            let members = members::dispatch_members_on(
                &mut &mut *tx,
                project_number,
                access.workspace_id,
                locked_project.metadata.0["membership_mode"]
                    .as_str()
                    .unwrap_or("inherit"),
                &selected,
            )
            .await?;
            if members.len() != selected.len() {
                return Err(unauthorized());
            }
            let own = match private_setting {
                Some(id) => Some(own_selection(tx, &access.project.id, &user, id).await?),
                None => None,
            };
            let first = issues::reserve_issue_numbers(
                tx,
                &locked_project.id,
                &locked_project.name,
                &mut locked_project.project_key,
                locked_project.next_item_number,
                request.assignments.len() + 1,
            )
            .await?;
            let mut dispatch = Dispatch {
                batch: Batch::default(),
                schema: crate::issue_write_schema::LoopNodeSchema::load(tx).await?,
                lookup: queue.resource_lookup(),
                erp: &queue.erp,
                project: &locked_project,
                request: &request,
                actor: user.id,
                dispatch_id: &dispatch_id,
                due_at: due_at.as_deref().unwrap_or_default(),
                own_setting: own.as_ref(),
                members,
                pending: Vec::new(),
                queued: Vec::new(),
            };
            let root = dispatch.issue(first, None, manager, &request.description)?;
            let mut children = Vec::with_capacity(request.assignments.len());
            // Bound each write and readback without restricting the number of assignees.
            for (number, row) in (first + 1..).zip(&request.assignments) {
                if dispatch.batch.tasks.len() >= 64 {
                    dispatch.flush(tx).await?;
                }
                let id = i32::try_from(row.user_id).map_err(|_| unauthorized())?;
                children.push(dispatch.issue(number, Some(&root.issue_id), id, &row.brief)?);
            }
            dispatch.flush(tx).await?;
            let metadata = json!({
                "intent_id": request.intent_id,
                "root_issue_id": root.issue_id,
                "manager_user_id": manager,
                "children": children,
                "creator_user_id": user.id,
                "request_fingerprint": request_fingerprint,
            });
            dispatch
                .schema
                .insert(
                    tx,
                    BTreeMap::from([
                        ("id", literal(&dispatch_id)),
                        ("resource_type", "'assistant_dispatch'".to_owned()),
                        ("cloud_project_id", literal(&access.project.id)),
                        ("user_id", user.id.to_string()),
                        (
                            "title",
                            literal(&request.goal.chars().take(255).collect::<String>()),
                        ),
                        ("status", "'dispatched'".into()),
                        ("metadata", json_literal(&metadata)),
                    ]),
                )
                .await?;
            Ok((
                AssistantDispatchResult {
                    dispatch_id: dispatch_id.clone(),
                    intent_id: request.intent_id.clone(),
                    root_issue_id: root.issue_id,
                    manager_user_id: i64::from(manager),
                    children,
                    replayed: false,
                },
                dispatch.pending,
                dispatch.queued,
            ))
        })
        .await
        .map_err(dispatch_write_error)?;
    for execution_id in queued {
        crate::background_jobs::robot::wake_after_enqueue(queue, execution_id).await;
    }
    if !pending.is_empty() {
        let queue = queue.clone();
        tokio::spawn(async move {
            for notification in pending {
                crate::background_jobs::project::notifications::deliver(
                    &queue.mysql,
                    queue.redis.as_ref(),
                    queue.recipient.as_deref(),
                    notification,
                )
                .await;
            }
        });
    }
    Ok(result)
}

struct WegentEnqueue<'a> {
    project: &'a store::Node,
    issue: &'a store::Node,
    entry: &'a ProjectAssistantRosterEntry,
    dispatch_id: &'a str,
    brief: &'a str,
    context: Value,
    assigner: i64,
    dispatch_role: &'a str,
}

async fn enqueue_wegent_agent(
    tx: &mut impl MysqlTransaction,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    queued: &mut Vec<i64>,
    request: WegentEnqueue<'_>,
) -> brz_mysql::MysqlResult<Option<crate::background_jobs::project::notifications::Pending>> {
    let WegentEnqueue {
        project,
        issue,
        entry,
        dispatch_id,
        brief,
        mut context,
        assigner,
        dispatch_role,
    } = request;
    let agent_id = wegent_agent_id(&entry.endpoint_ref).ok_or_else(|| {
        brz_mysql::MysqlError::InvalidQuery {
            reason: "Wegent endpoint has no project Agent id".into(),
        }
    })?;
    let owner = issue.assignee_user_id;
    let agent = crate::background_jobs::project::authority::agent(
        lookup.mysql,
        &project.id,
        agent_id,
        owner,
        true,
    )
    .await
    .map_err(|error| brz_mysql::MysqlError::InvalidQuery {
        reason: error.to_string(),
    })?;
    context["dispatch_id"] = json!(dispatch_id);
    context["dispatch_role"] = json!(dispatch_role);
    context["runtime_subject_user_id"] = json!(owner);
    context["runtime_source"] = json!("agent_default");
    context["publish_policy"] = json!("summary_only");
    let mut plan = crate::background_jobs::project::assignments::agent_admission(
        lookup, erp, issue, &agent, assigner, context, brief, None,
    )
    .await
    .map_err(|error| brz_mysql::MysqlError::InvalidQuery {
        reason: error.to_string(),
    })?;
    if entry.availability == "offline" {
        plan.waiting_runtime = true;
    }
    let mut run = project.clone();
    run.id.clear();
    let execution =
        crate::background_jobs::project::queue::enqueue_on(tx, lookup.mysql, issue, &run, &plan)
            .await?;
    if execution.status == "queued" {
        queued.push(execution.id);
    }
    let (_assignment_id, _) = crate::background_jobs::project::assignments::record(
        tx,
        issue,
        "agent",
        &agent.id,
        &entry.user_name,
        assigner,
        true,
        "manual",
        &Value::Null,
    )
    .await?;
    tx.execute(
        "UPDATE loop_items SET assignee_agent_id=?,status=?,metadata=JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.execution_id',?),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
        (
            agent.id.as_str(),
            if entry.availability == "offline" {
                "pending"
            } else {
                "queued"
            },
            execution.id,
            issue.id.as_str(),
        ),
    )
    .await?;
    crate::background_jobs::project::notifications::execution_on(
        tx,
        lookup.mysql,
        project,
        issue,
        execution.id,
        plan.owner,
        &execution.status,
        "",
    )
    .await
}

pub(super) fn dispatch_from_metadata(
    dispatch_id: &str,
    intent_id: &str,
    metadata: Value,
    replayed: bool,
) -> AssistantDispatchResult {
    let mut children: Vec<DispatchChild> =
        serde_json::from_value(metadata["children"].clone()).unwrap_or_default();
    // Existing receipts may predate user-only addressing. Never disclose a
    // private role, device availability or autonomy policy on replay.
    for child in &mut children {
        if metadata["creator_user_id"].as_i64() != Some(child.user_id) {
            child.roster_entry_id = None;
            child.status = "pending".into();
        }
    }
    AssistantDispatchResult {
        dispatch_id: dispatch_id.into(),
        intent_id: intent_id.into(),
        root_issue_id: text(&metadata, "root_issue_id"),
        manager_user_id: metadata["manager_user_id"].as_i64().unwrap_or_default(),
        children,
        replayed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> AssistantDispatchRequest {
        serde_json::from_value(json!({
            "intentId":"intent","goal":"review","confirmationState":"confirmed",
            "assignments":[{"userId":7,"brief":"review"}]
        }))
        .unwrap()
    }

    #[test]
    fn member_dispatch_never_selects_private_roles_or_a_manager_by_capability() {
        let mut input = request();
        assert!(
            serde_json::to_value(&input)
                .unwrap()
                .get("recipientType")
                .is_none()
        );
        input.recipient_type = Some("user".into());
        let (manager, ids, private) = recipients(&input, 8, false).unwrap();
        assert_eq!(manager, 8);
        assert_eq!(ids, HashSet::from([7, 8]));
        assert!(private.is_none());
        input.assignments[0].roster_entry_id = Some("private".into());
        assert!(recipients(&input, 8, true).is_err());
        assert!(recipients(&input, 7, true).is_err());
        input.recipient_type = None;
        assert!(recipients(&input, 8, true).is_err());
        assert_eq!(recipients(&input, 7, false).unwrap().2, Some("private"));
    }

    #[test]
    fn legacy_receipt_preserves_issue_identity_without_private_routing() {
        let result = dispatch_from_metadata(
            "dispatch",
            "intent",
            json!({
                "creator_user_id":8, "root_issue_id":"ISSUE-1","manager_user_id":7,
                "children":[{"issueId":"ISSUE-2","userId":7,"rosterEntryId":"private","status":"waiting_device"}]
            }),
            true,
        );
        assert_eq!(
            serde_json::to_value(result).unwrap()["children"],
            json!([{"issueId":"ISSUE-2","userId":7,"status":"pending"}])
        );
    }
}
