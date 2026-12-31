// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

pub(super) mod assignment;
pub(super) mod fields;
mod personal;
use super::*;
use crate::background_jobs::robot::QueueContext;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlTransaction;
use chrono::NaiveDateTime;
use serde_json::json;
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal,
    transaction_outcome::{Completion, run},
};
use wegent_identity::flexible_auth::{FlexibleUser, TransactionFlexibleUser};
use wegent_project_coordination::loop_node_storage::{
    LoopNodeSchema, MYSQL_UNSET_DATETIME_SQL, json_literal,
};

pub(super) enum Caller {
    Session,
    Board,
    Project,
}

#[brz_http_server::patch("/api/v1/loop-items/:item_id")]
async fn patch_item(
    #[inject(queue_scan)] scan: &Arc<QueueScan>,
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    item_id: &str,
    #[auth] principal: TransactionFlexibleUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let (user, caller) = match principal {
        TransactionFlexibleUser::Session(name) => (
            FlexibleUser(
                wegent_identity::auth::active_user_by_name(&scan.queue.mysql, &name)
                    .await
                    .map_err(session_auth_error)?,
            ),
            Caller::Session,
        ),
        TransactionFlexibleUser::Resolved(row) => (FlexibleUser(row), Caller::Project),
    };
    patch_body(
        scan,
        automation,
        user_reader,
        http,
        item_id,
        user,
        caller,
        body,
    )
    .await
}
fn serialize(value: impl serde::Serialize) -> Result<Value, FastApiError> {
    serde_json::to_value(value).map_err(|_| FastApiError::internal())
}
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn patch_body(
    scan: &Arc<QueueScan>,
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    http: brz_http::RequestHttp<'_>,
    item_id: &str,
    user: FlexibleUser,
    caller: Caller,
    body: Value,
) -> Result<Value, FastApiError> {
    // `LoopItemUpdate` (`Field(ge=1)`) is validated before the handler runs,
    // so a missing or invalid version replaces branch selection entirely.
    let version = validate_version(&body)?;
    let mut body = body;
    body["version"] = json!(version);
    if [
        "assignee_group_id",
        "assignee_agent_id",
        "assignee_team_id",
        "assignee_user_id",
    ]
    .iter()
    .filter(|key| !body[**key].is_null())
    .count()
        > 1
    {
        return Err(fields::reject("Only one assignee may be selected"));
    }

    let external_project = find_external_project_on(&mut &scan.queue.mysql, item_id)
        .await
        .map_err(assignment_write_error)?
        .is_some();
    let resume = body
        .as_object_mut()
        .and_then(|fields| fields.remove("resume_dispatch_id"));
    let resume_dispatch_id = if let Some(value) = resume {
        if !matches!(caller, Caller::Session) || external_project {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        if body["assignee_group_id"].is_null() || direct_assignment(body.clone()).is_err() {
            return Err(fields::reject(
                "A continuation requires the current group assignment",
            ));
        }
        Some(
            value
                .as_str()
                .filter(|v| !v.is_empty() && v.len() <= 255)
                .ok_or_else(|| fields::reject("Invalid collaboration dispatch"))?
                .to_owned(),
        )
    } else {
        None
    };
    let mut preloaded = None;
    let no_target = [
        "assignee_group_id",
        "assignee_agent_id",
        "assignee_team_id",
        "assignee_user_id",
    ]
    .iter()
    .all(|key| body[*key].is_null() || body[*key] == "");
    if external_project && no_target {
        return external::labels::update(
            scan,
            &automation.issue_page_cache,
            &http,
            item_id,
            &user.0,
            &body,
        )
        .await
        .and_then(serialize);
    }
    if !external_project {
        let initial = repository::item_on(&mut &scan.queue.mysql, item_id, false)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        if initial.entity.cloud_project_id.is_empty() {
            if !matches!(caller, Caller::Session) {
                return Err(HttpError::todo_not_found().into_fastapi());
            }
            return Box::pin(personal::edit(
                &scan.queue.mysql,
                scan.queue.redis.as_ref(),
                user_reader,
                scan.queue.socketio_redis.as_ref(),
                item_id,
                &user.0,
                version,
                &body,
            ))
            .await;
        }
        if matches!(caller, Caller::Project) {
            hierarchy::require_scope(
                &mut &scan.queue.mysql,
                &initial.entity.cloud_project_id,
                body["parent_id"].as_str(),
            )
            .await?;
        }
        if !external::labels::matches(&body) && direct_assignment(body.clone()).is_err() {
            return Box::pin(assignment::combined(
                scan,
                automation,
                user_reader,
                item_id,
                user.0,
                version,
                &body,
                initial,
            ))
            .await
            .and_then(serialize);
        }
        if let Some(completion) = completion::Request::parse_patch(&body)? {
            return Box::pin(completion::complete(
                scan,
                automation,
                user_reader,
                item_id,
                &user.0,
                completion,
                initial,
            ))
            .await
            .and_then(serialize);
        }
        if content::matches(&body) {
            return Box::pin(content::edit(
                &scan.queue.mysql,
                scan.queue.redis.as_ref(),
                user_reader,
                item_id,
                &user.0,
                body,
                initial,
            ))
            .await
            .and_then(serialize);
        }
        if let Some(edit) = schedule_edit(&body)? {
            return Box::pin(general_edit(
                automation,
                user_reader,
                item_id,
                &user.0,
                version,
                edit,
                initial,
            ))
            .await
            .and_then(serialize);
        }
        preloaded = Some(Box::new(initial));
    }
    let (mut input, external_edit) = if external_project
        && (body.get("position").is_some() || direct_assignment(body.clone()).is_err())
    {
        let mut target = body.clone();
        target.as_object_mut().unwrap().retain(|key, _| {
            matches!(
                key.as_str(),
                "version"
                    | "notify_assignee"
                    | "redeliver"
                    | "runner_selection"
                    | "assignee_group_id"
                    | "assignee_user_id"
                    | "assignee_agent_id"
                    | "assignee_team_id"
            )
        });
        (direct_assignment(target)?, Some(body))
    } else {
        (direct_assignment(body)?, None)
    };
    input.resume_dispatch_id = resume_dispatch_id;
    // Keep the assignment transaction off the stack when the request
    // context wraps and polls this multi-branch handler.
    let write = Box::pin(assign(
        scan,
        &automation.issue_page_cache,
        user_reader,
        http,
        None,
        item_id,
        Actor::Verified(Box::new(user.0), preloaded, external_edit),
        input,
    ));
    write.await.and_then(serialize)
}

/// `LoopItemUpdate.version` validation: the source pydantic model requires an
/// integer `version >= 1` (the field has no default), and FastAPI answers a
/// validation failure with the shared `{error_code, detail, errors}` body
/// before the endpoint runs.
fn validate_version(body: &Value) -> Result<i64, FastApiError> {
    if body.is_null() {
        return Err(FastApiError::request_validation([json!({
            "type": "missing",
            "loc": ["body"],
            "msg": "Field required",
            "input": null,
        })]));
    }
    let Some(fields) = body.as_object() else {
        return Err(FastApiError::request_validation([json!({
            "type": "model_attributes_type",
            "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
            "input": body,
        })]));
    };
    let Some(value) = fields.get("version") else {
        return Err(FastApiError::request_validation([json!({
            "type": "missing",
            "loc": ["body", "version"],
            "msg": "Field required",
            "input": body,
        })]));
    };
    let version = value
        .as_i64()
        .or_else(|| {
            value
                .as_f64()
                .filter(|v| v.fract() == 0.0)
                .map(|v| v as i64)
        })
        // Pydantic lax mode coerces an integer-looking string.
        .or_else(|| {
            value
                .as_str()
                .and_then(|text| text.trim().parse::<i64>().ok())
        });
    match version {
        Some(version) if version >= 1 => Ok(version),
        Some(version) => Err(FastApiError::request_validation([json!({
            "type": "greater_than_equal",
            "loc": ["body", "version"],
            "msg": "Input should be greater than or equal to 1",
            "ctx": {"ge": 1},
            "input": version,
        })])),
        None if value.is_number() => Err(FastApiError::request_validation([json!({
            "type": "int_from_float",
            "loc": ["body", "version"],
            "msg": "Input should be a valid integer, got a number with a fractional part",
            "input": value,
        })])),
        None if value.is_string() => Err(FastApiError::request_validation([json!({
            "type": "int_parsing",
            "loc": ["body", "version"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": value,
        })])),
        None => Err(FastApiError::request_validation([json!({
            "type": "int_type",
            "loc": ["body", "version"],
            "msg": "Input should be a valid integer",
            "input": value,
        })])),
    }
}

/// General edits retain explicit nulls and distinguish omitted schedule fields.
#[derive(Debug, Default)]
pub(super) struct ScheduleEdit {
    fields: Value,
    description: Option<String>,
    start_at: Option<Option<NaiveDateTime>>,
    due_at: Option<Option<NaiveDateTime>>,
}

const OTHER_UPDATE_FIELDS: &[&str] = &[
    "status",
    "assignee_user_id",
    "assignee_agent_id",
    "assignee_team_id",
    "assignee_group_id",
];

/// Branch selection for the general update: schedule/description fields are
/// owned here (when `content::matches` did not already take them), and a body
/// with no recognized edit field is the source's no-op version bump.
pub(super) fn schedule_edit(body: &Value) -> Result<Option<ScheduleEdit>, FastApiError> {
    let Some(fields) = body.as_object() else {
        return Ok(None);
    };
    if fields
        .keys()
        .any(|key| OTHER_UPDATE_FIELDS.contains(&key.as_str()))
    {
        return Ok(None);
    }
    // A redelivery needs a human assignee; only an explicit `false` is a
    // no-op (the pydantic model rejects `true` without one).
    if fields
        .get("redeliver")
        .is_some_and(|value| value.as_bool() != Some(false))
    {
        return Ok(None);
    }
    // `resource_participants` is a `LoopItemResponse` field
    // (`app/schemas/delivery.py:193`), not a `LoopItemUpdate` field (same
    // module, lines 76-100), so a linked Issue ignores it
    // (extra fields are ignored) and takes the version-only update.
    let parse_date = |name: &str| -> Result<Option<Option<NaiveDateTime>>, FastApiError> {
        fields.get(name).map(content::due_at).transpose()
    };
    Ok(Some(ScheduleEdit {
        fields: body.clone(),
        description: fields
            .get("description")
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(invalid_schedule_edit)
            })
            .transpose()?,
        start_at: parse_date("start_at")?,
        due_at: parse_date("due_at")?,
    }))
}

