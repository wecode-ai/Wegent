// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Write the Issue assignment event, current assignee and durable notification
//! in the transaction that owns the Issue.

mod approval;
mod archive;
mod cleanup;
mod comments;
mod completion;
mod events;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
pub(crate) use completion::board;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
mod content;
mod external;
pub(crate) mod hierarchy;
pub(crate) mod inbox;
mod initial;
mod journal;
pub(crate) use journal::record_round_owner;
mod manager;
pub(crate) use manager::{
    Manager, complete_manager_dispatch, current_comment_wait, require_dispatch_devices,
    require_review_followup,
};
pub(crate) mod notification;
mod patch;
mod position;
pub(crate) use position::persist_board_order;
mod push;
mod read;
pub(crate) mod repository;
pub(crate) use repository::{active_assignee, refresh_on};
mod request;
mod runner;
pub(crate) use initial::{InitialAssignment, InitialEffects, initial_assignment};
pub(crate) use runner::routing_error;

use std::sync::Arc;

use brz_http_server::StatusCode;
use brz_mysql::{MysqlError, MysqlResult};
use serde_json::Value;
use wegent_identity::auth::{
    TransactionSessionUser, UserRow, session_auth_error, session_user_in_transaction,
};
use wegent_identity::flexible_auth::{TransactionFlexibleUser, flexible_user_in_transaction};
use wegent_project_coordination::{
    LoopItemReads,
    cloud_projects::{members, parse_project_id},
    loop_tasks::{
        http_error::HttpError,
        item_access::{ItemReadAccess, project_visibility},
        item_response::{
            LoopItemResponse, response_values_for_invited_item, response_values_many_with_role,
        },
        loop_repository::find_external_project_on,
    },
};

use self::{
    journal::{NewAssignment, Scope},
    repository::{AssignmentProjection, Item},
    request::{AssigneeType, AssignmentInput},
};
use crate::{
    background_jobs::project::{groups, notifications, store},
    background_jobs::{project::AutomationGateway, robot::QueueScan},
    http_compat::FastApiError,
    issue_write_schema::LoopNodeSchema,
    project_activity_comments::{change_recipients_for_item_on, queue_item_changes},
};

const VERSION_CONFLICT: &str = "Issue assignment version changed";

enum Outcome {
    Native(Box<SavedAssignment>),
    External(Box<external::Saved>),
}

struct SavedAssignment {
    actor: UserRow,
    access: ItemReadAccess,
    effects: Effects,
}

#[derive(Default)]
struct Effects {
    notification: Option<notifications::Pending>,
    human_notice: Option<crate::issue_notification::Notification>,
    previous_user: Option<i32>,
    inbox_recipient: Option<i32>,
    stopping: Vec<wegent_project_coordination::project_execution::Execution>,
    queued: Option<i64>,
    enqueued: bool,
    robot_creator: Option<(i64, String)>,
}

impl Effects {
    fn track_execution(&mut self, execution: &crate::background_jobs::project::queue::Execution) {
        self.enqueued = true;
        self.queued = (execution.status == "queued").then_some(execution.id);
    }
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/loop-items/:item_id/assign")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn assign_loop_item(
    #[inject(queue_scan)] scan: &Arc<QueueScan>,
    #[inject(issue_page_cache)] issue_page_cache: &IssuePageCache,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    #[auth] principal: TransactionFlexibleUser,
    body: Value,
) -> Result<LoopItemResponse, FastApiError> {
    assign(
        scan,
        issue_page_cache,
        user_reader,
        http,
        Some(parse_project_id(project_id)?),
        item_id,
        Actor::Session(principal),
        AssignmentInput::parse(body)?,
    )
    .await
}

