// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Local board Issue creation and its initial assignment journal.
//! Source: app/api/endpoints/deliveries.py and app/services/loop_items/service.py.

pub(crate) mod automation;
pub(crate) mod batch;
pub(crate) mod delivery;
mod external;
mod feedback;
use crate::background_jobs::project::AutomationGateway;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::user_reader::UserByIdReader;
use brz_redis::RedisService;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
mod submission;
pub(crate) use feedback::handoff_feedback;
#[cfg(test)]
pub(crate) use feedback::triage;
pub(crate) use submission::bundle_limit;
mod input;
pub(crate) use input::parse_issue_datetime;
#[cfg(test)]
mod mysql_tests;
mod planning;
mod repository;
pub(super) use repository::first_assignment_rows;
pub(crate) mod workflow;

use std::sync::Arc;

use brz_http_server::{Response, StatusCode};
use brz_mysql::{MysqlRow, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::{
    auth::UserRow,
    flexible_auth::{DeferredFlexibleUser, DeferredUserError, deferred_user_in_transaction},
};
use wegent_project_coordination::{
    LoopItemReads,
    cloud_projects::{
        cloud_project_not_found, members, metadata_board_statuses, parse_project_id,
        role_for_priority,
    },
    feedback_handoff::bound_workflow,
    loop_tasks::{
        http_error::HttpError,
        item_response::{
            LoopItemResponse, ProjectFacts, isoformat, response_values_many_with_role,
        },
        loop_repository::{CommentRow, TaskItemFullRow, assignment_comments_query},
    },
    project_issues::{
        ISSUE_NUMBER_LIMIT, issue_status_event, reserve_issue_numbers, update_change_request_source,
    },
};

use self::input::Input;
use self::repository::{NewIssue, is_deleted, project_priority_on};
use crate::{http_compat::FastApiError, issue_write_schema::LoopNodeSchema};

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items")]
async fn create(
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(issue_notices)] issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    #[auth] principal: DeferredFlexibleUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let project_id = parse_project_id(project_id)?;
    create_board(
        automation,
        user_reader,
        issue_notices,
        &http,
        project_id,
        Creator::Deferred(principal),
        body,
    )
    .await
}

#[derive(Clone)]
pub(crate) enum Creator {
    User(Arc<UserRow>),
    Deferred(DeferredFlexibleUser),
}

