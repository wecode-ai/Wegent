//! Planning inputs have their own identity and never rewind the live event cursor.
use super::*;
use wegent_protocol::initiative::{InitiativeMode, InitiativePolicy};

pub(super) fn policy(target: &Value) -> Option<InitiativePolicy> {
    InitiativePolicy::parse(&target["binding"]["initiative"])
        .ok()
        .filter(|policy| policy.mode != InitiativeMode::Reactive)
}

fn tracking_head(tx: &Connection, anchor: &str) -> Result<Option<String>, TaskRuntimeError> {
    Ok(tx.query_row(
        "SELECT receipt FROM project_router_receipts WHERE context_id=?1 AND snapshot_id='tracking'",
        [format!("tracking:{anchor}")], |row| row.get(0)
    ).optional()?)
}

// One indexed pointer per uninterrupted ownership period. An offline device
// may miss multiple edits. Never inherit snapshots, batches or their authority.
pub(super) fn inherit_work(tx: &Connection, state: &mut Value) -> Result<(), TaskRuntimeError> {
    let target = &state["target"];
    if target["binding"].get("trackingGeneration").is_none() {
        return Ok(());
    }
    let anchor = tracking_context_id(target);
    let latest = tracking_head(tx, &anchor)?;
    if let Some(mut previous) = get_item_from(tx, latest.as_ref().unwrap_or(&anchor), KIND)? {
        for key in ["activeWork", "outcomes"] {
            state[key] = previous.metadata[key].take();
        }
    }
    tx.execute(
        "INSERT INTO project_router_receipts(context_id,snapshot_id,receipt) VALUES(?1,'tracking',?2)
         ON CONFLICT(context_id,snapshot_id) DO UPDATE SET receipt=excluded.receipt",
        params![format!("tracking:{anchor}"), state["id"].as_str()],
    )?;
    Ok(())
}

// The dispatch belongs to its original batch, but a policy edit can move
// work tracking while the command is being admitted.
pub(super) fn track_dispatch(
    tx: &Connection,
    state: &mut Value,
    issue: &str,
    result: &Value,
) -> Result<(), TaskRuntimeError> {
    // A reactive dispatch can still be running when this owner enables planning.
    let anchor = tracking_context_id(&state["target"]);
    if let Some(id) = tracking_head(tx, &anchor)?.filter(|id| state["id"] != id.as_str()) {
        let mut current = get_item_from(tx, &id, KIND)?
            .ok_or(TaskRuntimeError::VersionConflict)?
            .metadata;
        record_work(&mut current, issue, result);
        return save_on(tx, &mut current);
    }
    record_work(state, issue, result);
    Ok(())
}

fn record_work(state: &mut Value, issue: &str, result: &Value) {
    if state["nextReviewAt"].is_null() {
        if let Some(policy) = policy(&state["target"]) {
            let interval =
                chrono::Duration::minutes(i64::from(policy.review_interval_minutes.get()));
            state["nextReviewAt"] = json!((Utc::now() + interval).to_rfc3339());
        }
    }
    // Recovered commands can already be terminal when their first receipt arrives.
    state["activeWork"][issue] = json!({"startedAt":now()});
    observe(
        state,
        &json!({"id":issue,"executionState":result["execution"]["status"]}),
    );
}

pub(super) fn forget_issue(state: &mut Value, id: &str) {
    for key in ["activeWork", "outcomes", "questions"] {
        if let Some(map) = state[key].as_object_mut() {
            map.remove(id);
        }
    }
    if state["lastReview"]["issueId"] == id {
        state["lastReview"] = Value::Null;
    }
}

