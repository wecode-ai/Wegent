// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Complete a local Issue, projecting workspace cleanup and automation in one commit.
pub(crate) mod board;
mod execution;
mod request;
pub(super) mod tags;
use super::*;
use crate::issue_write_schema::json_literal;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlRow, MysqlTransaction, MysqlTransactionService};
use brz_redis::RedisService;
pub(super) use request::Request;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::{
    loop_item_executions::TransactionView, loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS,
    project_issues, project_store as store,
};

fn status_name(access: &ItemReadAccess, status: &str) -> String {
    let board = access
        .project
        .metadata
        .as_ref()
        .and_then(|m| m.0.value.as_ref())
        .and_then(|m| m.board_config.as_ref())
        .and_then(|v| serde_json::to_value(v).ok());
    if let Some(statuses) = board.as_ref().and_then(|v| v["statuses"].as_array()) {
        return statuses
            .iter()
            .find(|v| v["id"] == status)
            .and_then(|v| v["name"].as_str())
            .unwrap_or("")
            .to_owned();
    }
    store::default_status_name(status).to_owned()
}

struct Saved {
    access: ItemReadAccess,
    tag_event: Option<String>,
    event: Option<String>,
    transitioned: bool,
    assignment: Option<Effects>,
    refresh: Option<execution::Refresh>,
}

type TaskSnapshot = wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow;

enum ClaimOutcome {
    Committed(Option<Box<wegent_project_scheduler::ClaimedEvent>>),
    Snapshot(Box<Result<(TaskSnapshot, LoopItemResponse), FastApiError>>),
}

pub(super) async fn complete(
    scan: &Arc<QueueScan>,
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: &UserRow,
    request: Request,
    unlocked: Item,
) -> Result<LoopItemResponse, FastApiError> {
    let Saved {
        mut access,
        tag_event,
        event,
        transitioned,
        assignment,
        refresh,
    } = run(
        &scan.queue.mysql,
        async |tx| complete_on(tx, scan, user_reader, id, actor, &request, unlocked).await,
        FastApiError::internal,
    )
    .await?;
    if let Some(refresh) = refresh {
        refresh.publish(scan).await;
    }
    let mut item = repository::refresh_on(&mut &scan.queue.mysql, id)
        .await
        .map_err(assignment_write_error)?;
    let mut projected = None;
    if let Some(event) = event {
        // Commit expires both mapped entities. Read the event identity again
        // before dispatching it and refresh the Issue after processing.
        let row: Option<MysqlRow> = scan
            .queue
            .mysql
            .fetch_optional(
                format!(
                    "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} \
                AND loop_items.resource_type IN ('incoming_event')",
                    quote_sql_literal(&event)
                ),
                (),
            )
            .await
            .map_err(assignment_write_error)?;
        if let Some(row) = row {
            let id: String = row
                .get_required("loop_items_id")
                .map_err(assignment_write_error)?;
            let claim = run(
                &scan.queue.mysql,
                async |tx| match wegent_project_scheduler::claim_on(tx, &id).await? {
                    Completion::Commit(event) => Ok(Completion::Commit(ClaimOutcome::Committed(
                        event.map(Box::new),
                    ))),
                    Completion::Rollback(_) => {
                        let view = TransactionView::new(tx, &scan.queue.mysql);
                        let snapshot = async {
                            let refreshed = repository::refresh_on(&mut &view, &item.id)
                                .await
                                .map_err(assignment_write_error)?;
                            let response = completion_view(
                                scan.queue.redis.as_ref(),
                                user_reader,
                                &view,
                                &refreshed,
                                actor.id,
                                &mut access,
                            )
                            .await?;
                            Ok::<_, FastApiError>((refreshed, response))
                        }
                        .await;
                        Ok(Completion::Rollback(ClaimOutcome::Snapshot(Box::new(
                            snapshot,
                        ))))
                    }
                },
                || anyhow::anyhow!("project event claim transaction failed"),
            )
            .await;
            match claim {
                Ok(ClaimOutcome::Snapshot(value)) => {
                    let (refreshed, response) = (*value)?;
                    item = refreshed;
                    projected = Some(response);
                }
                Ok(ClaimOutcome::Committed(claimed)) => {
                    if let Some(event) = claimed
                        && let Err(error) = automation.process_claimed_issue(*event).await
                    {
                        tracing::warn!(%error,"Issue status automation deferred to pending event scan");
                    } else {
                        item = repository::refresh_on(&mut &scan.queue.mysql, &item.id)
                            .await
                            .map_err(assignment_write_error)?;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error,"Issue status automation deferred to pending event scan")
                }
            }
        }
    }
    if let Some(id_tag) = tag_event {
        tags::dispatch(automation, &id_tag).await;
        projected = None;
        item = repository::refresh_on(&mut &scan.queue.mysql, id)
            .await
            .map_err(assignment_write_error)?;
    }
    let result = match projected {
        Some(value) => value,
        None => {
            completion_view(
                scan.queue.redis.as_ref(),
                user_reader,
                &scan.queue.mysql,
                &item,
                actor.id,
                &mut access,
            )
            .await?
        }
    };
    let previous = assignment
        .as_ref()
        .and_then(|effects| effects.previous_user);
    let assigned = assignment.is_some();
    if let Some(effects) = assignment {
        if let Some(notice) = effects.human_notice {
            crate::issue_notification::deliver(
                &scan.queue.mysql,
                scan.queue.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                vec![notice],
            );
        }
        if let Some(notice) = effects.notification {
            notifications::spawn_delivery(&scan.queue, notice);
        }
        if let Some(execution) = effects.queued {
            crate::background_jobs::robot::wake_after_enqueue(&scan.queue, execution).await;
        }
        if let Some((user, agent)) = effects.robot_creator {
            push::robot_creator(
                scan.queue.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                &item.cloud_project_id,
                user,
                &agent,
            )
            .await;
        }
    }
    if transitioned || assigned {
        let scan = Arc::clone(scan);
        let assignee = item.assignee_user_id;
        let context = brz_http_server::Context::current();
        tokio::spawn(async move {
            context
                .scope(async {
                    push::assignments_changed(
                        scan.queue.redis.as_ref(),
                        scan.queue.socketio_redis.as_ref(),
                        [assignee, previous],
                    )
                    .await;
                    if let Err(error) =
                        crate::background_jobs::robot::consume_queues_background(&scan).await
                    {
                        tracing::warn!(%error,"failed to refresh queues after completion");
                    }
                })
                .await
        });
    }
    Ok(result)
}