#[brz_http_server::post("/api/v1/projects/:project_id/loop-items/:item_id/assign")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn assign_loop_item_alias(
    #[inject(queue_scan)] scan: &Arc<QueueScan>,
    #[inject(issue_page_cache)] issue_page_cache: &IssuePageCache,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    project_id: &str,
    item_id: &str,
    #[auth] principal: TransactionFlexibleUser,
    body: Value,
) -> Result<LoopItemResponse, FastApiError> {
    assign_loop_item(
        scan,
        issue_page_cache,
        user_reader,
        http,
        project_id,
        item_id,
        principal,
        body,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn write_board_item(
    scan: &Arc<QueueScan>,
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    user: UserRow,
    project: i64,
    item_id: &str,
    assignment: bool,
    manager: Option<Manager>,
    body: Value,
) -> Result<Value, FastApiError> {
    let ctx = brz_http_server::Context::current();
    let http = scan.attachment_http.with_context(&ctx);
    if assignment {
        let item = assign(
            scan,
            &automation.issue_page_cache,
            user_reader,
            http,
            Some(project),
            item_id,
            Actor::Board(Box::new(user), manager),
            AssignmentInput::parse(body)?,
        )
        .await?;
        serde_json::to_value(item).map_err(|_| FastApiError::internal())
    } else {
        patch::patch_body(
            scan,
            automation,
            user_reader,
            http,
            item_id,
            wegent_identity::flexible_auth::FlexibleUser(user),
            patch::Caller::Board,
            body,
        )
        .await
    }
}

enum Actor {
    Board(Box<UserRow>, Option<Manager>),
    Session(TransactionFlexibleUser),
    Verified(Box<UserRow>, Option<Box<Item>>, Option<Value>),
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn assign(
    scan: &Arc<QueueScan>,
    issue_page_cache: &IssuePageCache,
    user_reader: &Arc<dyn UserByIdReader>,
    http: brz_http::RequestHttp<'_>,
    expected_project: Option<i64>,
    item_id: &str,
    principal: Actor,
    input: AssignmentInput,
) -> Result<LoopItemResponse, FastApiError> {
    let mut input = input;
    let mut actor = principal;
    let mut waited = false;
    loop {
        let saved = Box::pin(save_assignment(
            scan,
            issue_page_cache,
            &http,
            expected_project,
            item_id,
            actor,
            &mut input,
        ))
        .await?;
        let previous = match saved {
            Outcome::Native(previous) if !previous.effects.stopping.is_empty() => previous,
            other => {
                return respond(
                    scan,
                    user_reader,
                    item_id,
                    other,
                    expected_project.is_none(),
                )
                .await;
            }
        };
        use wegent_project_coordination::loop_item_executions::ExecutionCancellations;
        let rows = &previous.effects.stopping;
        // Wait outside the transaction. A transport acknowledgement alone
        // does not prove the old manager has stopped. Bound both operations
        // together even if an offline device never acknowledges the request.
        let confirmed = async {
            let observations = groups::stopped(&scan.queue.mysql, rows);
            tokio::pin!(observations);
            tokio::select! {
                result = &mut observations => result,
                () = scan.publish_runtime(rows) => observations.await,
            }
        };
        if waited || !confirmed.await.map_err(assignment_write_error)? {
            return Err(FastApiError::detail(
                StatusCode::LOCKED,
                "Waiting for the previous manager to stop",
            ));
        }
        // Repeat authorization, version, dispatch, checkpoint and runtime
        // checks once under the Issue lock before writing the replacement.
        actor = Actor::Verified(Box::new(previous.actor), None, None);
        waited = true;
    }
}

async fn save_assignment(
    scan: &Arc<QueueScan>,
    issue_page_cache: &IssuePageCache,
    http: &brz_http::RequestHttp<'_>,
    expected_project: Option<i64>,
    item_id: &str,
    principal: Actor,
    input: &mut AssignmentInput,
) -> Result<Outcome, FastApiError> {
    // The Issue lock and version guard serialize an assignment. As with
    // automated dispatch, do not gap-lock adjacent projects' queue entries.
    let options = store::automation_write_options();
    let (saved, publication) = wegent_backend_persistence::transaction_outcome::run_with_options(
        &scan.queue.mysql,
        options,
        async move |tx| {
            let mut handoff = None;
            if let Actor::Board(user, Some(manager)) = &principal
                && input.assignee_type == AssigneeType::Agent
            {
                handoff = Box::pin(manager.prepare(
                    tx,
                    scan.queue.resource_lookup(),
                    &scan.queue.erp,
                    user.id,
                    expected_project,
                    item_id,
                    input,
                ))
                .await?;
            }
            let saved = Box::pin(assign_on(
                tx,
                scan,
                issue_page_cache,
                http,
                expected_project,
                item_id,
                principal,
                input,
                handoff.as_ref().map(|handoff| handoff.dispatch_id()),
            ))
            .await
            .map_err(assignment_write_error)??;
            let enqueued = match &saved {
                Outcome::Native(saved) => saved.effects.enqueued,
                Outcome::External(saved) => saved.effects.enqueued,
            };
            let publication = if let Some(handoff) = handoff
                && enqueued
            {
                Box::pin(handoff.complete(tx, &scan.queue.mysql))
                    .await
                    .map_err(assignment_write_error)?
            } else {
                None
            };
            Ok(
                wegent_backend_persistence::transaction_outcome::Completion::Commit((
                    saved,
                    publication,
                )),
            )
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(effects) = publication
        && let Err(error) = crate::background_jobs::robot::projection::publish(
            &scan.queue.mysql,
            scan.queue.redis.as_ref(),
            scan.queue.recipient.as_deref(),
            effects,
        )
        .await
    {
        tracing::warn!(%error,"Manager handoff publication failed after commit");
    }

    Ok(saved)
}

async fn respond(
    scan: &Arc<QueueScan>,
    user_reader: &Arc<dyn UserByIdReader>,
    item_id: &str,
    saved: Outcome,
    refresh: bool,
) -> Result<LoopItemResponse, FastApiError> {
    let saved = match saved {
        Outcome::Native(saved) => *saved,
        Outcome::External(saved) => {
            let response = Box::pin(saved.response(scan)).await?;
            let scan = Arc::clone(scan);
            tokio::spawn(async move {
                if let Err(error) = Box::pin(
                    crate::background_jobs::robot::consume_queues_background(&scan),
                )
                .await
                {
                    tracing::warn!(%error,"failed to refresh robot queues after external assignment");
                }
            });
            return Ok(response);
        }
    };
    finish_assignment(scan, user_reader, item_id, saved, refresh).await
}

#[allow(clippy::too_many_arguments)]
async fn assign_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    scan: &QueueScan,
    issue_page_cache: &IssuePageCache,
    http: &brz_http::RequestHttp<'_>,
    expected_project: Option<i64>,
    item_id: &str,
    principal: Actor,
    assignment: &AssignmentInput,
    keep_dispatch: Option<i64>,
) -> MysqlResult<Result<Outcome, FastApiError>> {
    let mut initial = None;
    let mut external_edit = None;
    let actor = match principal {
        Actor::Board(user, _) => *user,
        Actor::Verified(actor, preloaded, edit) => {
            external_edit = edit;
            initial = preloaded;
            *actor
        }
        Actor::Session(principal) => match flexible_user_in_transaction(tx, principal).await {
            Ok(actor) => actor,
            Err(error) => return Ok(Err(session_auth_error(error))),
        },
    };
    if initial.is_none()
        && let Some(project) = find_external_project_on(&mut &mut *tx, item_id).await?
    {
        if expected_project.is_some_and(|n| project.id != n.to_string()) {
            return Ok(Err(HttpError::todo_not_found().into_fastapi()));
        }
        return Ok(Box::pin(external::assign(
            tx,
            scan,
            issue_page_cache,
            http,
            actor,
            project,
            item_id,
            assignment,
            expected_project.is_some(),
            external_edit.as_ref(),
        ))
        .await?
        .map(|saved| Outcome::External(Box::new(saved))));
    }
    // A provider change must not turn a combined upstream edit
    // into a local assignment that silently drops the content.
    if external_edit.is_some() {
        return Ok(Err(repository::conflict()));
    }
    let unlocked = if let Some(initial) = initial {
        *initial
    } else if let Some(item) = repository::item_on(&mut &mut *tx, item_id, false).await? {
        item
    } else {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    };
    let access = match repository::require_access(&mut &mut *tx, &unlocked, actor.id, None).await {
        Ok(access) => access,
        Err(error) => return Ok(Err(error.into_fastapi())),
    };
    if expected_project.is_none() {
        // PATCH first checks the local item, then enters assign_project_issue.
        if find_external_project_on(&mut &mut *tx, item_id)
            .await?
            .is_some()
        {
            return Ok(Err(repository::conflict()));
        }
    }
    let Some(item) = repository::item_on(&mut &mut *tx, item_id, true).await? else {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    };
    let locked_access =
        match repository::require_access(&mut &mut *tx, &item, actor.id, Some(&access)).await {
            Ok(access) => access,
            Err(error) => return Ok(Err(error.into_fastapi())),
        };
    let provider = locked_access.provider();
    if provider != "local" {
        return Ok(Err(FastApiError::detail(
            StatusCode::CONFLICT,
            format!("Project tasks are provided by {provider}; use the local Issue provider"),
        )));
    }
    if expected_project.is_some_and(|number| item.entity.cloud_project_id != number.to_string()) {
        return Ok(Err(HttpError::todo_not_found().into_fastapi()));
    }
    if !locked_access.can_assign()
        || (assignment.assignee_type != AssigneeType::User && !locked_access.can_execute())
    {
        return Ok(Err(HttpError::insufficient_permission().into_fastapi()));
    }
    if item.entity.version != assignment.version {
        return Ok(Err(repository::conflict()));
    }
    let scope = Scope {
        project: &item.entity.cloud_project_id,
        issue: item_id,
        actor: actor.id,
    };
    let order = if let Some(requested) = &assignment.position {
        match position::prepare(tx, &scope, &item, &locked_access, requested).await? {
            Ok(order) => Some(order),
            Err(error) => return Ok(Err(error)),
        }
    } else {
        None
    };
    let write = AssignmentWrite::Direct(order);
    let result = if assignment.assignee_type == AssigneeType::User {
        assign_human(
            tx,
            &scope,
            &item,
            &actor,
            &locked_access,
            assignment,
            write,
            keep_dispatch,
        )
        .await?
    } else {
        Box::pin(runner::assign(
            tx,
            scan.queue.resource_lookup(),
            &scan.queue.erp,
            &scope,
            &item,
            assignment,
            write,
            false,
            keep_dispatch,
        ))
        .await?
    };
    let effects = match result {
        Ok(result) => result,
        Err(error) => return Ok(Err(error)),
    };
    Ok(Ok(Outcome::Native(Box::new(SavedAssignment {
        actor,
        access,
        effects,
    }))))
}

async fn finish_assignment(
    scan: &Arc<QueueScan>,
    user_reader: &Arc<dyn UserByIdReader>,
    item_id: &str,
    saved: SavedAssignment,
    refresh_queues: bool,
) -> Result<LoopItemResponse, FastApiError> {
    if let Some(notice) = saved.effects.human_notice {
        crate::issue_notification::deliver(
            &scan.queue.mysql,
            scan.queue.redis.as_ref(),
            scan.queue.socketio_redis.as_ref(),
            vec![notice],
        );
    }
    if let Some(notification) = saved.effects.notification {
        // The durable notice was committed. IM delivery runs independently of the refresh.
        notifications::spawn_delivery(&scan.queue, notification);
    }
    let item = scan
        .queue
        .mysql
        .with_transaction(async |tx| repository::refresh_on(&mut &mut *tx, item_id).await)
        .await
        .map_err(assignment_write_error)?;
    let project_number = parse_project_id(&item.cloud_project_id)?;
    if let Some(execution) = saved.effects.queued {
        crate::background_jobs::robot::wake_after_enqueue(&scan.queue, execution).await;
    }
    if let Some((user, agent)) = saved.effects.robot_creator {
        push::robot_creator(
            scan.queue.redis.as_ref(),
            scan.queue.socketio_redis.as_ref(),
            &item.cloud_project_id,
            user,
            &agent,
        )
        .await;
    }
    let recipients = change_recipients_for_item_on(
        &mut &scan.queue.mysql,
        item_id,
        item.cloud_project_id.clone(),
        item.version,
        i64::from(item.created_by_user_id.unwrap_or_default()),
        i64::from(saved.actor.id),
    )
    .await
    .map_err(assignment_write_error)?;
    queue_item_changes(scan.queue.redis.clone(), item_id, recipients, "assignment");
    members::project_entity(&scan.queue.mysql, project_number)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::internal_detail)?;
    let response = project_response(
        &scan.queue.mysql,
        user_reader,
        &item,
        &saved.actor,
        &saved.access,
    )
    .await?;
    let users = [saved.effects.previous_user, item.assignee_user_id];
    let notify = saved.effects.inbox_recipient.is_some() || users[0] != users[1];
    if refresh_queues || notify {
        let scan = Arc::clone(scan);
        tokio::spawn(async move {
            if refresh_queues
                && let Err(error) = Box::pin(
                    crate::background_jobs::robot::consume_queues_background(&scan),
                )
                .await
            {
                tracing::warn!(%error,"failed to refresh robot queues after item update");
            }
            if notify {
                push::assignments_changed(
                    scan.queue.redis.as_ref(),
                    scan.queue.socketio_redis.as_ref(),
                    users,
                )
                .await;
            }
        });
    }
    Ok(response)
}

/// A board operation already inspected the LoopNode schema while claiming its
/// receipt. Its authentication session is separate from the mutation session.
enum AssignmentWrite {
    Direct(Option<position::Reordering>),
    Board(Arc<LoopNodeSchema>),
}

impl AssignmentWrite {
    fn parts(self) -> (Option<position::Reordering>, Option<Arc<LoopNodeSchema>>) {
        match self {
            Self::Direct(order) => (order, None),
            Self::Board(schema) => (None, Some(schema)),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn assign_human(
    tx: &mut brz_mysql::MysqlTransactionService,
    scope: &Scope<'_>,
    item: &Item,
    actor: &UserRow,
    access: &ItemReadAccess,
    input: &AssignmentInput,
    write: AssignmentWrite,
    keep_dispatch: Option<i64>,
) -> MysqlResult<Result<Effects, FastApiError>> {
    let (order, schema) = write.parts();
    let separate_actor_session = schema.is_some();
    let Ok(id) = input.assignee_id.trim().parse::<i32>() else {
        return Ok(Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "User assignee id must be numeric",
        )));
    };
    let previous_assignee = item.entity.assignee_user_id;
    if input.redeliver && previous_assignee != Some(id) {
        return Ok(Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Issue assignee changed",
        )));
    }
    let Some(user) = active_assignee(tx, id).await? else {
        return Ok(Err(inactive_recipient()));
    };
    let assignee = id.to_string();
    let step = input.workflow_step.as_deref().unwrap_or_default();
    let (assignment, schema) = journal::record(
        tx,
        scope,
        &NewAssignment {
            member_type: "human",
            member_id: &assignee,
            name: &user.user_name,
            workflow_step: step,
            notify: input.notify_assignee,
            trigger: if input.redeliver {
                "redelivery"
            } else {
                input.trigger.as_str()
            },
            repeat: if input.redeliver {
                journal::Repeat::Redeliver
            } else {
                journal::Repeat::Reuse
            },
        },
        schema,
    )
    .await?;
    let mut metadata = item.metadata.clone();
    repository::advance_metadata(
        &mut metadata,
        scope.actor,
        ("user", &assignee, &user.user_name),
        input.redeliver,
    )
    .await?;
    let changed = previous_assignee != Some(id);
    let notify = input.notify_assignee && (input.redeliver || changed);
    let refreshed = if notify && separate_actor_session && actor.id != id {
        repository::user_by_id(tx, actor.id).await?
    } else {
        None
    };
    let wake = input.wake_assistant(assignment.created, changed);
    let inbox = if wake {
        Some(inbox::stage(tx, scope, id, &assignment.id).await?)
    } else {
        None
    };
    let notification = if notify {
        notification::stage(
            tx,
            &access.project,
            item,
            refreshed.as_ref().unwrap_or(actor),
            (id, &user),
            &assignment.id,
        )
        .await?
    } else {
        None
    };
    let schema = match schema {
        Some(schema) => schema,
        None => Arc::new(LoopNodeSchema::load(tx).await?),
    };
    if !repository::update_on(
        tx,
        &schema,
        item,
        &metadata,
        AssignmentProjection {
            initial: false,
            user: Some(id),
            agent: "",
            team: None,
        },
        order.as_ref().map(|order| order.own_order),
        None,
        keep_dispatch,
    )
    .await?
    {
        return Err(MysqlError::InvalidQuery {
            reason: VERSION_CONFLICT.into(),
        });
    }
    if let Some(advance) = inbox {
        advance.flush(tx).await?;
    }
    if let Some(order) = order {
        order.persist(tx).await?;
    }
    if let Some(notice) = &notification {
        notice.flush(tx).await?;
    }
    Ok(Ok(Effects {
        human_notice: notification,
        previous_user: previous_assignee,
        inbox_recipient: wake.then_some(id),
        ..Effects::default()
    }))
}

fn assignment_write_error(error: MysqlError) -> FastApiError {
    if matches!(&error, MysqlError::InvalidQuery { reason } if reason == VERSION_CONFLICT) {
        return repository::conflict();
    }
    HttpError::internal(error).into_fastapi()
}

/// The web client matches this exact Source detail for both create and reassign.
pub(crate) fn inactive_recipient() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Issue recipient must be an active user",
    )
}