enum Created {
    Local(Saved),
    External(Value, external::Notices, Arc<UserRow>),
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn create_once(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    issue_page_cache: &IssuePageCache,
    http: &brz_http::RequestHttp<'_>,
    project_id: i64,
    principal: Creator,
    input: &Input,
) -> Result<brz_mysql::MysqlResult<(Created, Option<String>)>, FastApiError> {
    transaction_outcome::run(
        lookup.mysql,
        async |tx| {
            let scoped = matches!(
                principal,
                Creator::Deferred(
                    DeferredFlexibleUser::Task(_) | DeferredFlexibleUser::ApiKey { .. }
                )
            );
            let user = match principal {
                Creator::User(user) => user,
                Creator::Deferred(principal) => {
                    match deferred_user_in_transaction(&mut *tx, principal).await {
                        Ok(user) => Arc::new(user),
                        Err(DeferredUserError::Unauthorized) => {
                            return Err(FastApiError::unauthorized(
                                "Could not validate credentials",
                            ));
                        }
                        Err(DeferredUserError::Mysql(error)) => {
                            return Err(HttpError::internal(error).into());
                        }
                    }
                }
            };
            let actor = user.id;
            let priority = project_priority_on(&mut &mut *tx, project_id, actor)
                .await
                .map_err(HttpError::internal)?
                .ok_or_else(cloud_project_not_found)?;
            let context = members::project_entity_on(&mut &mut *tx, project_id)
                .await
                .map_err(HttpError::internal)?
                .ok_or_else(cloud_project_not_found)?;
            if !role_at_least(priority, "Viewer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            let metadata = context.metadata.as_ref().and_then(|v| v.0.value.as_ref());
            let configured = metadata.and_then(|v| v.task_provider.as_deref());
            input.check_provider(configured)?;
            let provider = configured
                .filter(|v| matches!(*v, "github" | "gitlab" | "dingtalk_aitable"))
                .unwrap_or("local");
            if input.workbench_link.is_some() && provider != "local" {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Atomic links require a native Issue",
                ));
            }
            if !role_at_least(priority, "Developer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            let (created, selected) = if matches!(provider, "github" | "gitlab") {
                Box::pin(external::create(
                    lookup,
                    auth_config,
                    erp,
                    issue_page_cache,
                    http,
                    tx,
                    project_id,
                    user,
                    input,
                ))
                .await?
            } else {
                if provider != "local" {
                    return Err(FastApiError::detail(
                        StatusCode::CONFLICT,
                        format!(
                            "Project tasks are provided by {provider}; use the local Issue provider"
                        ),
                    ));
                }
                let security = if metadata.and_then(|v| v.default_issue_security.as_deref())
                    == Some("related")
                {
                    "related"
                } else {
                    "open"
                };
                if scoped {
                    crate::issue_assignment::hierarchy::require_scope(
                        &mut &mut *tx,
                        &project_id.to_string(),
                        input.parent_id.as_deref(),
                    )
                    .await?;
                }
                let result = Box::pin(write_issue(
                    lookup, erp, tx, project_id, user, input, security, None,
                ))
                .await;
                // Only local writes are safe to replay. External creates stay outside this path.
                let (saved, selected) = match result {
                    Ok(saved) => saved?,
                    Err(error) => return Ok(Completion::Rollback(Err(error))),
                };
                if let Some(request) = &input.workbench_link {
                    wegent_project_coordination::cloud_projects::link_created_issue(
                        tx,
                        actor,
                        project_id,
                        &saved.item.id,
                        saved.creation == Creation::Inserted,
                        request,
                    )
                    .await?;
                }
                (Created::Local(saved), selected)
            };
            // Commit the selected rule and its immutable inputs with the Issue.
            // The pending-event worker can recover even if we never build the response.
            let event = if let Some(rule) = selected {
                automation::enqueue(
                    tx,
                    &project_id.to_string(),
                    actor,
                    created.id()?,
                    created.event_payload(),
                    &rule,
                )
                .await
                .map_err(HttpError::internal)?
            } else {
                None
            };
            Ok(Completion::Commit(Ok((created, event))))
        },
        FastApiError::internal,
    )
    .await
}

mod board;
pub(crate) use board::{create_board, create_board_item};

pub(crate) fn issue_number_conflict(error: &brz_mysql::MysqlError) -> Option<FastApiError> {
    matches!(error, brz_mysql::MysqlError::InvalidQuery { reason } if reason == ISSUE_NUMBER_LIMIT)
        .then(|| FastApiError::detail(StatusCode::CONFLICT, ISSUE_NUMBER_LIMIT))
}

#[derive(PartialEq)]
enum Creation {
    Inserted,
    Existing,
}

struct Saved {
    creation: Creation,
    effects: Option<crate::issue_assignment::InitialEffects>,
    item: Box<TaskItemFullRow>,
    user: Arc<UserRow>,
    issued: Option<Issued>,
    assignment_notice: Option<crate::issue_notification::Notification>,
}

struct Issued {
    project_name: String,
    assignee_name: String,
    bucket_name: String,
    priority: String,
    pending: bool,
}

