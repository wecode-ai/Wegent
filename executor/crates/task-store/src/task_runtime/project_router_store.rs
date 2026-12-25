//! Private project routing state shares the Executor database, never project chat history.
use super::stand_in_processing::write;
use super::*;

#[path = "project_router_feed.rs"]
mod feed;

#[path = "project_router_cloud.rs"]
mod cloud;

#[path = "project_router_planning.rs"]
mod planning;

#[path = "project_router_creation.rs"]
mod creation;

const KIND: &str = "project_coordination_state";

fn invalid(message: &str) -> TaskRuntimeError {
    TaskRuntimeError::Invalid(message.into())
}

fn first_rows_by_id(rows: &[Value]) -> HashMap<&str, &Value> {
    let mut indexed = HashMap::with_capacity(rows.len());
    for row in rows {
        if let Some(id) = row["id"].as_str() {
            indexed.entry(id).or_insert(row);
        }
    }
    indexed
}

pub fn context_id(target: &Value) -> String {
    generation_context(target, &target["binding"]["generation"])
}

/// Serialize intake and dispatch across edits by the same member on the same device.
/// Snapshots and command authority still belong to their individual generations.
pub fn tracking_context_id(target: &Value) -> String {
    let binding = &target["binding"];
    generation_context(
        target,
        binding
            .get("trackingGeneration")
            .unwrap_or(&binding["generation"]),
    )
}

fn generation_context(target: &Value, generation: &Value) -> String {
    format!(
        "project:{}",
        LocalTaskStore::coordination_event_version(&json!([
            target["projectStore"],
            target["projectId"],
            target["groupId"],
            target["userId"],
            target["deviceId"],
            generation
        ]))
    )
}

fn read_on(connection: &Connection, target: &Value) -> Result<Value, TaskRuntimeError> {
    check_target(target)?;
    let id = context_id(target);
    let mut state = get_item_from(connection, &id, KIND)?
        .map(|row| row.metadata)
        .unwrap_or_else(|| json!({"id":id,"version":0,"known":{},"events":[],"receipts":{}}));
    if !state["target"].is_null()
        && state["target"]["binding"]["generation"] != target["binding"]["generation"]
    {
        return Err(TaskRuntimeError::VersionConflict);
    }
    state["target"] = target.clone();
    Ok(state)
}

fn save_on(connection: &Connection, state: &mut Value) -> Result<(), TaskRuntimeError> {
    feed::store_touched_rows(connection, state)?;
    state["version"] = json!(state["version"].as_i64().unwrap_or(0) + 1);
    write(connection, KIND, state)
}

fn dispatch_intent(
    target: &Value,
    batch: &Value,
    issue: &str,
    version: &Value,
    event_ids: &[Value],
) -> Value {
    let command = LocalTaskStore::coordination_event_version(&json!([
        context_id(target),
        batch["id"],
        issue
    ]));
    let command = if target["projectStore"] == "local" {
        format!("plan-{}", &command[..59])
    } else {
        command
    };
    json!({
        "commandId": command, "eventIds": event_ids, "issueId": issue, "status": "pending",
        "input": {
            "generation":target["binding"]["generation"], "deviceId":target["deviceId"],
            "projectVersion":batch["source"]["project"]["version"], "groupVersion":batch["source"]["group"]["version"],
            "issueId":issue, "issueVersion":version
        }
    })
}

