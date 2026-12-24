//! Bounded source intake for local project coordination.
use super::*;
use crate::task_runtime::model::LocalComment;

#[path = "project_router_legacy.rs"]
mod legacy;

const PAGE_SIZE: usize = 100;

fn cursor(state: &Value) -> Option<i64> {
    state["sourceCursor"].as_i64()
}

pub(super) fn receipt(
    connection: &Connection,
    state: &Value,
    snapshot: &str,
) -> Result<Option<Value>, TaskRuntimeError> {
    if cursor(state).is_none() {
        return Ok(state["receipts"].get(snapshot).cloned());
    }
    connection
        .query_row(
            "SELECT receipt FROM project_router_receipts WHERE context_id=?1 AND snapshot_id=?2",
            params![state["id"].as_str(), snapshot],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(parse)
        .transpose()
}

pub(super) fn parse(value: String) -> Result<Value, TaskRuntimeError> {
    serde_json::from_str(&value).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
}

pub(super) fn load_touched_rows(
    connection: &Connection,
    state: &mut Value,
    selected: &Value,
    key: &str,
) -> Result<(), TaskRuntimeError> {
    if cursor(state).is_none() {
        return Ok(());
    }
    let mut query = connection.prepare_cached(
        "SELECT payload FROM project_router_pending WHERE context_id=?1 AND event_id=?2",
    )?;
    let mut events = Vec::new();
    for value in selected.as_array().into_iter().flatten() {
        let event_id = if key.is_empty() { value } else { &value[key] };
        let row = query
            .query_row(params![state["id"].as_str(), event_id.as_str()], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        if let Some(row) = row {
            events.push(parse(row)?);
        }
    }
    state["events"] = json!(events);
    Ok(())
}

pub(super) fn store_touched_rows(
    connection: &Connection,
    state: &mut Value,
) -> Result<(), TaskRuntimeError> {
    if cursor(state).is_none() {
        return Ok(());
    }
    let context = state["id"]
        .as_str()
        .ok_or_else(|| invalid("Missing project context"))?
        .to_owned();
    for event in state["events"].take().as_array().into_iter().flatten() {
        if event["status"] == "handled" {
            connection.execute(
                "DELETE FROM project_router_pending WHERE context_id=?1 AND event_id=?2",
                params![context, event["id"].as_str()],
            )?;
        } else {
            save_pending(connection, &context, event)?;
        }
    }
    state["events"] = json!([]);
    for (id, value) in state["receipts"].take().as_object().into_iter().flatten() {
        connection.execute(
            "INSERT INTO project_router_receipts VALUES(?1,?2,?3)",
            params![context, id, value.to_string()],
        )?;
    }
    state["receipts"] = json!({});
    Ok(())
}

pub(super) fn save_pending(
    connection: &Connection,
    context: &str,
    event: &Value,
) -> Result<(), TaskRuntimeError> {
    let due = event["notBefore"]
        .as_str()
        .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
        .map_or(0, |time| time.timestamp_millis());
    connection.execute(
        "INSERT INTO project_router_pending (context_id,event_id,source_entity,due,payload)
         VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(context_id,source_entity) DO UPDATE SET
            event_id=excluded.event_id,due=excluded.due,payload=excluded.payload",
        params![
            context,
            event["id"].as_str(),
            event["sourceEntity"].as_str(),
            due,
            event.to_string()
        ],
    )?;
    Ok(())
}

pub(super) fn drop_entity(
    connection: &Connection,
    context: &str,
    entity: &str,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "DELETE FROM project_router_pending WHERE context_id=?1 AND source_entity=?2",
        params![context, entity],
    )?;
    Ok(())
}

pub(super) fn current_issue(
    connection: &Connection,
    project: &str,
    id: &str,
) -> Result<Option<LoopItem>, TaskRuntimeError> {
    let Some(item) = projections::get_item_fields(connection, id, "task")?
        .filter(|item| item.cloud_project_id.as_deref() == Some(project))
    else {
        return Ok(None);
    };
    Ok(Some(attach_execution(
        item,
        latest_execution(connection, id)?,
    )))
}

fn current_comment(
    connection: &Connection,
    project: &str,
    issue: &str,
    id: &str,
) -> Result<Option<LocalComment>, TaskRuntimeError> {
    match comment_row(connection, id) {
        Ok(comment) => {
            Ok((comment.project_id == project && comment.task_id == issue).then_some(comment))
        }
        Err(TaskRuntimeError::Database(rusqlite::Error::QueryReturnedNoRows)) => Ok(None),
        Err(error) => Err(error),
    }
}

impl LocalTaskStore {
    pub fn project_router_local_issue_exists(
        &self,
        project: &str,
        issue: &str,
    ) -> Result<bool, TaskRuntimeError> {
        let connection = self.connection()?;
        Ok(projections::get_item_fields(&connection, issue, "task")?
            .is_some_and(|item| item.cloud_project_id.as_deref() == Some(project)))
    }

    pub fn validate_project_router_feed_events(
        &self,
        target: &Value,
        events: &Value,
        item_view: impl Fn(&LoopItem) -> Value,
        comment_view: impl Fn(&LocalComment) -> Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction()?;
        let project_id = target["projectId"]
            .as_str()
            .ok_or_else(|| invalid("Missing project"))?;
        let group_id = target["groupId"]
            .as_str()
            .ok_or_else(|| invalid("Missing group"))?;
        project_coordination_source::validate_binding(
            &tx,
            project_id,
            group_id,
            &target["binding"],
        )?;
        for event in events
            .as_array()
            .ok_or_else(|| invalid("Missing project events"))?
        {
            let id = event["issueId"]
                .as_str()
                .ok_or_else(|| invalid("Missing Issue identity"))?;
            let issue =
                current_issue(&tx, project_id, id)?.ok_or(TaskRuntimeError::VersionConflict)?;
            if item_view(&issue) != event["issue"] {
                return Err(TaskRuntimeError::VersionConflict);
            }
            if let Some(comment_id) = event["comment"]["id"].as_str() {
                let comment = current_comment(&tx, project_id, id, comment_id)?
                    .ok_or(TaskRuntimeError::VersionConflict)?;
                if comment_view(&comment) != event["comment"] {
                    return Err(TaskRuntimeError::VersionConflict);
                }
            }
        }
        Ok(())
    }

    pub fn project_router_feed_snapshot(
        &self,
        target: &Value,
        project: &Value,
        group: &Value,
        item_view: impl Fn(&LoopItem) -> Value,
        comment_view: impl Fn(&LocalComment) -> Value,
        make_event: impl Fn(
            Option<i64>,
            &Value,
            Option<&LocalComment>,
        ) -> Result<Option<Value>, TaskRuntimeError>,
    ) -> Result<Value, TaskRuntimeError> {
        check_target(target)?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"].is_object() || !state["error"].is_null() {
            return Ok(json!({"skip":true}));
        }
        let project_id = target["projectId"].as_str().unwrap();
        let group_id = target["groupId"].as_str().unwrap();
        let context = context_id(target);
        let start = project_coordination_source::validate_binding(
            &tx,
            project_id,
            group_id,
            &target["binding"],
        )?;
        if cursor(&state).is_none()
            && (target["binding"].get("sourceStartSeq").is_none()
                || state["known"]
                    .as_object()
                    .is_some_and(|known| !known.is_empty()))
        {
            legacy::begin(&tx, project_id, start, &mut state)?;
        }
        let historical_more = state["legacyBackfill"].is_object()
            && legacy::page(&tx, project_id, start, &mut state, &item_view, &make_event)?;
        let after = cursor(&state).unwrap_or(start).max(start);
        let changes = project_coordination_source::read_changes_after(&tx, project_id, after)?;
        state["sourceCursor"] = json!(changes.last().map_or(after, |change| change.sequence));
        let mut views = HashMap::new();
        let backlog_more =
            planning::collect_local(&tx, &mut state, project_id, start, &item_view, &mut views)?;
        let live_more = changes.len() == PAGE_SIZE;
        state["sourceMore"] = json!(historical_more || live_more || backlog_more);
        let legacy_barrier = state["legacyFeedBarrier"].as_i64();
        for change in changes {
            let entity = Self::coordination_event_version(&json!([change.kind, change.entity_id]));
            let Some(item) = current_issue(&tx, project_id, &change.issue_id)? else {
                drop_entity(&tx, &context, &entity)?;
                if let Some(active) = state["activeWork"].as_object_mut() {
                    active.remove(&change.issue_id);
                }
                if let Some(questions) = state["questions"].as_object_mut() {
                    questions.remove(&change.issue_id);
                }
                continue;
            };
            let comment = if change.kind == "comment" {
                let Some(comment) =
                    current_comment(&tx, project_id, &change.issue_id, &change.entity_id)?
                else {
                    drop_entity(&tx, &context, &entity)?;
                    continue;
                };
                Some(comment)
            } else {
                None
            };
            let view = item_view(&item);
            planning::observe(&mut state, &view);
            views.insert(change.issue_id.clone(), view.clone());
            if let Some(mut event) = make_event(Some(change.sequence), &view, comment.as_ref())? {
                if legacy_barrier.is_some_and(|end| change.sequence <= end) {
                    let previous = make_event(None, &view, comment.as_ref())?;
                    if let Some(previous) = previous {
                        if legacy::seen(&tx, &context, &previous)? {
                            continue;
                        }
                    }
                }
                if let Some(questions) = state["questions"].as_object_mut() {
                    questions.remove(&change.issue_id);
                }
                event["sourceEntity"] = json!(entity);
                event["status"] = json!("pending");
                save_pending(&tx, &context, &event)?;
            } else {
                drop_entity(&tx, &context, &entity)?;
            }
        }
        if !historical_more
            && legacy_barrier
                .is_some_and(|end| cursor(&state).is_some_and(|after| after >= end) || !live_more)
        {
            state["legacyFeedBarrier"] = Value::Null;
            state["legacyCleanup"] = json!(true);
        }
        if state["legacyCleanup"] == true {
            legacy::clear_seen_page(&tx, &context, &mut state)?;
        }
        let mut pending = Vec::new();
        let mut issues = std::collections::BTreeMap::new();
        let mut stale = Vec::new();
        {
            let mut query = tx.prepare_cached(
                "SELECT payload FROM project_router_pending WHERE context_id=?1 ORDER BY due,event_id LIMIT ?2",
            )?;
            let rows =
                query.query_map(params![context, PAGE_SIZE], |row| row.get::<_, String>(0))?;
            for row in rows {
                let mut event = parse(row?)?;
                let issue = event["issueId"]
                    .as_str()
                    .ok_or_else(|| invalid("Missing pending Issue"))?
                    .to_owned();
                let view = match views.get(&issue) {
                    Some(view) => view.clone(),
                    None => {
                        let Some(item) = current_issue(&tx, project_id, &issue)? else {
                            stale.push(event["sourceEntity"].clone());
                            continue;
                        };
                        item_view(&item)
                    }
                };
                event["issue"] = view.clone();
                event["binding"] = view["binding"].clone();
                if let Some(id) = event["comment"]["id"].as_str() {
                    let visible = current_comment(&tx, project_id, &issue, id)?
                        .filter(|_| view["binding"].is_null());
                    let Some(comment) = visible else {
                        stale.push(event["sourceEntity"].clone());
                        continue;
                    };
                    event["comment"] = comment_view(&comment);
                }
                issues.insert(issue, view);
                pending.push(event);
            }
        }
        let skipped_stale = !stale.is_empty();
        for entity in stale {
            drop_entity(
                &tx,
                &context,
                entity
                    .as_str()
                    .ok_or_else(|| invalid("Missing source entity"))?,
            )?;
        }
        if skipped_stale {
            state["sourceMore"] = json!(true);
        }
        let source = json!({"project":project,"group":group,"issues":issues.into_values().collect::<Vec<_>>()});
        let result = build_snapshot(target, &source, &mut state, pending);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(result)
    }
}
