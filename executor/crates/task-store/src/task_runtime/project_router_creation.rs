//! Reserve one unassigned Issue, then hand it to the normal coordinator queue.
use super::*;
use crate::task_runtime::model::TaskCreateOptions;
use wegent_protocol::initiative::InitiativeMode;

const RECEIPT: &str = "coordination_creation";

fn validate_batch(state: &Value, id: &str) -> Result<(), TaskRuntimeError> {
    let batch = &state["batch"];
    if batch["id"] != id
        || batch["status"] != "dispatching"
        || batch["creation"]["kind"] != "create_issue"
        || batch["creation"]["settled"] == true
    {
        return Err(TaskRuntimeError::VersionConflict);
    }
    Ok(())
}

fn insert_local(
    tx: &rusqlite::Transaction<'_>,
    target: &Value,
    batch: &Value,
) -> Result<Value, TaskRuntimeError> {
    let project_id = target["projectId"]
        .as_str()
        .ok_or(TaskRuntimeError::ProjectNotFound)?;
    let mut scope = target.clone();
    scope["generation"] = target["binding"]["generation"].clone();
    let (project, group) =
        project_coordination_commands::require_binding_on(tx, project_id, &scope)?;
    let group_id = target["groupId"]
        .as_str()
        .ok_or_else(|| invalid("Missing group identity"))?;
    let actual = &project.metadata["projectCoordination"][group_id];
    if actual != &target["binding"]
        || batch["source"]["project"]["version"] != project.version
        || batch["source"]["group"]["version"] != LocalTaskStore::coordination_event_version(&group)
        || !planning::policy(target)
            .is_some_and(|p| p.mode == InitiativeMode::Autonomous && p.allow_create_issue)
    {
        return Err(TaskRuntimeError::VersionConflict);
    }
    let creation = &batch["creation"];
    let key = format!(
        "planning:{}",
        creation["requestId"]
            .as_str()
            .ok_or_else(|| invalid("Missing creation identity"))?
    );
    if let Some(receipt) = get_item_from(tx, &key, RECEIPT)? {
        return Ok(receipt.metadata);
    }
    let status = project_status::initial_status(&project.metadata)?;
    if status == "completed" {
        return Err(TaskRuntimeError::VersionConflict);
    }
    let description = creation["description"]
        .as_str()
        .ok_or_else(|| invalid("Missing Issue description"))?;
    let acceptance = creation["acceptance"]
        .as_str()
        .ok_or_else(|| invalid("Missing acceptance criteria"))?;
    let input: TaskCreate = serde_json::from_value(json!({
        "title": creation["title"], "status": status,
        "description": format!("{description}\n\n{acceptance}")
    }))
    .map_err(|_| invalid("Invalid project Issue"))?;
    let item = LocalTaskStore::insert_task_on(
        tx,
        project_id,
        input,
        TaskCreateOptions {
            assignment_pending: true,
            ..Default::default()
        },
        task_records::TaskOrigin::Board(None),
    )?;
    let receipt =
        json!({"id":key,"batchId":batch["id"],"issueId":item.id,"issueVersion":item.version});
    write(tx, RECEIPT, &receipt)?;
    Ok(receipt)
}

impl LocalTaskStore {
    pub fn complete_project_creation(
        &self,
        target: &Value,
        id: &str,
        cloud: Option<&Value>,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        validate_batch(&state, id)?;
        let batch = &mut state["batch"];
        let receipt = match (target["projectStore"].as_str(), cloud) {
            (Some("local"), None) => insert_local(&tx, target, batch)?,
            (Some("cloud"), Some(receipt)) => receipt.clone(),
            _ => return Err(invalid("Creation store mismatch")),
        };
        let issue = receipt["issueId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid("Missing created Issue"))?;
        let version = receipt["issueVersion"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or_else(|| invalid("Missing initial Issue revision"))?;
        let origin = receipt["batchId"]
            .as_str()
            .ok_or_else(|| invalid("Missing original creation batch"))?;
        // A later review can cite a previous Issue but must never restart its work.
        let created = if origin == id {
            let effect = dispatch_intent(target, batch, issue, &json!(version), &[]);
            batch["effects"]
                .as_array_mut()
                .ok_or_else(|| invalid("Missing project decisions"))?
                .push(effect.clone());
            Some(effect)
        } else {
            None
        };
        batch["creation"]["settled"] = json!(true);
        batch["creation"]["receipt"] = receipt.clone();
        state["lastReview"]["issueId"] = json!(issue);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(created)
    }

    pub fn reject_stale_project_creation(
        &self,
        target: &Value,
        id: &str,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        validate_batch(&state, id)?;
        state["batch"]["creation"]["settled"] = json!(true);
        state["batch"]["creation"]["stale"] = json!(true);
        state["lastReview"]["kind"] = json!("propose_issue");
        // Wait for the next due review or an explicit wake, never loop on a rejected write.
        state["force"] = json!(false);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(())
    }
}
