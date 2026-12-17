//! One-time adoption of the current sources from a timestamp-based local binding.
use super::*;

pub(super) fn begin(
    connection: &Connection,
    project: &str,
    start: i64,
    state: &mut Value,
) -> Result<(), TaskRuntimeError> {
    let watermark = project_coordination_source::watermark(connection, project)?;
    let context = state["id"]
        .as_str()
        .ok_or_else(|| invalid("Missing project context"))?
        .to_owned();
    connection.execute(
        "INSERT INTO project_router_legacy_seen(context_id,event_id)
         SELECT ?1,key FROM json_each(?2) WHERE key IS NOT NULL",
        params![context, state["known"].take().to_string()],
    )?;
    for event in state["events"].as_array_mut().into_iter().flatten() {
        set_legacy_entity(event)?;
    }
    state["sourceCursor"] = json!(start);
    state["legacyFeedBarrier"] = json!(watermark);
    state["legacyBackfill"] = json!({"afterIssue":""});
    // Preserve every pending version and receipt independently of the current source entity.
    store_touched_rows(connection, state)
}

fn set_legacy_entity(event: &mut Value) -> Result<(), TaskRuntimeError> {
    let id = event["id"]
        .as_str()
        .ok_or_else(|| invalid("Missing legacy event identity"))?;
    event["sourceEntity"] = json!(format!("legacy:{id}"));
    Ok(())
}

pub(super) fn page(
    connection: &Connection,
    project: &str,
    start: i64,
    state: &mut Value,
    item_view: impl Fn(&LoopItem) -> Value,
    make_event: impl Fn(
        Option<i64>,
        &Value,
        Option<&LocalComment>,
    ) -> Result<Option<Value>, TaskRuntimeError>,
) -> Result<bool, TaskRuntimeError> {
    let cutoff = state["target"]["binding"]["sourceCutoff"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .ok_or_else(|| invalid("Project source cutoff is unavailable"))?;
    let context = state["id"]
        .as_str()
        .ok_or_else(|| invalid("Missing project context"))?
        .to_owned();
    let (next, sources) = source_page(connection, project, &state["legacyBackfill"])?;
    for (kind, issue, entity) in sources {
        if changed_after(connection, project, kind, &entity, start)? {
            continue;
        }
        let Some(item) = current_issue(connection, project, &issue)? else {
            continue;
        };
        let comment = if kind == "comment" {
            let Some(comment) = current_comment(connection, project, &issue, &entity)? else {
                continue;
            };
            Some(comment)
        } else {
            None
        };
        let Some(mut event) = make_event(None, &item_view(&item), comment.as_ref())? else {
            continue;
        };
        if !eligible(connection, &context, &event, cutoff)? {
            continue;
        }
        set_legacy_entity(&mut event)?;
        event["status"] = json!("pending");
        save_pending(connection, &context, &event)?;
        if let Some(questions) = state["questions"].as_object_mut() {
            questions.remove(&issue);
        }
    }
    let more = !next.is_null();
    state["legacyBackfill"] = next;
    Ok(more)
}

type SourceKey = (&'static str, String, String);

fn source_page(
    connection: &Connection,
    project: &str,
    after: &Value,
) -> Result<(Value, Vec<SourceKey>), TaskRuntimeError> {
    if let Some(id) = after["afterIssue"].as_str() {
        let mut query = connection.prepare_cached(
            "SELECT id FROM loop_items WHERE cloud_project_id=?1 AND id>?2
             AND resource_type='task' AND deleted_at IS NULL ORDER BY id LIMIT ?3",
        )?;
        let mut next = json!({"afterComment":0});
        let rows = query.query_map(params![project, id, PAGE_SIZE], |row| {
            row.get::<_, String>(0)
        })?;
        let keys = rows
            .map(|row| {
                let id = row?;
                Ok(("issue", id.clone(), id))
            })
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        if keys.len() == PAGE_SIZE {
            next = json!({"afterIssue":keys.last().unwrap().1});
        }
        return Ok((next, keys));
    }
    let id = after["afterComment"]
        .as_i64()
        .ok_or_else(|| invalid("Missing legacy comment cursor"))?;
    let mut query = connection.prepare_cached(
        "SELECT id,task_id,message_id FROM loop_item_comments WHERE project_id=?1 AND id>?2
         AND deleted_at IS NULL AND sequence_number > 0 ORDER BY id LIMIT ?3",
    )?;
    let mut last = id;
    let rows = query.query_map(params![project, id, PAGE_SIZE], |row| {
        last = row.get(0)?;
        Ok(("comment", row.get(1)?, row.get(2)?))
    })?;
    let keys = rows.collect::<Result<Vec<_>, _>>()?;
    let next = if keys.len() == PAGE_SIZE {
        json!({"afterComment":last})
    } else {
        Value::Null
    };
    Ok((next, keys))
}

fn changed_after(
    connection: &Connection,
    project: &str,
    kind: &str,
    entity: &str,
    watermark: i64,
) -> Result<bool, rusqlite::Error> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_coordination_changes
         WHERE project_id=?1 AND kind=?2 AND entity_id=?3 AND seq>?4)",
        params![project, kind, entity, watermark],
        |row| row.get(0),
    )
}

fn eligible(
    connection: &Connection,
    context: &str,
    event: &Value,
    cutoff: DateTime<chrono::FixedOffset>,
) -> Result<bool, TaskRuntimeError> {
    let received = event["receivedAt"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .ok_or_else(|| invalid("Project source event has no receive time"))?;
    if received < cutoff {
        return Ok(false);
    }
    Ok(!seen(connection, context, event)?)
}

pub(super) fn seen(
    connection: &Connection,
    context: &str,
    event: &Value,
) -> Result<bool, rusqlite::Error> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_router_legacy_seen WHERE context_id=?1 AND event_id=?2)",
        params![context, event["id"].as_str()],
        |row| row.get::<_, bool>(0),
    )
}

pub(super) fn clear_seen_page(
    connection: &Connection,
    context: &str,
    state: &mut Value,
) -> Result<(), rusqlite::Error> {
    let deleted = connection.execute(
        "DELETE FROM project_router_legacy_seen WHERE context_id=?1 AND event_id IN (
            SELECT event_id FROM project_router_legacy_seen WHERE context_id=?1 LIMIT ?2
         )",
        params![context, PAGE_SIZE],
    )?;
    state["legacyCleanup"] = json!(deleted == PAGE_SIZE);
    if deleted == PAGE_SIZE {
        state["sourceMore"] = json!(true);
    }
    Ok(())
}
