// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The assignee and content belong to one optimistic write.
use super::*;
use crate::background_jobs::project::assignments;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlTransactionService as Tx;
use fields::reject;
use std::sync::Arc;
use wegent_project_coordination::project_store as store;

fn resource(metadata: &Value, body: &Value) -> Result<(Value, Option<String>), FastApiError> {
    let invalid = || reject("Invalid Issue assignee");
    if !body["assignee_team_id"].is_null() {
        return Err(invalid());
    }
    let (kind, candidate) = if !body["assignee_group_id"].is_null() {
        ("group", &body["assignee_group_id"])
    } else {
        ("agent", &body["assignee_agent_id"])
    };
    if candidate.is_null() {
        return Ok((Value::Null, None));
    }
    let id = candidate
        .as_str()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .ok_or_else(invalid)?;
    let participant = metadata["resource_participants"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["kind"] == kind && p["id"] == id)
        .ok_or_else(|| reject("Invite the resource before assigning"))?;
    Ok((
        json!({"kind":kind,"id":id}),
        participant["name"].as_str().map(str::to_owned),
    ))
}

async fn history(
    doc: &mut Value,
    actor: i32,
    kind: Option<&str>,
    id: Option<String>,
    name: Option<String>,
) -> Result<(), FastApiError> {
    let at = chrono::Utc::now();
    let mut entries = doc["assignment_history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let action = if id.is_none() {
        "unassign"
    } else if entries.is_empty() {
        "assign"
    } else {
        "reassign"
    };
    entries.push(json!({"by_user_id":actor,"to_type":kind,"to_id":id,"to_name":name,"action":action,"at":store::iso(at.naive_utc())}));
    doc["assignment_history"] = json!(entries);
    Ok(())
}

async fn retire(tx: &mut Tx, item: &mut Item) -> Result<(), FastApiError> {
    let Some(map) = item.metadata.as_object_mut() else {
        return Ok(());
    };
    map.remove("assigned_at");
    map.remove("assistant_binding");
    let Some(Value::String(assignment)) = map.remove("assignment_id") else {
        return Ok(());
    };
    if assignment.is_empty() {
        return Ok(());
    }
    let id = &item.entity.id;
    let key = crate::hex_sha256(format!("issue-stand-in:{id}:{assignment}").as_bytes());
    let at = chrono::Utc::now().naive_utc();
    tx.execute("UPDATE loop_items SET unlinked_at=? WHERE id=? AND loop_item_id=? AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND resource_type='execution'",(at,key,id.as_str())).await.map_err(assignment_write_error)?;
    Ok(())
}

pub(super) async fn personal(
    tx: &mut Tx,
    item: &mut Item,
    actor: i32,
    body: &Value,
) -> Result<(Option<i32>, bool), FastApiError> {
    let (resource, resource_name) = resource(&item.metadata, body)?;
    let human = match &body["assignee_user_id"] {
        Value::Null => None,
        v => Some(
            v.as_i64()
                .and_then(|v| i32::try_from(v).ok())
                .or_else(|| v.as_str()?.trim().parse().ok())
                .ok_or_else(|| reject("Invalid Issue assignee"))?,
        ),
    };
    let mut name = None;
    if let Some(user) = human {
        let target = active_assignee(tx, user)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(inactive_recipient)?;
        if item.entity.created_by_user_id != Some(user) {
            let allowed:Option<brz_mysql::MysqlRow>=tx.fetch_optional("SELECT id FROM loop_items WHERE loop_item_id=? AND user_id=? AND NOT (source <=> 'team_invitation') AND resource_type='collaborator' LIMIT 1",(item.entity.id.as_str(),user)).await.map_err(assignment_write_error)?;
            if allowed.is_none() {
                return Err(reject("Invite the assignee before assigning"));
            }
        }
        name = Some(target.user_name);
    }
    let human_changed = human != item.entity.assignee_user_id.filter(|id| *id != 0);
    if human_changed {
        retire(tx, item).await?;
        let row = store::locked(tx, "task", &item.entity.id)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        if let Some(user) = human {
            let status = body["status"].as_str().or(item.entity.status.as_deref());
            let notify = body["notify_assignee"] != false
                && item.metadata["archived"] != true
                && status != Some("completed");
            let id = assignments::record_manual_human(tx, &row, actor, user, notify, false)
                .await
                .map_err(assignment_write_error)?;
            item.metadata["assignment_id"] = json!(id);
            item.metadata["assigned_at"] =
                json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false));
        } else {
            assignments::clear_human_assignment(tx, &row, actor.into())
                .await
                .map_err(assignment_write_error)?;
        }
    }
    let changed = human_changed || item.metadata["assignee_resource"] != resource;
    if changed {
        let (kind, target, label) = if resource.is_null() {
            (
                human.map(|_| "user"),
                human.map(|user| user.to_string()),
                name,
            )
        } else {
            (
                resource["kind"].as_str(),
                Some(resource["id"].to_string()),
                resource_name,
            )
        };
        history(&mut item.metadata, actor, kind, target, label).await?;
    }
    item.metadata["assignee_resource"] = resource;
    Ok((human, changed))
}