async fn project_response(
    mysql: &MysqlService,
    user_reader: &Arc<dyn UserByIdReader>,
    item: &wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow,
    actor: &UserRow,
    access: &ItemReadAccess,
) -> Result<LoopItemResponse, FastApiError> {
    project_response_on(user_reader, mysql, item, actor, access).await
}

async fn project_response_on(
    user_reader: &Arc<dyn UserByIdReader>,
    mysql: &impl brz_mysql::Mysql,
    item: &wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow,
    actor: &UserRow,
    access: &ItemReadAccess,
) -> Result<LoopItemResponse, FastApiError> {
    let project_number = parse_project_id(&item.cloud_project_id)?;
    let visibility = project_visibility(&access.project);
    let facts = access.project_facts(project_number, &visibility);
    let reads = LoopItemReads {
        mysql,
        user_reader: user_reader.as_ref(),
    };
    let response = if access.invited_only {
        response_values_for_invited_item(&reads, item, actor, &facts).await?
    } else {
        response_values_many_with_role(
            &reads,
            std::slice::from_ref(item),
            actor,
            &facts,
            access.role.as_deref().unwrap_or("Developer"),
        )
        .await?
        .pop()
        .ok_or_else(HttpError::internal_detail)?
    };

    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wake_only_the_execution_queued_by_this_assignment() {
        let mut effects = Effects::default();
        assert_eq!(effects.queued, None);
        let mut execution = crate::background_jobs::project::queue::Execution {
            id: 23,
            status: "queued".into(),
            runtime_task_id: String::new(),
            device_id: String::new(),
        };
        effects.track_execution(&execution);
        assert_eq!(effects.queued, Some(23));
        execution.status = "running".into();
        effects.track_execution(&execution);
        assert_eq!(effects.queued, None);
    }

    #[test]
    fn inactive_recipient_uses_the_shared_issue_validation_contract() {
        let error = inactive_recipient();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            error.body_json(),
            serde_json::json!({"detail":"Issue recipient must be an active user"})
        );
    }
}