#[allow(clippy::too_many_arguments)]
async fn write_issue(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    tx: &mut brz_mysql::MysqlTransactionService,
    project_id: i64,
    user: Arc<UserRow>,
    input: &Input,
    default_security: &str,
    batch_schema: Option<&LoopNodeSchema>,
) -> brz_mysql::MysqlResult<Result<(Saved, Option<automation::Selection>), FastApiError>> {
    // Serialize writers before locking any parent. A request-id lookup uses a
    // current read and can lock that same task while scanning the project's Issues.
    let mut project = repository::lock_project(tx, project_id).await?;
    // The locked row may be newer than the transaction's initial read.
    if input.require_native_project
        && let Err(error) = input.check_provider(
            project
                .metadata
                .as_ref()
                .and_then(|m| m.0["task_provider"].as_str()),
        )
    {
        return Ok(Err(error));
    }
    let parent_security = if let Some(parent_id) = input.parent_id.as_deref() {
        let security =
            match crate::issue_assignment::hierarchy::creation_parent(tx, user.id, parent_id)
                .await?
            {
                Ok(security) => security,
                Err(error) => return Ok(Err(error)),
            };
        if security == "related" {
            "related"
        } else {
            default_security
        }
    } else {
        default_security
    };

    if let Some(request_id) = input.request_id.as_deref()
        && let Some((item, deleted)) =
            repository::existing_issue(tx, project_id, user.id, request_id).await?
    {
        if is_deleted(deleted) {
            return Ok(Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Created TODO has been archived",
            )));
        }
        return Ok(Ok((
            Saved {
                creation: Creation::Existing,
                effects: None,
                item: Box::new(item),
                user,
                issued: None,
                assignment_notice: None,
            },
            None,
        )));
    }

    // Replays never select a new rule. Use the same locked definition that
    // will seed the new Issue, even when the project's workflow just changed.
    let definition = project
        .metadata
        .as_ref()
        .and_then(|m| m.0.get("workflow_definition"));
    let selected = if input.report_only {
        None
    } else {
        match automation::select(tx, project_id, "local", input, definition).await? {
            Ok(selected) => selected,
            Err(error) => return Ok(Err(error)),
        }
    };
    if let Some(milestone) = &input.milestone_id {
        let row: Option<MysqlRow> = tx.fetch_optional(
            "SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='milestone' \
             AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
            (milestone.as_str(), project.id.as_str())
        ).await?;
        if row.is_none() {
            return Ok(Err(invalid("Milestone is not in this project")));
        }
    }
    let statuses = issue_statuses(&project);
    let (status, bucket_name) = match creation_status(
        &statuses,
        input.status.as_deref(),
        !input.is_local_human_assignment(),
    ) {
        Ok(v) => v,
        Err(error) => return Ok(Err(error)),
    };
    let assignee = input.assignee_user_id.unwrap_or(user.id);
    if input.personal_task && (assignee != user.id || !input.is_local_human_assignment()) {
        return Ok(Err(invalid("Personal work must belong to its creator")));
    }
    let (mut assignee_name, mut preferences) = if batch_schema.is_some() || assignee == user.id {
        (user.user_name.clone(), user.preferences.clone())
    } else {
        let Some(recipient) = crate::issue_assignment::active_assignee(tx, assignee).await? else {
            return Ok(Err(crate::issue_assignment::inactive_recipient()));
        };
        (
            recipient.user_name,
            recipient.preferences.unwrap_or_default(),
        )
    };

    let draft = NativeIssue {
        project: &mut project,
        input,
        actor: user.id,
        security: parent_security,
    };
    let (issue, schema, implicit_robot) =
        match draft.insert(lookup, erp, tx, status, bucket_name).await? {
            Ok(value) => value,
            Err(error) => return Ok(Err(error)),
        };
    if input.report_only {
        return Ok(Ok((
            Saved {
                creation: Creation::Inserted,
                effects: None,
                item: Box::new(
                    crate::issue_assignment::refresh_on(&mut &mut *tx, &issue.id).await?,
                ),
                user,
                issued: None,
                assignment_notice: None,
            },
            None,
        )));
    }
    if !input.is_local_human_assignment() {
        let assignment = crate::issue_assignment::InitialAssignment {
            implicit_robot,
            assignee_agent_id: input.assignee_agent_id.clone(),
            assignee_group_id: input.assignee_group_id.clone(),
            assignee_team_id: input.assignee_team_id,
            runner_selection: input.runner_selection.clone(),
            notify_assignee: input.notify_assignee,
        };
        let effects = match crate::issue_assignment::initial_assignment(
            tx,
            lookup,
            erp,
            &project.id,
            &issue.id,
            user.id,
            assignment,
        )
        .await?
        {
            Ok(effects) => effects,
            Err(error) => return Ok(Err(error)),
        };
        return Ok(Ok((
            Saved {
                creation: Creation::Inserted,
                item: Box::new(
                    crate::issue_assignment::refresh_on(&mut &mut *tx, &issue.id).await?,
                ),
                user,
                issued: None,
                assignment_notice: None,
                effects: Some(effects),
            },
            selected,
        )));
    }
    let explicit = input.assignee_user_id.is_some();
    let (assignment, mut item) = if batch_schema.is_some() {
        batch::lock_assignment(tx, &issue.id).await?;
        let Some(recipient) = crate::issue_assignment::active_assignee(tx, assignee).await? else {
            return Ok(Err(crate::issue_assignment::inactive_recipient()));
        };
        assignee_name = recipient.user_name;
        preferences = recipient.preferences.unwrap_or_default();
        let assignment = repository::insert_assignment(
            tx,
            &schema,
            &project.id,
            &issue,
            &assignee_name,
            input.notify_assignee,
            if explicit { "manual" } else { "default" },
        )
        .await?;
        (assignment, None)
    } else {
        let (id, item) = repository::record_assignment(
            tx,
            &schema,
            &project.id,
            &issue,
            &assignee_name,
            input.notify_assignee,
            if explicit { "manual" } else { "default" },
        )
        .await?;
        (id, Some(item))
    };
    let _: Vec<CommentRow> = tx
        .fetch_all(
            assignment_comments_query(std::slice::from_ref(&issue.id)),
            (),
        )
        .await?;
    let assignment_notice = if explicit && input.notify_assignee {
        use crate::issue_assignment::{
            inbox,
            notification::{HumanAssignment, stage_human},
        };
        let (advance, stored) = inbox::stage_with_issue(
            tx,
            &issue.id,
            assignee,
            json!({
                "assignmentId": assignment, "itemId": issue.id, "projectId": project.id
            }),
        )
        .await?;
        let notice = stage_human(
            tx,
            HumanAssignment {
                project_id: &project.id,
                project_name: &project.name,
                item_id: &issue.id,
                name: None,
                status: if bucket_name.is_empty() {
                    status
                } else {
                    bucket_name
                },
                title: &input.title,
                description: &input.description,
                priority: Some(input.priority.as_str()),
                due_at: stored.get("loop_items_due_at")?,
                actor: &user,
                recipient_id: assignee,
                recipient_name: &assignee_name,
                preferences: Some(&preferences),
                assignment: &assignment,
            },
        )
        .await?;
        if item.is_none() {
            use brz_mysql::FromMysqlRow;
            item = Some(TaskItemFullRow::from_mysql_row(stored)?);
        }
        advance.flush(tx).await?;
        if let Some(notice) = &notice {
            notice.flush(tx).await?;
        }
        notice
    } else {
        None
    };
    let item = match item {
        Some(item) => item,
        None => crate::issue_assignment::refresh_on(&mut &mut *tx, &issue.id).await?,
    };
    Ok(Ok((
        Saved {
            creation: Creation::Inserted,
            effects: None,
            item: Box::new(item),
            user,
            assignment_notice,
            issued: Some(Issued {
                project_name: project.name,
                assignee_name,
                bucket_name: bucket_name.to_owned(),
                priority: input.priority.as_str().to_owned(),
                pending: !explicit || assignee != issue.actor || !input.notify_assignee,
            }),
        },
        selected,
    )))
}