async fn completion_view(
    redis: Option<&RedisService>,
    user_reader: &Arc<dyn UserByIdReader>,
    mut mysql: &impl brz_mysql::Mysql,
    item: &TaskSnapshot,
    actor_id: i32,
    access: &mut ItemReadAccess,
) -> Result<LoopItemResponse, FastApiError> {
    let id = &item.id;
    let user: UserRow = mysql
        .fetch_one(
            format!(
                "SELECT {} FROM users WHERE users.id = {}",
                wegent_identity::user_reader::users_projection(),
                actor_id
            ),
            (),
        )
        .await
        .map_err(assignment_write_error)?;
    let recipients = change_recipients_for_item_on(
        &mut mysql,
        id,
        item.cloud_project_id.clone(),
        item.version,
        i64::from(item.created_by_user_id.unwrap_or_default()),
        i64::from(user.id),
    )
    .await
    .map_err(assignment_write_error)?;
    queue_item_changes(redis.cloned(), id, recipients, "user_update");
    let project_id = parse_project_id(&item.cloud_project_id)?;
    use wegent_project_coordination::cloud_projects::WORKSPACE_ID_COLUMN;
    access.project = mysql
        .fetch_optional(
            format!(
                "SELECT {WORKSPACE_ID_COLUMN}, {CLOUD_CONTEXT_COLUMNS} FROM loop_items \
            WHERE loop_items.id = '{project_id}' AND loop_items.resource_type IN ('project')"
            ),
            (),
        )
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    project_response_on(user_reader, mysql, item, &user, access).await
}

async fn select_status_automation(
    tx: &mut MysqlTransactionService,
    mysql: &MysqlService,
    user_reader: &Arc<dyn UserByIdReader>,
    item: &Item,
    actor: &UserRow,
    access: &ItemReadAccess,
    status: &str,
) -> Result<Option<String>, FastApiError> {
    let view_access =
        repository::require_access(&mut &mut *tx, item, actor.id, Some(access)).await?;
    // Both projections belong to the writer's snapshot. A pooled reader
    // would not see the assignment comments flushed before enqueue.
    let view = project_response_on(
        user_reader,
        &TransactionView::new(tx, mysql),
        &item.entity,
        actor,
        &view_access,
    )
    .await?;
    let mut payload = json!(view);
    payload["previous_status"] = json!(view.status);
    payload["status"] = json!(status);
    let event = wegent_project_scheduler::AutomationEvent {
        event_type: "task.status_changed".into(),
        project_id: view.cloud_project_id,
        subject_id: view.id,
        source: "board".into(),
        actor_user_id: actor.id.into(),
        payload,
        subject_type: "task".into(),
        event_id: String::new(),
        subscription_id: String::new(),
    };
    crate::cloud_projects::issue_creation::automation::select_edit(
        tx,
        &event,
        &board_metadata(access),
        None,
    )
    .await
    .map_err(assignment_write_error)?
}