#[test]
fn collaboration_write_routes_registered() {
    let routes =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .collect::<Vec<_>>();
    for (method, path) in [
        (32, "/api/v1/loop-items/:item_id/restore"),
        (32, "/api/v1/loop-items/:item_id/comments"),
        (32, "/api/v1/loop-items/:item_id/assignments"),
        (1, "/api/v1/loop-items/:item_id/assignments/:assignment_id"),
        (
            32,
            "/api/v1/loop-items/:item_id/tasks/:binding_id/change-requests",
        ),
        (32, "/api/v1/loop-items/:item_id/collaborators"),
        (32, "/api/v1/cloud-projects/:project_id/loop-items/reorder"),
        (32, "/api/v1/cloud-projects/:project_id/message-imports"),
        (32, "/api/v1/projects/:project_id/message-imports"),
        (32, "/api/v1/cloud-projects/:project_id/executions/batch"),
        (
            32,
            "/api/v1/cloud-projects/:project_id/executions/assignment-status",
        ),
        (
            32,
            "/api/v1/cloud-projects/:project_id/executions/manager-decision",
        ),
        (
            64,
            "/api/v1/cloud-projects/:project_id/executions/:execution_id/runtime",
        ),
    ] {
        assert!(
            routes
                .iter()
                .any(|r| r.path == path && r.methods & method != 0),
            "{path}"
        );
    }
}