pub(super) fn candidate(target: &Value, issue: &Value) -> Option<Value> {
    let id = issue["id"].as_str()?;
    if !issue["binding"].is_null() || issue["status"] == "completed" {
        return None;
    }
    let identity = LocalTaskStore::coordination_event_version(&json!([
        context_id(target),
        "backlog",
        id,
        issue["version"]
    ]));
    Some(json!({
        "id":identity,"kind":"planning_candidate","sourceKey":"backlog",
        "sourceEntity":LocalTaskStore::coordination_event_version(&json!(["issue",id])),
        "issueId":id,"issue":issue,"receivedAt":now(),"processingMode":"immediate",
        "status":"pending","binding":null
    }))
}

pub(super) fn collect_local(
    tx: &Connection,
    state: &mut Value,
    project: &str,
    start: i64,
    view: impl Fn(&LoopItem) -> Value,
    views: &mut HashMap<String, Value>,
) -> Result<bool, TaskRuntimeError> {
    if state["bootstrapDone"] == true
        || !policy(&state["target"]).is_some_and(|p| p.include_existing_issues)
    {
        return Ok(false);
    }
    const LIMIT: usize = 20;
    let mut query = tx.prepare_cached(
        "SELECT id, EXISTS(SELECT 1 FROM project_coordination_changes c
         WHERE c.project_id=?1 AND c.kind='issue' AND c.entity_id=i.id AND c.seq>?4)
         FROM loop_items i WHERE cloud_project_id=?1 AND id>?2
         AND resource_type='task' AND deleted_at IS NULL ORDER BY id LIMIT ?3",
    )?;
    let rows = query.query_map(
        params![
            project,
            state["bootstrapCursor"].as_str().unwrap_or_default(),
            LIMIT,
            start
        ],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
    )?;
    let mut count = 0;
    let context = context_id(&state["target"]);
    for row in rows {
        let (id, changed) = row?;
        count += 1;
        state["bootstrapCursor"] = json!(id);
        // A newer live change always owns this Issue, even if it is still in the silent window.
        if changed || state["questions"].get(&id).is_some() {
            continue;
        }
        let Some(issue) = feed::current_issue(tx, project, &id)? else {
            continue;
        };
        let item = view(&issue);
        if let Some(event) = candidate(&state["target"], &item) {
            feed::save_pending(tx, &context, &event)?;
            views.insert(id, item);
        }
    }
    state["bootstrapDone"] = json!(count < LIMIT);
    Ok(count == LIMIT)
}

pub(super) fn review(state: &mut Value, source: &Value, pending: &[Value]) -> Value {
    let refreshed = state
        .as_object_mut()
        .and_then(|map| map.remove("cloudReviewIds"));
    let Some(policy) = policy(&state["target"]) else {
        // Reactive coordination tracks in-flight capacity but never queues reviews.
        state["outcomes"] = Value::Null;
        return Value::Null;
    };
    // Only expose work authorized on this page. Capacity still uses every
    // active assignment, and other outcomes stay queued for their own review.
    let visible = |rows: &Value| {
        let Some(ids) = refreshed.as_ref().and_then(Value::as_array) else {
            return rows.clone();
        };
        let mut page = Value::Null;
        for id in ids.iter().filter_map(Value::as_str) {
            if let Some(row) = rows.get(id) {
                page[id] = row.clone();
            }
        }
        page
    };
    let outcomes = visible(&state["outcomes"]);
    let project = &source["project"];
    let group = &source["group"];
    let goal = project["description"].as_str().unwrap_or_default().trim();
    let version = LocalTaskStore::coordination_event_version(&json!([
        goal,
        group["description"],
        group["instructions"]
    ]));
    let changed = !goal.is_empty() && state["lastGoalVersion"] != version;
    let due = state["nextReviewAt"]
        .as_str()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .is_none_or(|at| at <= Utc::now());
    let tracking = state["activeWork"]
        .as_object()
        .is_some_and(|rows| !rows.is_empty());
    if due || (goal.is_empty() && !tracking) {
        // A blocked review must not leave an expired wake deadline in discovery.
        // The normal feed window or the next pending event will revisit it.
        state["nextReviewAt"] = Value::Null;
    }
    let reason = if pending
        .iter()
        .any(|event| event["kind"] == "planning_candidate" && event["notBefore"].is_null())
    {
        "backlog"
    } else if outcomes.as_object().is_some_and(|rows| !rows.is_empty()) {
        "work_completed"
    } else if (goal.is_empty() && !tracking)
        || state["sourceMore"] == true
        || (!pending.is_empty() && (!due || state["lastReviewAt"].is_null()))
    {
        return Value::Null;
    } else if changed {
        "goal_changed"
    } else if due || state["force"] == true {
        "review_due"
    } else {
        return Value::Null;
    };
    json!({"id":Uuid::new_v4().to_string(),"reason":reason,"goalVersion":version,
        "policy":policy,"previous":state["lastReview"],"outcomes":outcomes,"activeWork":visible(&state["activeWork"]),"now":now()})
}