fn board_metadata(access: &ItemReadAccess) -> Value {
    let board = access
        .project
        .metadata
        .as_ref()
        .and_then(|v| v.0.value.as_ref())
        .and_then(|m| m.board_config.as_ref())
        .map(|b| b.to_value());
    json!({"board_config":board})
}

struct EditEvent<'a> {
    project: &'a str,
    item: &'a str,
    version: i64,
    previous_status: Option<&'a str>,
    actor: i32,
    rule: Option<String>,
    payload: Value,
}

async fn enqueue(
    tx: &mut MysqlTransactionService,
    schema: &LoopNodeSchema,
    event: EditEvent<'_>,
    pending: cleanup::Pending,
) -> MysqlResult<Option<String>> {
    let EditEvent {
        project: project_id,
        item,
        version,
        previous_status,
        actor,
        rule,
        payload,
    } = event;
    let project = quote_sql_literal(project_id);
    let hook:Option<MysqlRow>=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.cloud_project_id = {project} AND loop_items.source = 'wework' AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('incoming_hook') \n LIMIT 1"),()).await?;
    let (hook_id, metadata): (String, Option<Json<Value>>) = match hook {
        Some(hook) => (
            hook.get_required("loop_items_id")?,
            hook.get("loop_items_metadata")?,
        ),
        None => {
            let hook = crate::cloud_projects::issue_creation::automation::create_missing_hook(
                tx, project_id,
            )
            .await?
            .ok_or(MysqlError::RowNotFound)?;
            (hook.id, hook.metadata)
        }
    };
    let (kind, identity) = if let Some(previous) = previous_status {
        let next = payload["status"].as_str().ok_or(MysqlError::RowNotFound)?;
        (
            "task.status_changed",
            format!("{hook_id}:issue-status:{item}:{version}:{previous}:{next}"),
        )
    } else {
        (
            "task.tag_added",
            format!("{hook_id}:issue-tags:{item}:{version}"),
        )
    };
    let public =
        quote_sql_literal(&wegent_storage::s3_signing::hex_sha256(identity.as_bytes())[..36]);
    let existing:Option<MysqlRow>=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.public_id = {public} AND loop_items.resource_type IN ('incoming_event') \n LIMIT 1"),()).await?;
    schema.insert_many(tx, pending).await?;
    if existing.is_some() {
        return Ok(None);
    }
    let metadata = json!({"schema_version":1,"collection_mode":"internal","attempt_count":0,"automation_id":rule,"actor_user_id":actor,"normalized_events":[{"event_type":kind,"resource":metadata.as_ref().map(|v|&v.0["resource"]),"subject":{"type":"task","id":item}}],"payload":payload});
    let id = store::id();
    schema
        .insert(
            tx,
            BTreeMap::from([
                ("id", quote_sql_literal(&id)),
                ("resource_type", "'incoming_event'".into()),
                ("cloud_project_id", project),
                ("parent_id", quote_sql_literal(&hook_id)),
                ("public_id", public),
                ("title", quote_sql_literal(kind)),
                ("source", "'wework'".into()),
                ("status", "'received'".into()),
                ("created_by_user_id", actor.to_string()),
                ("metadata", json_literal(&metadata)),
            ]),
        )
        .await?;
    Ok(Some(id))
}