fn issue_statuses(project: &repository::LockedProject) -> Vec<(String, String)> {
    let empty = serde_json::Map::new();
    let board = project
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.0.as_object())
        .unwrap_or(&empty);
    metadata_board_statuses(board)
}

struct NativeIssue<'a> {
    project: &'a mut repository::LockedProject,
    input: &'a Input,
    actor: i32,
    security: &'a str,
}

impl NativeIssue<'_> {
    async fn insert<'a>(
        self,
        lookup: ResourceLookup<'_>,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
        tx: &mut brz_mysql::MysqlTransactionService,
        status: &'a str,
        bucket_name: &str,
    ) -> brz_mysql::MysqlResult<Result<(NewIssue<'a>, LoopNodeSchema, bool), FastApiError>> {
        let Self {
            project,
            input,
            actor,
            security,
        } = self;
        let definition = project
            .metadata
            .as_ref()
            .and_then(|m| m.0.get("workflow_definition"));
        let assignee = input.assignee_user_id.unwrap_or(actor);
        let mut metadata = initial_metadata(input, actor, assignee, status, bucket_name, security);
        if let Some(report) = &input.feedback_report_id {
            metadata["feedback_report_id"] = json!(report);
        }
        if !input.report_only {
            match workflow::resolve(tx, input, definition, actor).await? {
                Ok(Some(value)) => metadata["workflow"] = value,
                Ok(None) => {
                    metadata.as_object_mut().unwrap().remove("workflow");
                }
                Err(error) => return Ok(Err(error)),
            }
        }
        let implicit_robot = input.assignee_agent_id.is_some() && input.execution_config.is_none();
        if let Some(id) = input
            .assignee_agent_id
            .as_deref()
            .filter(|_| implicit_robot)
        {
            match workflow::robot_config(tx, lookup, erp, &project.id, id, actor).await? {
                Ok(config) => metadata["execution_config"] = config,
                Err(error) => return Ok(Err(error)),
            }
        }
        match reserve_issue_numbers(
            tx,
            &project.id,
            &project.name,
            &mut project.key,
            project.next_item_number,
            1,
        )
        .await
        {
            Err(error) if error.database_code() == Some(1062) => {
                return Ok(Err(FastApiError::detail(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Could not generate project key",
                )));
            }
            result => result?,
        };
        let issue = NewIssue {
            id: format!("{}-{}", project.key, project.next_item_number),
            actor,
            assignee,
            status,
            metadata,
        };
        let schema = LoopNodeSchema::load(tx).await?;
        repository::insert_issue(tx, &schema, project, &issue, input).await?;
        Ok(Ok((issue, schema, implicit_robot)))
    }
}