#[test]
fn personal_resources_require_invitation_of_the_same_kind() {
    let metadata = json!({"resource_participants":[{"kind":"agent","id":9,"name":"A"}]});
    assert_eq!(
        resource(&metadata, &json!({"assignee_agent_id":"9"})).unwrap(),
        (json!({"kind":"agent","id":9}), Some("A".into()))
    );
    assert!(resource(&metadata, &json!({"assignee_group_id":"9"})).is_err());
    assert!(resource(&metadata, &json!({"assignee_team_id":9})).is_err());
    assert_eq!(
        resource(&metadata, &json!({"assignee_group_id":null})).unwrap(),
        (Value::Null, None)
    );
}

const TARGETS: [&str; 4] = [
    "assignee_user_id",
    "assignee_agent_id",
    "assignee_team_id",
    "assignee_group_id",
];

/// Split recognized assignment and content fields before writing either half.
fn split(body: &Value) -> Result<(Option<AssignmentInput>, ScheduleEdit), FastApiError> {
    if body["redeliver"] == true {
        return Err(reject(
            "Redelivery requires only a human assignee and notification",
        ));
    }

    let mut content = body.clone();
    let mut target = json!({"version":body["version"]});
    let mut assigned = false;
    for key in TARGETS {
        if let Some(value) = content.as_object_mut().and_then(|map| map.remove(key)) {
            assigned |= !value.is_null() && value != "";
            target[key] = value;
        }
    }
    for key in ["notify_assignee", "runner_selection"] {
        if let Some(value) = body.get(key) {
            target[key] = value.clone();
        }
    }
    let mut edit = schedule_edit(&content)?.ok_or_else(invalid_schedule_edit)?;
    if assigned {
        Ok((Some(direct_assignment(target)?), edit))
    } else {
        for key in TARGETS {
            if target.get(key).is_some() {
                edit.fields[key] = Value::Null;
            }
        }
        Ok((None, edit))
    }
}