async fn complete_on(
    tx: &mut MysqlTransactionService,
    scan: &QueueScan,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: &UserRow,
    request: &Request,
    unlocked: Item,
) -> Result<Completion<Saved>, FastApiError> {
    let version = request.version;
    let access = repository::require_access(&mut &mut *tx, &unlocked, actor.id, None).await?;
    if !access.can_assign() || access.provider() != "local" {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let access =
        repository::require_access(&mut &mut *tx, &unlocked, actor.id, Some(&access)).await?;
    let rule = if unlocked.entity.status.as_deref() != Some(request.status.as_str()) {
        select_status_automation(
            tx,
            &scan.queue.mysql,
            user_reader,
            &unlocked,
            actor,
            &access,
            &request.status,
        )
        .await?
    } else {
        None
    };
    let mut item = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let access = repository::require_access(&mut &mut *tx, &item, actor.id, Some(&access)).await?;
    if !access.can_assign() {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    if item.entity.version != version {
        return Err(repository::conflict());
    }
    let previous_tags = request
        .extra
        .get("tags")
        .map(|_| item.metadata["tags"].clone());
    let (mut extra, mut changed) =
        apply_transition_fields(tx, &mut item, actor, &access, request, None).await?;
    let mut assignment = None;
    if request.extra.get("assignee_group_id").is_some()
        || request.extra.get("assignee_user_id").is_some()
        || request.extra.get("assignee_agent_id").is_some()
        || request.extra.get("assignee_team_id").is_some()
    {
        let schema = LoopNodeSchema::load(tx)
            .await
            .map_err(assignment_write_error)?;
        changed |=
            patch::assignment::clear(tx, &mut item, actor.id, &request.extra, &schema, &mut extra)
                .await?;
        assignment = Some(Effects {
            previous_user: item.entity.assignee_user_id,
            ..Effects::default()
        });
    }
    let previous = item.entity.status.as_deref().unwrap_or_default();
    let staged = transition_with_fields(tx, &item, actor, &access, request, extra, changed).await?;
    if let Some(input) = &request.assignment {
        assignment = Some(
            Box::pin(patch::assignment::apply(
                tx,
                scan.queue.resource_lookup(),
                &scan.queue.erp,
                actor,
                &item,
                &access,
                input,
                vec![],
            ))
            .await?,
        );
    }
    // Admission belongs to the transition transaction. A rejected start must
    // roll back the board position, status history, version and prior runs.
    let refresh = if assignment.is_none()
        && execution::needs_refresh(
            item.entity.assignee_agent_id.as_deref(),
            request,
            previous,
            &board_metadata(&access),
        ) {
        Box::pin(execution::refresh(tx, scan, id, actor.id)).await?
    } else {
        None
    };
    let tag_event = Box::pin(tags::stage(
        tx,
        &scan.queue.mysql,
        user_reader,
        id,
        actor,
        &access,
        previous_tags,
        request.extra["automation_rule_id"].as_str(),
    ))
    .await?;
    let Some((schema, pending)) = staged else {
        return Ok(Completion::Commit(Saved {
            access,
            tag_event,
            event: None,
            transitioned: false,
            assignment,
            refresh,
        }));
    };
    schema
        .insert_many(tx, pending)
        .await
        .map_err(assignment_write_error)?;
    let current = repository::refresh_on(&mut &mut *tx, id)
        .await
        .map_err(assignment_write_error)?;
    let access = repository::require_access(&mut &mut *tx, &item, actor.id, Some(&access)).await?;
    let response = project_response_on(
        user_reader,
        &TransactionView::new(tx, &scan.queue.mysql),
        &current,
        actor,
        &access,
    )
    .await?;
    let mut payload = json!(response);
    payload["previous_status"] = json!(previous);
    payload["status_history_length"] = json!(response.status_history.len());
    let event = enqueue(
        tx,
        &schema,
        EditEvent {
            project: &response.cloud_project_id,
            item: &response.id,
            version: response.version,
            previous_status: Some(previous),
            actor: actor.id,
            rule,
            payload,
        },
        Vec::new(),
    )
    .await
    .map_err(assignment_write_error)?;
    Ok(Completion::Commit(Saved {
        access,
        tag_event,
        event,
        transitioned: true,
        assignment,
        refresh,
    }))
}

async fn apply_transition_fields(
    tx: &mut MysqlTransactionService,
    item: &mut Item,
    actor: &UserRow,
    access: &ItemReadAccess,
    request: &Request,
    schema: Option<&LoopNodeSchema>,
) -> Result<(Vec<String>, bool), FastApiError> {
    let mut extra = Vec::new();
    let mut changed = patch::fields::apply(
        tx,
        item,
        actor.id,
        access,
        &request.extra,
        schema,
        &mut extra,
    )
    .await?;
    if let Some(Some(text)) = content::text_field(&request.extra, "description")? {
        changed |= item.entity.description.as_deref() != Some(text);
        extra.push(format!("description={}", quote_sql_literal(text)));
        item.entity.description = Some(text.to_owned());
    }
    if request.extra.get("title").is_some() || request.extra.get("description").is_some() {
        project_issues::update_change_request_source(
            &mut item.metadata,
            "issue",
            &format!(
                "{}\n{}",
                item.entity.title.as_deref().unwrap_or_default(),
                item.entity.description.as_deref().unwrap_or_default()
            ),
        );
    }
    Ok((extra, changed))
}

async fn transition_with_fields(
    tx: &mut MysqlTransactionService,
    item: &Item,
    actor: &UserRow,
    access: &ItemReadAccess,
    request: &Request,
    extra: Vec<String>,
    changed: bool,
) -> Result<Option<(LoopNodeSchema, cleanup::Pending)>, FastApiError> {
    let id = &item.entity.id;
    let version = request.version;
    let dates_changed = request.validate(item.entity.start_at, item.entity.due_at)?;
    let previous = item.entity.status.as_deref().unwrap_or_default();
    let next = request.status.as_str();
    if status_name(access, next).is_empty() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Unknown board status",
        ));
    }
    let order = if let Some(position) = &request.position {
        let scope = Scope {
            project: &item.entity.cloud_project_id,
            issue: id,
            actor: actor.id,
        };
        let plan = position::prepare_status(tx, &scope, item, access, position)
            .await
            .map_err(assignment_write_error)??;
        repository::require_access(&mut &mut *tx, item, actor.id, Some(access)).await?;
        Some(plan)
    } else {
        None
    };
    if previous == next {
        let schema = LoopNodeSchema::load(tx)
            .await
            .map_err(assignment_write_error)?;
        let mut fields = request.assignments(&schema);
        fields.extend(extra);
        if dates_changed || changed || request.extra.get("execution_config").is_some() {
            let mut metadata = item.metadata.clone();
            if request.assignment.is_none() && (changed || dates_changed) {
                repository::advance_revision(&mut metadata, actor.id);
            }
            fields.push(format!("metadata={}", json_literal(&metadata)));
        }
        persist(
            tx,
            id,
            version,
            fields,
            next,
            None,
            request.assignment.is_none(),
        )
        .await?;
        if let Some(order) = order {
            order.persist(tx).await.map_err(assignment_write_error)?;
        }
        return Ok(None);
    }
    let at = chrono::Utc::now();
    let completed = if next == "completed" {
        Some(chrono::Utc::now().naive_utc())
    } else {
        None
    };
    let mut event = project_issues::issue_status_event(
        (previous, &status_name(access, previous)),
        (next, &status_name(access, next)),
        "user_update",
        actor.id.into(),
        &at.to_rfc3339_opts(chrono::SecondsFormat::Micros, false),
    );
    if completed.is_some() {
        event["completion_owner_user_id"] = json!(actor.id);
    }
    let mut metadata = item.metadata.clone();
    let mut history = metadata["status_history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    history.push(event);
    metadata["status_history"] = json!(history);
    if completed.is_some() {
        metadata["completion_owner_user_id"] = json!(actor.id);
    } else if let Some(map) = metadata.as_object_mut() {
        map.remove("completion_owner_user_id");
    }
    if request.assignment.is_none() {
        repository::advance_revision(&mut metadata, actor.id);
    }
    let schema = LoopNodeSchema::load(tx)
        .await
        .map_err(assignment_write_error)?;
    let mut fields = request.assignments(&schema);
    fields.extend(extra);
    if order.is_none() {
        fields.push("sort_order=0".into());
    }
    fields.push(format!("metadata={}", json_literal(&metadata)));
    let at = completed
        .map(|at| format!("'{}'", at.format("%Y-%m-%d %H:%M:%S%.6f")))
        .unwrap_or_else(|| schema.unset("completed_at", "'1970-01-01 00:00:01'").into());
    persist(
        tx,
        id,
        version,
        fields,
        next,
        Some(at),
        request.assignment.is_none(),
    )
    .await?;
    let pending = cleanup::prepare(tx, &schema, item, completed)
        .await
        .map_err(assignment_write_error)?;
    if let Some(order) = order {
        order.persist(tx).await.map_err(assignment_write_error)?;
    }
    Ok(Some((schema, pending)))
}

async fn persist(
    tx: &mut MysqlTransactionService,
    id: &str,
    version: i64,
    mut fields: Vec<String>,
    status: &str,
    completed: Option<String>,
    increment: bool,
) -> Result<(), FastApiError> {
    fields.insert(0, format!("status={}", quote_sql_literal(status)));
    if increment {
        fields.push("version=(loop_items.version + 1)".into());
    }
    fields.push("updated_at=now()".into());
    if let Some(at) = completed {
        fields.push(format!("completed_at={at}"));
    }
    let sql = format!(
        "UPDATE loop_items SET {} WHERE loop_items.id = {} AND loop_items.version = {version} \
        AND loop_items.resource_type IN ('task')",
        fields.join(", "),
        quote_sql_literal(id)
    );
    let result = tx.execute(sql, ()).await.map_err(assignment_write_error)?;
    if increment && result.rows_affected != 1 {
        return Err(repository::conflict());
    }
    Ok(())
}