fn creation_status<'a>(
    statuses: &'a [(String, String)],
    requested: Option<&str>,
    automatic: bool,
) -> Result<(&'a str, &'a str), FastApiError> {
    let by_id = |id: &str| statuses.iter().find(|(key, _)| key == id);
    let selected = match requested {
        Some(id) => Some(by_id(id).ok_or_else(|| invalid("Unknown board status"))?),
        None => match statuses.first() {
            Some(first) if automatic && first.0 != "completed" => {
                by_id("in_progress").or(Some(first))
            }
            first => first,
        },
    };
    Ok(selected.map_or(("", ""), |(key, name)| (key.as_str(), name.as_str())))
}

fn role_at_least(priority: i64, required: &str) -> bool {
    role_for_priority(priority).is_some_and(|role| members::has_permission(role, required))
}

fn invalid(detail: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, detail)
}

fn initial_metadata(
    input: &Input,
    actor: i32,
    assignee: i32,
    status: &str,
    name: &str,
    security: &str,
) -> Value {
    let mut metadata = json!({});
    if let Some(request_id) = &input.request_id {
        metadata["creation_request_id"] = json!(request_id);
    }
    if let Some(milestone) = &input.milestone_id {
        metadata["milestone_id"] = json!(milestone);
    }
    metadata["security_level"] = json!(security);
    if let Some(workflow) = &input.workflow {
        metadata["workflow"] = workflow.clone();
    }
    if let Some(config) = &input.execution_config {
        metadata["execution_config"] = config.clone();
    }
    let at = isoformat(Some(Utc::now().naive_utc()));
    if !input.report_only && input.is_local_human_assignment() {
        metadata["assignment_history"] = json!([{
            "by_user_id": actor,
            "to_type": "user",
            "to_id": assignee.to_string(),
            "to_name": null,
            "action": "assign",
            "at": at,
        }]);
    }
    if input.personal_task {
        metadata["personal_task_assignment_at"] = json!(at);
    }
    if !status.is_empty() {
        let at = wegent_python_compat::py_json::utc_isoformat(Utc::now());
        metadata["status_history"] = json!([issue_status_event(
            ("", ""),
            (status, name),
            "create",
            i64::from(actor),
            &at,
        )]);
    }
    update_change_request_source(
        &mut metadata,
        "issue",
        &format!("{}\n{}", input.title, input.description),
    );
    metadata["content_revision"] = json!(1);
    metadata["read_revisions"] = json!({actor.to_string(): 1});
    if !input.tags.is_empty() {
        metadata["tags"] = json!(input.tags);
    }
    metadata
}

fn created_notices(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
    issue_notices: &delivery::Queue,
    saved: &mut Saved,
) {
    if let Some(notice) = saved.assignment_notice.take() {
        crate::issue_notification::deliver(mysql, redis, socketio_redis, vec![notice]);
    }
    let item = saved.item.as_ref();
    if let Some(Issued {
        project_name,
        assignee_name,
        bucket_name,
        priority,
        pending: true,
    }) = saved.issued.take()
    {
        submit_participation_notice(
            issue_notices,
            &saved.user,
            item,
            project_name,
            assignee_name,
            bucket_name,
            priority,
        );
    }
}