pub(super) fn record_review(
    state: &mut Value,
    batch: &Value,
    output: &Value,
) -> Result<(), TaskRuntimeError> {
    let planning = &batch["planning"];
    if planning.is_null() {
        if !output["review"].is_null() {
            return Err(invalid("No project review was requested"));
        }
        return Ok(());
    }
    let policy = policy(&state["target"]).ok_or_else(|| invalid("Project planning is disabled"))?;
    let review = &output["review"];
    let kind = review["kind"]
        .as_str()
        .ok_or_else(|| invalid("Missing project review"))?;
    let summary = review["reason"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 2000)
        .ok_or_else(|| invalid("Missing review rationale"))?;
    let mut result = json!({"kind":kind,"reason":summary});
    match kind {
        "propose_issue" | "create_issue" | "request_acceptance" => {
            for (key, limit) in [("title", 200), ("description", 4000), ("acceptance", 2000)] {
                let text = review[key]
                    .as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= limit)
                    .ok_or_else(|| invalid("Incomplete project proposal"))?;
                result[key] = json!(text.trim());
            }
            if kind == "create_issue" {
                if policy.mode != InitiativeMode::Autonomous || !policy.allow_create_issue {
                    return Err(invalid("Autonomous Issue creation is disabled"));
                }
                let key = LocalTaskStore::coordination_event_version(&json!([
                    state["target"]["projectId"],
                    state["target"]["groupId"],
                    result["title"].as_str().unwrap().to_lowercase()
                ]));
                result["requestId"] = json!(key);
                state["batch"]["creation"] = result.clone();
            }
        }
        "schedule_review" | "idle" => {}
        _ => return Err(invalid("Invalid project review action")),
    }
    let current = Utc::now();
    let next = current + chrono::Duration::minutes(i64::from(policy.review_interval_minutes.get()));
    let next = if kind == "schedule_review" {
        review["at"]
            .as_str()
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.with_timezone(&Utc))
            .filter(|at| *at > current)
            .ok_or_else(|| invalid("Review must be scheduled in the future"))?
    } else {
        next
    };
    state["lastGoalVersion"] = planning["goalVersion"].clone();
    state["lastReviewAt"] = json!(current.to_rfc3339());
    state["nextReviewAt"] = json!(next.to_rfc3339());
    if let Some(outcomes) = state["outcomes"].as_object_mut() {
        if let Some(reviewed) = planning["outcomes"].as_object() {
            for id in reviewed.keys() {
                outcomes.remove(id);
            }
        }
        if outcomes.is_empty() {
            state["outcomes"] = Value::Null;
        }
    }
    state["lastReview"] = result;
    Ok(())
}