fn status_request(body: &Value) -> Result<completion::Request, FastApiError> {
    let mut other = body.clone();
    other.as_object_mut().unwrap().remove("status");
    let (assignment, edit) = split(&other)?;
    let mut status = edit.fields;
    let mut clear = json!({});
    for key in TARGETS {
        if let Some(value) = status.as_object_mut().and_then(|v| v.remove(key)) {
            clear[key] = value;
        }
    }
    status["status"] = body["status"].clone();
    if let Some(map) = status.as_object_mut() {
        map.remove("runner_selection");
        map.remove("redeliver");
    }
    let mut request =
        completion::Request::parse_patch(&status)?.ok_or_else(invalid_schedule_edit)?;
    request.assignment = assignment.map(|mut input| {
        input.preserve_status = true;
        input
    });
    for key in TARGETS {
        if clear.get(key).is_some() {
            request.extra[key] = Value::Null;
        }
    }
    Ok(request)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn combined(
    scan: &Arc<QueueScan>,
    automation: &AutomationGateway,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: UserRow,
    version: i64,
    body: &Value,
    initial: Item,
) -> Result<LoopItemResponse, FastApiError> {
    if body.get("status").is_some() {
        let request = status_request(body)?;
        return Box::pin(completion::complete(
            scan,
            automation,
            user_reader,
            id,
            &actor,
            request,
            initial,
        ))
        .await;
    }
    let (assignment, edit) = split(body)?;
    if let Some(input) = assignment {
        let (access, effects, event) = run(
            &scan.queue.mysql,
            async |tx| {
                general_edit_on(
                    tx,
                    &scan.queue,
                    user_reader,
                    &actor,
                    version,
                    &edit,
                    initial,
                    Some(&input),
                )
                .await
            },
            FastApiError::internal,
        )
        .await?;
        if let Some(id) = event {
            completion::tags::dispatch(automation, &id).await;
        }
        let saved = SavedAssignment {
            access,
            actor,
            effects: effects.ok_or_else(FastApiError::internal)?,
        };
        finish_assignment(scan, user_reader, id, saved, true).await
    } else {
        let previous = initial.entity.assignee_user_id;
        let result =
            general_edit(automation, user_reader, id, &actor, version, edit, initial).await?;
        if result.assignee_user_id != previous {
            push::assignments_changed(
                scan.queue.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                [previous, result.assignee_user_id],
            )
            .await;
        }
        Ok(result)
    }
}

pub(in crate::issue_assignment) async fn clear(
    tx: &mut Tx,
    item: &mut Item,
    actor: i32,
    body: &Value,
    schema: &LoopNodeSchema,
    updates: &mut Vec<String>,
) -> Result<bool, FastApiError> {
    if !TARGETS.iter().any(|key| body.get(*key).is_some()) {
        return Ok(false);
    }
    if body.get("assignee_group_id").is_some() {
        item.metadata["collaboration_group"] = Value::Null;
        if let Some(map) = item.metadata.as_object_mut() {
            map.remove("collaboration_group_assignment_key");
        }
    } else if let Some(map) = item.metadata.as_object_mut() {
        map.remove("collaboration_group");
    }
    if body.get("assignee_user_id").is_some() {
        let issue = store::locked(tx, "task", &item.entity.id)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        assignments::clear_human_assignment(tx, &issue, actor.into())
            .await
            .map_err(assignment_write_error)?;
        updates.push(format!(
            "assignee_user_id={}",
            schema.unset("assignee_user_id", "0")
        ));
    }
    if body.get("assignee_agent_id").is_some() {
        updates.push("assignee_agent_id=''".into());
    }
    if body.get("assignee_team_id").is_some() {
        updates.push(format!(
            "assignee_team_id={}",
            schema.unset("assignee_team_id", "0")
        ));
    }
    history(&mut item.metadata, actor, None, None, None).await?;
    Ok(true)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(in crate::issue_assignment) async fn apply(
    tx: &mut Tx,
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    actor: &UserRow,
    item: &Item,
    access: &ItemReadAccess,
    input: &AssignmentInput,
    updates: Vec<String>,
) -> Result<Effects, FastApiError> {
    if input.assignee_type != AssigneeType::User && !access.can_execute() {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let id = &item.entity.id;
    // The Issue lock and version were verified by general_edit_on. Assignment
    // writes the single version increment and sees the new content in this transaction.
    if !updates.is_empty() {
        tx.execute(
            format!(
                "UPDATE loop_items SET {} WHERE id=? AND resource_type='task' AND version=?",
                updates.join(", ")
            ),
            (id.as_str(), item.entity.version),
        )
        .await
        .map_err(assignment_write_error)?;
    }
    let current = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    if current.entity.version != input.version {
        return Err(repository::conflict());
    }
    let scope = Scope {
        project: &current.entity.cloud_project_id,
        issue: id,
        actor: actor.id,
    };
    if input.assignee_type == AssigneeType::User {
        assign_human(
            tx,
            &scope,
            &current,
            actor,
            access,
            input,
            AssignmentWrite::Direct(None),
            None,
        )
        .await
        .map_err(assignment_write_error)?
    } else {
        Box::pin(runner::assign(
            tx,
            lookup,
            erp,
            &scope,
            &current,
            input,
            AssignmentWrite::Direct(None),
            false,
            None,
        ))
        .await
        .map_err(assignment_write_error)?
    }
}

#[test]
fn combined_edits_retain_the_payload_and_explicit_unassignment() {
    let (assignment, edit) =
        split(&json!({"version":2,"title":"new","assignee_user_id":9,"tags":["x"]})).unwrap();
    assert_eq!(assignment.unwrap().assignee_id, "9");
    assert_eq!(edit.fields["title"], "new");
    assert_eq!(edit.fields["tags"], json!(["x"]));
    let (assignment, edit) =
        split(&json!({"version":2,"assignee_group_id":null,"description":"body"})).unwrap();
    assert!(assignment.is_none());
    assert_eq!(edit.fields.get("assignee_group_id"), Some(&Value::Null));
    assert_eq!(edit.description.as_deref(), Some("body"));
}

#[test]
fn explicit_status_wins_over_automatic_robot_start() {
    let request=status_request(&json!({"version":3,"status":"pending","title":"kept","assignee_group_id":"g","redeliver":false})).unwrap();
    assert_eq!(request.extra["title"], "kept");
    let input = request.assignment.unwrap();
    assert_eq!(input.assignee_id, "g");
    assert!(input.preserve_status);
    let cleared =
        status_request(&json!({"version":3,"status":"completed","assignee_group_id":null}))
            .unwrap();
    assert!(cleared.assignment.is_none());
    assert_eq!(cleared.extra.get("assignee_group_id"), Some(&Value::Null));
}