async fn response_body(
    mysql: &brz_mysql::MysqlService,
    redis: Option<&RedisService>,
    user_reader: &Arc<dyn UserByIdReader>,
    socketio_redis: Option<&RedisService>,
    issue_notices: &delivery::Queue,
    project_id: i64,
    saved: &mut Saved,
) -> Result<LoopItemResponse, FastApiError> {
    created_notices(mysql, redis, socketio_redis, issue_notices, saved);
    let item = saved.item.as_ref();
    let user = &saved.user;
    let access =
        wegent_project_coordination::board_snapshot::repository::BoardSnapshotRepository::new(
            mysql,
        )
        .require_cloud_project_role(project_id, user.id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(cloud_project_not_found)?;
    let project = ProjectFacts {
        number: project_id,
        visibility: &access.project.visibility(),
        provider_is_local: true,
        default_issue_security: access.project.default_issue_security(),
    };
    let reads = LoopItemReads {
        mysql,
        user_reader: user_reader.as_ref(),
    };
    let response = response_values_many_with_role(
        &reads,
        std::slice::from_ref(item),
        user,
        &project,
        &access.role,
    )
    .await?
    .pop()
    .ok_or_else(FastApiError::internal)?;
    Ok(response)
}

fn submit_participation_notice(
    issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    user: &UserRow,
    item: &wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow,
    project_name: String,
    assignee_name: String,
    bucket_name: String,
    priority: String,
) {
    let payload = participation_payload(item, project_name, assignee_name, bucket_name, priority);
    let notice =
        wegent_project_notifications::issue_created(i64::from(user.id), &user.preferences, payload);
    if let Some(notice) = notice {
        delivery::submit(issue_notices, notice);
    }
}

fn participation_payload(
    item: &TaskItemFullRow,
    project_name: String,
    assignee_name: String,
    bucket_name: String,
    priority: String,
) -> Value {
    json!({
        "projectId": item.cloud_project_id,
        "projectName": project_name,
        "itemId": item.id,
        "itemKey": item.id,
        "itemTitle": item.title,
        "itemStatus": bucket_name,
        "itemPriority": priority,
        "itemDueAt": item.due_at.map(|value| value.format("%Y-%m-%dT%H:%M:%S%.f").to_string()),
        "assigneeName": assignee_name,
    })
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) async fn verify_legacy_project_creation(
        mysql: &brz_mysql::MysqlService,
    ) -> anyhow::Result<()> {
        mysql.execute(
            "INSERT INTO loop_items (id, resource_type, cloud_project_id, sequence_number,
                description, status, metadata, created_at, updated_at, deleted_at)
             VALUES ('previous-item','task','1001',12,'','completed',JSON_OBJECT(),NOW(),NOW(),NOW()),
                    ('LEGACY-14','task','1001',NULL,'','completed',JSON_OBJECT(),NOW(),NOW(),NOW()),
                    ('OLD-3000000000','task','1001',NULL,'','completed',JSON_OBJECT(),NOW(),NOW(),NOW())",
            (),
        ).await?;
        mysql.execute(
            "UPDATE users SET git_info=JSON_OBJECT(),created_at=NOW(),updated_at=NOW() WHERE id=7",
            (),
        ).await?;
        let owner = mysql
            .fetch_one(crate::auth::USER_BY_NAME_QUERY, ("qa-owner",))
            .await?;
        let creator = Creator::User(Arc::new(owner));
        let app = crate::app_test_support::app(mysql.clone());
        let context = brz_http_server::Context::default();
        let http = app.attachment_http.with_context(&context);
        let rejected = Box::pin(create_board(
            app.automation(),
            &app.user_reader,
            &app.issue_creation_notices,
            &http,
            1001,
            creator.clone(),
            json!({"title":"Rejected link", "assignee_user_id":7,"workbench_link":{}}),
        ))
        .await
        .expect_err("reject malformed link");
        assert!(rejected.status().is_client_error());
        let unchanged: i64 = mysql
            .fetch_one(
                "SELECT COUNT(*) FROM loop_items WHERE id='1001'
               AND project_key IS NULL AND next_item_number IS NULL
               AND created_by_user_id IS NULL AND name IS NULL",
                (),
            )
            .await?;
        assert_eq!(unchanged, 1);
        let create = |title: &str| {
            Box::pin(create_board(
                app.automation(),
                &app.user_reader,
                &app.issue_creation_notices,
                &http,
                1001,
                creator.clone(),
                json!({"title":title, "description":"", "assignee_user_id":7}),
            ))
        };
        let (first, second) = tokio::join!(create("Concurrent first"), create("Concurrent second"));
        assert_eq!(first.unwrap().status().as_u16(), 201);
        assert_eq!(second.unwrap().status().as_u16(), 201);
        let (key, next): (String, i64) = mysql
            .fetch_one(
                "SELECT project_key, next_item_number FROM loop_items WHERE id='1001'",
                (),
            )
            .await?;
        let ids: Vec<String> = mysql
            .fetch_all(
                "SELECT id FROM loop_items WHERE cloud_project_id='1001' AND resource_type='task'
               AND title LIKE 'Concurrent %' ORDER BY sequence_number",
                (),
            )
            .await?;
        assert!(key.starts_with("PRJ") && key.len() == 9);
        assert_eq!(next, 17);
        assert_eq!(ids, [format!("{key}-15"), format!("{key}-16")]);
        let projects =
            wegent_project_coordination::cloud_projects::collaboration_access::authorized_projects(
                mysql,
                7,
                Some(1001),
                None,
            )
            .await?;
        assert_eq!(projects.len(), 1);
        verify_scheduled_issue_number(mysql, &key).await?;
        mysql
            .execute(
                "UPDATE loop_items SET next_item_number=2147483647 WHERE id='1001'",
                (),
            )
            .await?;
        let exhausted = create("Exhausted").await.expect_err("exhausted counter");
        assert_eq!(exhausted.status(), StatusCode::CONFLICT);
        Ok(())
    }

    async fn verify_scheduled_issue_number(
        mysql: &brz_mysql::MysqlService,
        key: &str,
    ) -> anyhow::Result<()> {
        use wegent_project_coordination::{project_issues as issues, project_store};
        // A provider index can omit the sequence. Only this project's prefix counts.
        mysql
            .execute(
                "UPDATE loop_items SET next_item_number=1 WHERE id='1001'",
                (),
            )
            .await?;
        mysql
            .execute(
                "UPDATE loop_items SET sequence_number=NULL WHERE id=?",
                (format!("{key}-16"),),
            )
            .await?;
        mysql.execute(
            "INSERT INTO loop_items (id,resource_type,cloud_project_id,description,created_at,updated_at)
                VALUES ('OTHER-73','task','1001','',NOW(),NOW())", ()
        ).await?;
        let project = project_store::get(mysql, "project", "1001").await?.unwrap();
        let issue = issues::create(
            &issues::IssueStore {
                mysql,
                credential_key: "",
            },
            &project,
            7,
            "Scheduled",
            "",
            &[],
            &json!({}),
        )
        .await?;
        assert_eq!(issue.id, format!("{key}-17"));
        let next: i64 = mysql
            .fetch_one(
                "SELECT next_item_number FROM loop_items WHERE id='1001'",
                (),
            )
            .await?;
        assert_eq!(next, 18);
        Ok(())
    }

    #[test]
    fn runner_creation_preserves_explicit_and_terminal_status() {
        let mut statuses = vec![
            ("inbox".to_string(), "Inbox".to_string()),
            ("in_progress".to_string(), "Active".to_string()),
        ];
        assert_eq!(
            creation_status(&statuses, None, true).unwrap().0,
            "in_progress"
        );
        assert_eq!(creation_status(&statuses, None, false).unwrap().0, "inbox");
        assert_eq!(
            creation_status(&statuses, Some("inbox"), true).unwrap().0,
            "inbox"
        );
        assert!(creation_status(&statuses, Some("missing"), true).is_err());
        statuses[0].0 = "completed".into();
        assert_eq!(
            creation_status(&statuses, None, true).unwrap().0,
            "completed"
        );
    }

    #[test]
    fn local_issue_creation_post_is_registered() {
        const PATH: &str = "/api/v1/cloud-projects/:project_id/loop-items";
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| route.path == PATH && route.methods & (1 << 5) != 0);
        assert!(registered);
    }

    #[test]
    fn child_metadata_tracks_implicit_assignee_and_initial_content_revision() {
        let input =
            Input::decode(json!({"title": "Child issue", "parent_id": "EXAMPLE-1"})).unwrap();
        let metadata = initial_metadata(&input, 7, 7, "pending", "Pending", "related");
        assert_eq!(metadata["security_level"], "related");
        assert_eq!(metadata["assignment_history"][0]["to_type"], "user");
        assert_eq!(metadata["assignment_history"][0]["to_id"], "7");
        let assigned_at = metadata["assignment_history"][0]["at"].as_str().unwrap();
        assert!(assigned_at.parse::<chrono::NaiveDateTime>().is_ok());
        assert_eq!(metadata["status_history"][0]["trigger"], "create");
        assert_eq!(metadata["status_history"][0]["to_status"], "pending");
        assert_eq!(metadata["content_revision"], 1);
        assert_eq!(metadata["read_revisions"]["7"], 1);
    }
}