fn invalid_schedule_edit() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid Issue edit")
}

/// `LoopItemService.update` for the general branch (no completion, no
/// assignment, no collaboration-group change). Mirrors
/// `content::edit`'s transaction plus the `start_at` column and the source's
/// no-op version bump.
async fn general_edit(
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: &UserRow,
    version: i64,
    edit: ScheduleEdit,
    initial: Item,
) -> Result<LoopItemResponse, FastApiError> {
    let (access, _, event) = run(
        &automation.queue.mysql,
        async |tx| {
            general_edit_on(
                tx,
                &automation.queue,
                user_reader,
                actor,
                version,
                &edit,
                initial,
                None,
            )
            .await
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(id) = event {
        completion::tags::dispatch(automation, &id).await;
    }
    content::finish_edit(
        &automation.queue.mysql,
        automation.queue.redis.as_ref(),
        user_reader,
        id,
        actor,
        access,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn general_edit_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    queue: &QueueContext,
    user_reader: &Arc<dyn UserByIdReader>,
    actor: &UserRow,
    version: i64,
    edit: &ScheduleEdit,
    initial: Item,
    assignment: Option<&AssignmentInput>,
) -> Result<Completion<(ItemReadAccess, Option<Effects>, Option<String>)>, FastApiError> {
    let id = &initial.entity.id;
    let access = repository::require_access(&mut &mut *tx, &initial, actor.id, None).await?;
    if access.provider() != "local" || !access.can_assign() {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let access =
        repository::require_access(&mut &mut *tx, &initial, actor.id, Some(&access)).await?;
    let item = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let access = repository::require_access(&mut &mut *tx, &item, actor.id, Some(&access)).await?;
    if !access.can_assign() || access.provider() != "local" {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    if item.entity.version != version {
        return Err(repository::conflict());
    }
    let previous = edit
        .fields
        .get("tags")
        .map(|_| item.metadata["tags"].clone());
    match write_locked(
        tx,
        actor,
        edit,
        item,
        access,
        None,
        assignment.map(|input| (queue, input)),
    )
    .await?
    {
        Completion::Rollback((access, effects)) => {
            Ok(Completion::Rollback((access, effects, None)))
        }
        Completion::Commit((access, effects)) => {
            let event = Box::pin(completion::tags::stage(
                tx,
                &queue.mysql,
                user_reader,
                id,
                actor,
                &access,
                previous,
                edit.fields["automation_rule_id"].as_str(),
            ))
            .await?;
            Ok(Completion::Commit((access, effects, event)))
        }
    }
}

/// Use the caller's locked row and transaction so a board receipt commits atomically.
pub(super) async fn write_locked(
    tx: &mut brz_mysql::MysqlTransactionService,
    actor: &UserRow,
    edit: &ScheduleEdit,
    mut item: Item,
    access: ItemReadAccess,
    schema: Option<&LoopNodeSchema>,
    assignment: Option<(&QueueContext, &AssignmentInput)>,
) -> Result<Completion<(ItemReadAccess, Option<Effects>)>, FastApiError> {
    let id = item.entity.id.clone();
    let version = item.entity.version;
    let next_start = edit.start_at.unwrap_or(item.entity.start_at);
    let next_due = edit.due_at.unwrap_or(item.entity.due_at);
    if let (Some(start), Some(due)) = (next_start, next_due)
        && start > due
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "start_at cannot be after due_at",
        ));
    }
    let loaded;
    let schema = match schema {
        Some(schema) => schema,
        None => {
            loaded = LoopNodeSchema::load(tx)
                .await
                .map_err(assignment_write_error)?;
            &loaded
        }
    };
    let date_update = |name: &str, value: Option<NaiveDateTime>| {
        value
            .map(|date| quote_sql_literal(&date.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or_else(|| schema.unset(name, MYSQL_UNSET_DATETIME_SQL).to_string())
    };
    let mut updates = Vec::new();
    let extra = fields::apply(
        tx,
        &mut item,
        actor.id,
        &access,
        &edit.fields,
        Some(schema),
        &mut updates,
    )
    .await?;
    if let Some(text) = &edit.description {
        updates.push(format!("description={}", quote_sql_literal(text)));
    }
    if let Some(start) = edit.start_at {
        updates.push(format!("start_at={}", date_update("start_at", start)));
    }
    if let Some(due) = edit.due_at {
        updates.push(format!("due_at={}", date_update("due_at", due)));
    }
    let changed = edit
        .description
        .as_deref()
        .is_some_and(|text| item.entity.description.as_deref() != Some(text))
        || edit
            .start_at
            .is_some_and(|date| item.entity.start_at != date)
        || edit.due_at.is_some_and(|date| item.entity.due_at != date);
    let cleared =
        assignment::clear(tx, &mut item, actor.id, &edit.fields, schema, &mut updates).await?;
    if (changed || extra || cleared) && assignment.is_none() {
        repository::advance_revision(&mut item.metadata, actor.id);
    }
    if edit.description.is_some() || edit.fields.get("title").is_some() {
        let text = edit
            .description
            .as_deref()
            .or(item.entity.description.as_deref())
            .unwrap_or("None");
        wegent_project_coordination::project_issues::update_change_request_source(
            &mut item.metadata,
            "issue",
            &format!(
                "{}\n{text}",
                item.entity.title.as_deref().unwrap_or_default()
            ),
        );
    }
    if changed
        || cleared
        || extra
        || edit.description.is_some()
        || edit.fields.get("execution_config").is_some()
    {
        updates.push(format!("metadata={}", json_literal(&item.metadata)));
    }
    if let Some((queue, input)) = assignment {
        let effects = Box::pin(assignment::apply(
            tx,
            queue.resource_lookup(),
            &queue.erp,
            actor,
            &item,
            &access,
            input,
            updates,
        ))
        .await?;
        return Ok(Completion::Commit((access, Some(effects))));
    }
    let columns = if updates.is_empty() {
        String::new()
    } else {
        format!("{}, ", updates.join(", "))
    };
    let result = tx
        .execute(
            format!(
                "UPDATE loop_items SET {columns}version=(loop_items.version + 1), updated_at=now() \
                 WHERE loop_items.id = {} AND loop_items.version = {version} \
                 AND loop_items.resource_type IN ('task')",
                quote_sql_literal(&id)
            ),
            (),
        )
        .await
        .map_err(assignment_write_error)?;
    if result.rows_affected != 1 {
        return Err(repository::conflict());
    }
    repository::refresh_on(&mut &mut *tx, &id)
        .await
        .map_err(assignment_write_error)?;
    Ok(Completion::Commit((access, None)))
}

/// Keep mixed edits out of the direct-assignment transaction.
fn direct_assignment(mut body: Value) -> Result<AssignmentInput, FastApiError> {
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Expected a direct Issue assignment",
        )
    };
    let fields = body.as_object_mut().ok_or_else(invalid)?;
    if fields.keys().any(|field| {
        !matches!(
            field.as_str(),
            "version"
                | "notify_assignee"
                | "redeliver"
                | "runner_selection"
                | "assignee_user_id"
                | "assignee_agent_id"
                | "assignee_team_id"
                | "assignee_group_id"
                | "position"
        )
    }) {
        return Err(invalid());
    }
    let (kind, id) = ["user", "agent", "team", "group"]
        .into_iter()
        .find_map(|kind| {
            let value = fields.get(&format!("assignee_{kind}_id"))?;
            match value {
                Value::Number(n) if n.as_i64().is_some_and(|id| id > 0) => {
                    Some((kind, n.to_string()))
                }
                Value::String(id) if !id.is_empty() => Some((kind, id.clone())),
                _ => None,
            }
        })
        .ok_or_else(invalid)?;
    fields.insert("assignee_type".into(), kind.into());
    fields.insert("assignee_id".into(), id.into());
    AssignmentInput::parse(body)
}

#[test]
fn schedule_branch_owns_start_at_and_ignores_unknown_fields() {
    let scheduled = serde_json::json!({
        "description": "d",
        "start_at": "2026-01-01T00:00:00",
        "due_at": null,
        "version": 2,
    });
    assert!(schedule_edit(&scheduled).unwrap().is_some());
    assert!(
        schedule_edit(&serde_json::json!({"start_at": "2026-01-01T00:00:00", "version": 2}))
            .unwrap()
            .is_some()
    );
    // Unknown keys are pydantic `extra="ignore"` fields: version-only bodies
    // still take the source's no-op version bump.
    assert!(
        schedule_edit(&serde_json::json!({"version": 2, "resource_participants": []}))
            .unwrap()
            .is_some()
    );
    assert!(
        schedule_edit(&serde_json::json!({"version": 2}))
            .unwrap()
            .is_some()
    );
    assert!(
        schedule_edit(&serde_json::json!({"version": 2, "redeliver": false}))
            .unwrap()
            .is_some()
    );
    assert!(
        schedule_edit(&serde_json::json!({"version": 2, "redeliver": true}))
            .unwrap()
            .is_none()
    );
    assert!(
        schedule_edit(&serde_json::json!({"version": 2, "notify_assignee": false}))
            .unwrap()
            .is_some()
    );
    assert!(
        schedule_edit(&serde_json::json!({"status": "completed", "version": 2}))
            .unwrap()
            .is_none()
    );
    assert!(
        schedule_edit(&serde_json::json!({"assignee_user_id": 1, "version": 2}))
            .unwrap()
            .is_none()
    );
    assert!(schedule_edit(&serde_json::json!({"start_at": "not-a-date", "version": 2})).is_err());
}

#[test]
fn missing_version_uses_the_validation_envelope() {
    let body = serde_json::json!({"status": "pending"});
    let error = validate_version(&body).unwrap_err();
    assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        error.body_json(),
        serde_json::json!({
            "error_code": 422,
            "detail": "Request parameter validation failed",
            "errors": [{
                "type": "missing",
                "loc": ["body", "version"],
                "msg": "Field required",
                "input": {"status": "pending"},
            }],
        })
    );
    assert!(validate_version(&serde_json::json!({"version": 1})).is_ok());
    assert!(validate_version(&serde_json::json!({"version": 0})).is_err());
}

#[test]
fn direct_user_assignment_preserves_version_and_notification_setting() {
    let input = direct_assignment(
        serde_json::json!({"assignee_user_id":27,"version":3,"notify_assignee":false}),
    )
    .unwrap();
    assert_eq!(input.assignee_id, "27");
    assert!(!input.notify_assignee);
    assert_eq!(input.version, 3);
    assert!(
        direct_assignment(serde_json::json!({"title":"edited","assignee_user_id":27,"version":3}))
            .is_err()
    );
}

#[test]
fn group_and_metadata_edits_use_their_respective_writers() {
    let assignment = direct_assignment(json!({"assignee_group_id":"g","version":1})).unwrap();
    assert_eq!(assignment.assignee_type, AssigneeType::Group);
    assert!(
        schedule_edit(
            &json!({"tags":["a"],"priority":"high","security_level":"related","version":1})
        )
        .unwrap()
        .is_some()
    );
    assert!(
        completion::Request::parse_patch(
            &json!({"status":"in_progress","priority":"high","version":1})
        )
        .unwrap()
        .is_some()
    );
}

#[test]
fn edit_futures_fit_worker_stack_budget() {
    fn bytes7<A, B, C, D, E, F, G, Fut: Future>(
        _: impl FnOnce(A, B, C, D, E, F, G) -> Fut,
    ) -> usize {
        size_of::<Fut>()
    }
    fn bytes8<A, B, C, D, E, F, G, H, Fut: Future>(
        _: impl FnOnce(A, B, C, D, E, F, G, H) -> Fut,
    ) -> usize {
        size_of::<Fut>()
    }

    for (name, size) in [
        ("general_edit", bytes7(general_edit)),
        ("combined", bytes8(assignment::combined)),
    ] {
        assert!(size <= 32 * 1024, "{name} retains {size} bytes");
    }
}