/// Execution changes arrive on the same feed as Issue edits. Never acquire
/// ownership of a task simply because we saw a transition.
pub(super) fn observe(state: &mut Value, issue: &Value) {
    let Some(id) = issue["id"].as_str() else {
        return;
    };
    let Some(active) = state["activeWork"].as_object_mut() else {
        return;
    };
    let Some(work) = active.get_mut(id) else {
        return;
    };
    let status = issue["executionState"].as_str().unwrap_or_default();
    if issue["status"] == "completed"
        || matches!(status, "completed" | "succeeded" | "failed" | "cancelled")
    {
        active.remove(id);
        if status != "cancelled" && issue["status"] != "completed" {
            state["outcomes"][id] = json!({"issueId":id,"title":issue["title"],"status":issue["status"],"executionState":status});
        }
    } else {
        work["status"] = json!(status);
        work["title"] = issue["title"].clone();
    }
}

pub(super) fn capacity(state: &Value) -> Option<usize> {
    let policy = policy(&state["target"])?;
    let used = state["activeWork"].as_object().map_or(0, |rows| rows.len());
    Some(usize::from(policy.max_concurrent_work.get()).saturating_sub(used))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Value {
        json!({
            "target":{"binding":{"initiative":{"mode":"autonomous","includeExistingIssues":true,
                "reviewIntervalMinutes":240,"allowCreateIssue":false,"maxConcurrentWork":1}}},
            "nextReviewAt":"2020-01-01T00:00:00Z"
        })
    }

    #[test]
    fn policy_changes_carry_only_work_across_missed_edits() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("project.sqlite")).unwrap();
        let mut target = json!({"projectStore":"local","projectId":"a","groupId":"g","userId":7,"deviceId":"d",
            "binding":{"userId":7,"deviceId":"d","enabled":true,"generation":"first"}});
        store.register_project_router_target(&target).unwrap();
        {
            let tx = store.connection().unwrap();
            let mut previous = read_on(&tx, &target).unwrap();
            previous["activeWork"]["open"] = json!({"status":"running"});
            previous["outcomes"]["done"] = json!({"title":"Result"});
            previous["batch"] = json!({"status":"dispatching"});
            save_on(&tx, &mut previous).unwrap();
        }
        target["binding"]["trackingGeneration"] = json!("first");
        for revision in ["second", "fourth"] {
            target["binding"]["generation"] = json!(revision);
            store.register_project_router_target(&target).unwrap();
            let mut current = store.project_router_state(&target).unwrap();
            assert!(current["batch"].is_null());
            assert_eq!(current["activeWork"]["open"]["status"], "running");
            assert_eq!(current["outcomes"]["done"]["title"], "Result");
            if revision == "second" {
                current["outcomes"]["another"] = json!({"title":"Later"});
                save_on(&store.connection().unwrap(), &mut current).unwrap();
            } else {
                assert_eq!(current["outcomes"]["another"]["title"], "Later");
            }
        }
    }

    #[test]
    fn late_receipt_uses_current_capacity_without_reviving_finished_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("project.sqlite")).unwrap();
        let mut target = json!({"projectStore":"local","projectId":"a","groupId":"g","userId":7,"deviceId":"d",
            "binding":{"userId":7,"deviceId":"d","enabled":true,"generation":"first",
                "initiative":state()["target"]["binding"]["initiative"]}});
        store.register_project_router_target(&target).unwrap();
        let original = target.clone();
        {
            let tx = store.connection().unwrap();
            let mut dispatch = read_on(&tx, &original).unwrap();
            dispatch["batch"] = json!({"id":"batch","status":"dispatching","effects":[
                {"commandId":"send","issueId":"work","status":"pending","eventIds":[]}
            ]});
            save_on(&tx, &mut dispatch).unwrap();
        }
        let receipt = json!({"accepted":true,"execution":{"status":"queued"}});
        target["binding"]["trackingGeneration"] = json!("first");
        target["binding"]["generation"] = json!("second");
        target["binding"]["initiative"]["reviewIntervalMinutes"] = json!(60);
        store.register_project_router_target(&target).unwrap();
        let record = || {
            store
                .record_project_router_effect(&original, "batch", "send", &receipt)
                .unwrap()
        };
        record();
        let mut current = store.project_router_state(&target).unwrap();
        assert_eq!(capacity(&current), Some(0));
        assert!(current["batch"].is_null());
        assert_eq!(current["activeWork"]["work"]["status"], "queued");
        observe(
            &mut current,
            &json!({"id":"work","executionState":"succeeded"}),
        );
        save_on(&store.connection().unwrap(), &mut current).unwrap();
        record();
        let finished = store.project_router_state(&target).unwrap();
        assert_eq!(capacity(&finished), Some(1));
        assert_eq!(finished["outcomes"]["work"]["executionState"], "succeeded");
    }

    #[test]
    fn terminal_first_receipts_do_not_consume_capacity_or_restart_cancelled_work() {
        let mut state = state();
        record_work(
            &mut state,
            "done",
            &json!({"execution":{"status":"succeeded"}}),
        );
        record_work(
            &mut state,
            "stopped",
            &json!({"execution":{"status":"cancelled"}}),
        );
        assert_eq!(capacity(&state), Some(1));
        assert_eq!(state["outcomes"]["done"]["executionState"], "succeeded");
        assert!(state["outcomes"]["stopped"].is_null());
    }

    #[test]
    fn full_board_releases_finished_and_inaccessible_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("project.sqlite")).unwrap();
        let target = json!({"projectStore":"cloud","projectId":"a","groupId":"g","userId":7,"deviceId":"d",
            "binding":{"userId":7,"deviceId":"d","enabled":true,"generation":"first",
                "sourceCutoff":"2020-01-01T00:00:00Z","initiative":state()["target"]["binding"]["initiative"]}});
        store.register_project_router_target(&target).unwrap();
        let mut current = store.project_router_state(&target).unwrap();
        current["activeWork"] = json!({"removed":{"title":"restricted"},"done":{}});
        current["lastReview"] = json!({"issueId":"removed","title":"restricted"});
        save_on(&store.connection().unwrap(), &mut current).unwrap();
        let source = json!({"issues":[{"id":"done","executionState":"succeeded"},{"id":"other","executionState":"running"}]});
        let snapshot = store
            .project_router_snapshot(&target, &source, &[])
            .unwrap();
        assert_eq!(snapshot["available"], 1);
        assert_eq!(
            snapshot["planning"]["outcomes"]["done"]["executionState"],
            "succeeded"
        );
        assert!(!snapshot.to_string().contains("restricted"));
    }

    #[test]
    fn expired_deadlines_do_not_spin_when_a_goal_was_removed_or_inputs_are_deferred() {
        let mut state = state();
        assert!(review(&mut state, &json!({"project":{"description":""}}), &[]).is_null());
        assert!(state["nextReviewAt"].is_null());
        state["nextReviewAt"] = json!("2020-01-01T00:00:00Z");
        let future = json!({"kind":"planning_candidate","notBefore":"2100-01-01T00:00:00Z"});
        assert!(review(
            &mut state,
            &json!({"project":{"description":"Launch"}}),
            &[future]
        )
        .is_null());
        assert!(state["nextReviewAt"].is_null());
    }

    #[test]
    fn observe_only_our_work_release_capacity_and_never_restart_cancelled_tasks() {
        let mut state = state();
        state["activeWork"]["ours"] = json!({"status":"running"});
        observe(
            &mut state,
            &json!({"id":"another","executionState":"succeeded"}),
        );
        assert_eq!(capacity(&state), Some(0));
        observe(
            &mut state,
            &json!({"id":"ours","executionState":"cancelled"}),
        );
        assert_eq!(capacity(&state), Some(1));
        assert!(state["outcomes"].is_null());
        state["activeWork"]["ours"] = json!({});
        observe(&mut state, &json!({"id":"ours","status":"completed"}));
        assert!(review(&mut state, &json!({"project":{}}), &[]).is_null());
    }
}