fn check_target(target: &Value) -> Result<(), TaskRuntimeError> {
    if target["binding"]["enabled"] != true
        || target["binding"]["userId"] != target["userId"]
        || target["binding"]["deviceId"] != target["deviceId"]
        || !target["userId"].as_i64().is_some_and(|user| user >= 0)
        || ["projectId", "groupId", "deviceId", "projectStore"]
            .iter()
            .any(|key| !target[*key].as_str().is_some_and(|value| !value.is_empty()))
        || !target["binding"]["generation"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    {
        return Err(invalid("Project routing ownership is unavailable"));
    }
    Ok(())
}

impl LocalTaskStore {
    pub fn register_project_router_target(&self, target: &Value) -> Result<(), TaskRuntimeError> {
        check_target(target)?;
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = context_id(target);
        if let Some(row) = get_item_from(&tx, &id, KIND)? {
            if row.metadata["target"] == *target {
                return Ok(());
            }
        }
        let mut state = json!({"id":id,"target":target,"version":0,"known":{},"events":[],"receipts":{},"batch":null,"snapshot":null,"error":null,"questions":{}});
        planning::inherit_work(&tx, &mut state)?;
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }

    pub fn project_router_target(&self, id: &str) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        let state = get_item_from(&connection, id, KIND)?
            .ok_or(TaskRuntimeError::TaskNotFound)?
            .metadata;
        let target = state["target"].clone();
        check_target(&target)?;
        if context_id(&target) != id {
            return Err(invalid("Project coordination context identity changed"));
        }
        Ok(target)
    }

    pub fn project_router_state(&self, target: &Value) -> Result<Value, TaskRuntimeError> {
        check_target(target)?;
        let connection = self.connection()?;
        read_on(&connection, target)
    }

    pub fn project_router_snapshot(
        &self,
        target: &Value,
        source: &Value,
        events: &[Value],
    ) -> Result<Value, TaskRuntimeError> {
        check_target(target)?;
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"].is_object() || !state["error"].is_null() {
            return Ok(json!({"skip":true}));
        }
        let cutoff = target["binding"]["sourceCutoff"]
            .as_str()
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .ok_or_else(|| invalid("Project source cutoff is unavailable"))?;
        // Refresh retained inputs against current visibility and ownership. A pending
        // comment must not resurrect work that somebody has already taken over.
        let issues = source["issues"]
            .as_array()
            .ok_or_else(|| invalid("Missing current project Issues"))?;
        const BACKLOG_PAGE: usize = 20;
        let mut remaining = if planning::policy(target).is_some_and(|p| p.include_existing_issues) {
            BACKLOG_PAGE
        } else {
            0
        };
        let by_id = first_rows_by_id(issues);
        // This path consumes the complete visible board. Incremental feeds use
        // project_router_cloud_snapshot and project_router_feed_snapshot instead.
        let tracked: Vec<_> = ["activeWork", "outcomes"]
            .into_iter()
            .filter_map(|key| state[key].as_object())
            .flat_map(|rows| rows.keys().cloned())
            .chain(state["lastReview"]["issueId"].as_str().map(str::to_owned))
            .collect();
        for id in tracked {
            if let Some(issue) = by_id.get(id.as_str()) {
                planning::observe(&mut state, issue);
            } else {
                planning::forget_issue(&mut state, &id);
            }
        }
        state["events"].as_array_mut().unwrap().retain_mut(|event| {
            let Some(&issue) = event["issueId"].as_str().and_then(|id| by_id.get(id)) else {
                return false;
            };
            event["issue"] = issue.clone();
            event["binding"] = issue["binding"].clone();
            true
        });
        if let Some(questions) = state["questions"].as_object_mut() {
            questions.retain(|id, _| by_id.contains_key(id.as_str()));
        }
        for event in events {
            let id = event["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| invalid("Project source event has no identity"))?;
            let at = event["receivedAt"]
                .as_str()
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                .ok_or_else(|| invalid("Project source event has no receive time"))?;
            if state["known"].get(id).is_some() {
                continue;
            }
            if at < cutoff {
                if remaining > 0 && event["comment"].is_null() {
                    if let Some(candidate) = planning::candidate(target, &event["issue"]) {
                        state["known"][id] = json!(true);
                        state["events"].as_array_mut().unwrap().push(candidate);
                        remaining -= 1;
                    }
                }
                continue;
            }
            state["known"][id] = json!(true);
            if let (Some(questions), Some(issue)) = (
                state["questions"].as_object_mut(),
                event["issueId"].as_str(),
            ) {
                questions.remove(issue);
            }
            let mut pending = event.clone();
            pending["status"] = json!("pending");
            state["events"].as_array_mut().unwrap().push(pending);
        }
        let mut pending: Vec<Value> = state["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["status"] == "pending")
            .cloned()
            .collect();
        // Deferred items cannot occupy every batch slot and starve new input.
        pending.sort_by_key(|event| {
            event["notBefore"]
                .as_str()
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                .filter(|at| *at > Utc::now())
        });
        pending.truncate(100);
        let snapshot = build_snapshot(target, source, &mut state, pending);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(snapshot)
    }

    pub fn commit_project_router_plan(
        &self,
        target: &Value,
        payload: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        check_target(target)?;
        let id = payload["snapshotId"]
            .as_str()
            .ok_or_else(|| invalid("Missing project routing snapshot"))?;
        let digest = Self::coordination_event_version(payload);
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if let Some(receipt) = feed::receipt(&tx, &state, id)? {
            if receipt["digest"] != digest {
                return Err(TaskRuntimeError::VersionConflict);
            }
            return Ok(receipt["result"].clone());
        }
        let snapshot = state["snapshot"].clone();
        feed::load_touched_rows(&tx, &mut state, &snapshot["events"], "id")?;
        if snapshot["id"] != id
            || snapshot["context"]["revision"] != target["binding"]["generation"]
            || state["batch"].is_object()
        {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let actions = payload["actions"]
            .as_array()
            .filter(|actions| actions.len() <= 100)
            .ok_or_else(|| invalid("Invalid project routing plan"))?;
        let mut selected = HashSet::new();
        let mut assess = Vec::new();
        for action in actions {
            let ids = action["eventIds"]
                .as_array()
                .filter(|ids| !ids.is_empty())
                .ok_or_else(|| invalid("Select project source events"))?;
            if !matches!(
                action["kind"].as_str(),
                Some("assess" | "continue_work" | "wait_for_work")
            ) {
                return Err(invalid("Unsupported project routing action"));
            }
            for event in ids {
                let event_id = event
                    .as_str()
                    .ok_or_else(|| invalid("Invalid project source identity"))?;
                let source = snapshot["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|source| source["id"] == *event)
                    .ok_or_else(|| invalid("Project source event is outside the snapshot"))?;
                if !selected.insert(event_id.to_owned()) {
                    return Err(invalid("Project source event is selected twice"));
                }
                let received = snapshot["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|event| event["sourceKey"] == source["sourceKey"])
                    .filter_map(|event| {
                        event["receivedAt"]
                            .as_str()
                            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    })
                    .min()
                    .ok_or_else(|| invalid("Missing source receive time"))?;
                let now = Utc::now();
                let deferred = source["notBefore"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok());
                if deferred.is_some_and(|at| at > now)
                    || (source["kind"] != "planning_candidate"
                        && state["force"] != true
                        && received + chrono::Duration::minutes(5) > now)
                {
                    return Err(invalid("The project source window is not due"));
                }
                if action["kind"] == "assess" {
                    if !source["binding"].is_null() {
                        return Err(invalid(
                            "Existing Issue work retains its original lifecycle",
                        ));
                    }
                    assess.push(source.clone());
                } else {
                    if source["binding"]["workId"] != action["workId"]
                        || !action["workId"].is_string()
                    {
                        return Err(invalid("Existing Issue work binding changed"));
                    }
                    for pending in state["events"]
                        .as_array_mut()
                        .unwrap()
                        .iter_mut()
                        .filter(|pending| pending["id"] == *event)
                    {
                        pending["status"] = json!("handled");
                    }
                }
            }
        }
        if payload["planningId"] != snapshot["planning"]["id"] {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if !assess.is_empty() || snapshot["planning"].is_object() {
            let instructions = payload["assessmentInstructions"]
                .as_str()
                .filter(|text| !text.is_empty() && text.len() <= 20000)
                .ok_or_else(|| invalid("Missing project assessment instructions"))?;
            state["batch"] = json!({"id":id,"status":"pending","events":assess,"available":snapshot["available"],"planning":snapshot["planning"],"source":snapshot["source"],"target":target,
                "taskId":format!("project-assessment-{}",Self::coordination_event_version(&json!([context_id(target),id]))),"attempt":0,"instructions":instructions});
        }
        state["force"] = json!(false);
        state["nextWakeAt"] = payload["nextWakeAt"].clone();
        state["snapshot"] = Value::Null;
        let result = json!({"accepted":true,"snapshotId":id});
        state["receipts"][id] = json!({"digest":digest,"result":result});
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn update_project_router_batch(
        &self,
        target: &Value,
        batch_id: &str,
        update: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["id"] != batch_id {
            return Err(TaskRuntimeError::VersionConflict);
        }
        for (key, value) in update
            .as_object()
            .ok_or_else(|| invalid("Invalid assessment update"))?
        {
            state["batch"][key] = value.clone();
        }
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }

    pub fn finish_project_router_assessment(
        &self,
        target: &Value,
        batch_id: &str,
        output: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["id"] != batch_id {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if state["batch"]["decisions"].is_array() {
            return Ok(());
        }
        let batch = state["batch"].clone();
        feed::load_touched_rows(&tx, &mut state, &batch["events"], "id")?;
        let decisions = output["decisions"]
            .as_array()
            .filter(|rows| rows.len() <= 100)
            .ok_or_else(|| invalid("The project assessment did not return valid decisions"))?;
        let batch_events = batch["events"]
            .as_array()
            .ok_or_else(|| invalid("Missing project assessment events"))?;
        let events_by_id = first_rows_by_id(batch_events);
        let issues_by_id = first_rows_by_id(
            batch["source"]["issues"]
                .as_array()
                .map_or(&[], Vec::as_slice),
        );
        // Legacy pending state may contain multiple rows for a source event.
        let mut pending_by_id: HashMap<String, Vec<usize>> = HashMap::new();
        for (index, pending) in state["events"].as_array().into_iter().flatten().enumerate() {
            if let Some(id) = pending["id"]
                .as_str()
                .filter(|id| events_by_id.contains_key(id))
            {
                pending_by_id.entry(id.to_owned()).or_default().push(index);
            }
        }
        let mut chosen = HashSet::new();
        let mut dispatched = HashSet::new();
        let mut effects = Vec::new();
        for decision in decisions {
            let ids = decision["eventIds"]
                .as_array()
                .filter(|ids| !ids.is_empty())
                .ok_or_else(|| invalid("Every project decision requires source events"))?;
            let kind = decision["kind"]
                .as_str()
                .ok_or_else(|| invalid("Invalid project decision"))?;
            if !matches!(kind, "dispatch_issue" | "ignore" | "defer" | "ask") {
                return Err(invalid("Unsupported project decision"));
            }
            let mut events = Vec::new();
            for id in ids {
                let id = id
                    .as_str()
                    .ok_or_else(|| invalid("Invalid project source identity"))?;
                let event = events_by_id
                    .get(id)
                    .copied()
                    .ok_or_else(|| invalid("Project decision is outside its source batch"))?;
                if !chosen.insert(id.to_owned()) {
                    return Err(invalid("A project source event was resolved twice"));
                }
                events.push(event);
            }
            if kind == "dispatch_issue" && target["binding"]["initiative"]["mode"] == "suggest" {
                return Err(invalid("Suggestion mode cannot dispatch project work"));
            }
            if kind == "dispatch_issue" {
                let issue = decision["issueId"]
                    .as_str()
                    .ok_or_else(|| invalid("Select the original Issue"))?;
                if !dispatched.insert(issue.to_owned())
                    || events
                        .iter()
                        .any(|event| event["issueId"] != issue || !event["binding"].is_null())
                {
                    return Err(invalid("Preserve the original Issue and its existing work"));
                }
                let item = issues_by_id
                    .get(issue)
                    .ok_or_else(|| invalid("The Issue is outside the project source"))?;
                effects.push(dispatch_intent(
                    target,
                    &batch,
                    issue,
                    &item["version"],
                    ids,
                ));
                continue;
            }
            let reason = decision["reason"]
                .as_str()
                .filter(|reason| !reason.trim().is_empty() && reason.len() <= 2000)
                .ok_or_else(|| invalid("A short handling reason is required"))?;
            if kind == "defer"
                && !decision["at"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    .is_some_and(|at| at > Utc::now())
            {
                return Err(invalid("Deferral requires a future timestamp"));
            }
            if kind == "defer" {
                let at = DateTime::parse_from_rfc3339(decision["at"].as_str().unwrap()).unwrap();
                let current = state["nextWakeAt"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok());
                if current.is_none_or(|current| at < current) {
                    state["nextWakeAt"] = decision["at"].clone();
                }
            }
            for event in events {
                for &index in pending_by_id
                    .get(event["id"].as_str().unwrap())
                    .into_iter()
                    .flatten()
                {
                    let pending = &mut state["events"][index];
                    pending["status"] = json!(if kind == "defer" {
                        "pending"
                    } else {
                        "handled"
                    });
                    if kind == "defer" {
                        pending["notBefore"] = decision["at"].clone();
                    }
                }
                if kind == "ask" {
                    state["questions"][event["issueId"].as_str().unwrap()] =
                        json!({"question":reason,"issueId":event["issueId"],"batchId":batch_id});
                }
            }
        }
        if chosen.len() != batch_events.len() {
            return Err(invalid(
                "The project assessment left source events unresolved",
            ));
        }
        planning::record_review(&mut state, &batch, output)?;
        if let Some(available) = planning::capacity(&state) {
            if effects.len() + usize::from(state["batch"]["creation"].is_object()) > available {
                return Err(invalid("Project dispatch exceeds available capacity"));
            }
        }
        state["batch"]["decisions"] = output["decisions"].clone();
        state["batch"]["effects"] = json!(effects);
        state["batch"]["status"] = json!("dispatching");
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }

    pub fn record_project_router_effect(
        &self,
        target: &Value,
        batch_id: &str,
        command: &str,
        result: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["id"] != batch_id {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let effect = state["batch"]["effects"]
            .as_array_mut()
            .ok_or_else(|| invalid("Missing project decisions"))?
            .iter_mut()
            .find(|effect| effect["commandId"] == command)
            .ok_or_else(|| invalid("Unknown project command receipt"))?;
        if result["accepted"] != true {
            return Err(invalid("The project command was not accepted"));
        }
        if effect["status"] == "accepted" {
            return Ok(());
        }
        effect["status"] = json!("accepted");
        effect["result"] = result.clone();
        let events = effect["eventIds"].clone();
        let issue = effect["issueId"]
            .as_str()
            .ok_or_else(|| invalid("Missing dispatched Issue"))?
            .to_owned();
        planning::track_dispatch(&tx, &mut state, &issue, result)?;
        feed::load_touched_rows(&tx, &mut state, &events, "")?;
        let events = events.as_array().unwrap();
        for event in state["events"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .filter(|event| events.contains(&event["id"]))
        {
            event["status"] = json!("handled");
        }
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }

    pub fn reject_stale_project_router_effect(
        &self,
        target: &Value,
        batch_id: &str,
        command: &str,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["id"] != batch_id {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let effect = state["batch"]["effects"]
            .as_array_mut()
            .ok_or_else(|| invalid("Missing project decisions"))?
            .iter_mut()
            .find(|effect| effect["commandId"] == command)
            .ok_or_else(|| invalid("Unknown project command receipt"))?;
        if effect["status"] == "accepted" {
            return Err(invalid("An accepted command cannot be rejected"));
        }
        effect["status"] = json!("stale");
        state["force"] = json!(true);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }

    pub fn settle_project_router_batch(&self, target: &Value) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["status"] == "dispatching"
            && (state["batch"]["creation"].is_null()
                || state["batch"]["creation"]["settled"] == true)
            && state["batch"]["effects"].as_array().is_some_and(|effects| {
                effects
                    .iter()
                    .all(|effect| matches!(effect["status"].as_str(), Some("accepted" | "stale")))
            })
        {
            state["lastBatch"] = state["batch"].clone();
            state["batch"] = Value::Null;
            state["events"]
                .as_array_mut()
                .unwrap()
                .retain(|event| event["status"] == "pending");
            save_on(&tx, &mut state)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn project_router_wake(&self, target: &Value) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"]["status"] == "failed" && state["batch"]["decisions"].is_null() {
            state["lastBatch"] = state["batch"].clone();
            state["batch"] = Value::Null;
        }
        state["force"] = json!(true);
        state["error"] = Value::Null;
        state["snapshot"] = Value::Null;
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }
}

fn build_snapshot(target: &Value, source: &Value, state: &mut Value, pending: Vec<Value>) -> Value {
    state["lastCheckAt"] = json!(now());
    let planning = planning::review(state, source, &pending);
    let available = planning::capacity(state);
    if pending.is_empty() && planning.is_null() {
        state["force"] = json!(false);
        state["nextWakeAt"] = Value::Null;
        state["snapshot"] = Value::Null;
        return json!({"skip":true});
    }
    let snapshot = json!({"id":Uuid::new_v4().to_string(),"context":{"id":context_id(target),"kind":"project","enabled":true,"revision":target["binding"]["generation"]},
        "available":available,"planning":planning,"source":source,"events":pending,"now":now(),"force":state["force"]==true,"target":target});
    state["snapshot"] = snapshot.clone();
    snapshot
}

#[cfg(test)]
mod assessment_tests {
    use super::*;

    #[test]
    fn assessment_uses_first_issue_and_handles_every_legacy_pending_row() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("project.sqlite")).unwrap();
        let target = json!({
            "projectStore":"local","projectId":"project","groupId":"group","userId":1,
            "deviceId":"device",
            "binding":{"enabled":true,"userId":1,"deviceId":"device","generation":"generation"}
        });
        let dispatch = json!({"id":"dispatch","issueId":"issue","status":"pending"});
        let ignore = json!({"id":"ignore","issueId":"issue","status":"pending"});
        {
            let connection = store.connection().unwrap();
            let mut state = read_on(&connection, &target).unwrap();
            state["events"] =
                json!([dispatch, ignore, ignore, {"id":"unselected","status":"pending"}]);
            state["batch"] = json!({
                "id":"batch","events":[dispatch, ignore],
                "source":{"issues":[{"id":"issue","version":3},{"id":"issue","version":7}]}
            });
            save_on(&connection, &mut state).unwrap();
        }

        store
            .finish_project_router_assessment(
                &target,
                "batch",
                &json!({"decisions":[
                    {"kind":"dispatch_issue","eventIds":["dispatch"],"issueId":"issue"},
                    {"kind":"ignore","eventIds":["ignore"],"reason":"Duplicate observation"}
                ]}),
            )
            .unwrap();

        let state = store.project_router_state(&target).unwrap();
        assert_eq!(state["batch"]["effects"][0]["input"]["issueVersion"], 3);
        assert_eq!(state["events"][0]["status"], "pending");
        assert_eq!(state["events"][1]["status"], "handled");
        assert_eq!(state["events"][2]["status"], "handled");
        assert_eq!(state["events"][3]["status"], "pending");
    }
}
