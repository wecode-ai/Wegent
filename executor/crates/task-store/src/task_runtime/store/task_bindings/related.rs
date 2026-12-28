// SPDX-License-Identifier: Apache-2.0

use super::*;

// Existing execution rows have NULL is_default. Only explicit zero means a
// retained Issue link that must not receive subsequent runtime transitions.
pub(super) fn target(
    tx: &Connection,
    device: &str,
    task: &str,
    project: &str,
    item: &str,
) -> Result<Option<String>, TaskRuntimeError> {
    Ok(tx
        .query_row(
            "SELECT id FROM loop_items INDEXED BY ix_issue_link_target
         WHERE task_id=?1 AND device_id=?2 AND resource_type='execution' AND unlinked_at IS NULL
           AND COALESCE(cloud_project_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.project_id') END)=?3
           AND COALESCE(loop_item_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.external_item_id') END)=?4",
            params![task, device, project, item],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn release(
    tx: &Connection,
    link: &TaskBinding,
    retain: bool,
) -> Result<(), TaskRuntimeError> {
    let timestamp = now();
    tx.execute(
        if retain {
            "UPDATE loop_items SET is_default=0,updated_at=?1 WHERE id=?2"
        } else {
            "UPDATE loop_items SET unlinked_at=?1,updated_at=?1 WHERE id=?2"
        },
        params![timestamp, link.id],
    )?;
    let Some(item) = link.loop_item_id.as_deref() else {
        return Ok(());
    };
    // The restore point belongs to the Issue until its last active task leaves.
    let previous = tx
        .query_row(
            "DELETE FROM local_issue_progress WHERE item_id=?1
               AND NOT EXISTS(SELECT 1 FROM loop_items INDEXED BY ix_current_issue_tasks
                  WHERE resource_type='execution' AND unlinked_at IS NULL AND is_default IS NOT 0 AND loop_item_id=?1)
             RETURNING previous_status,completed_at",
            [item],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    let Some((previous, completed)) = previous else {
        return Ok(());
    };
    let Some(metadata) = tx.query_row(
        "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type='project' AND deleted_at IS NULL",
        [&link.cloud_project_id],
        |row| row.get::<_,String>(0),
    ).optional()? else { return Ok(()); };
    let metadata: Value =
        serde_json::from_str(&metadata).map_err(|e| TaskRuntimeError::Invalid(e.to_string()))?;
    if project_status::validate(&metadata, &previous).is_err() {
        return Ok(());
    }
    let changed = tx.execute(
        "UPDATE loop_items SET status=?1,completed_at=?2,updated_at=?3,version=version+1
         WHERE id=?4 AND resource_type='task' AND status='in_progress' AND deleted_at IS NULL",
        params![previous, completed, timestamp, item],
    )?;
    if changed != 0 {
        local_automation::on_status_changed(tx, item, Some("in_progress"), None)?;
    }
    Ok(())
}

pub(super) fn refresh(
    tx: &Connection,
    id: &str,
    input: &RuntimeTaskAddress,
    metadata: &Value,
) -> Result<(), TaskRuntimeError> {
    tx.execute(
        "UPDATE loop_items SET task_title=?1, backend_task_id=?2,
                metadata=json_patch(COALESCE(metadata, '{}'), ?3), updated_at=?4 WHERE id=?5",
        params![
            input.task_title,
            input.backend_task_id,
            metadata.to_string(),
            now(),
            id
        ],
    )?;
    Ok(())
}

pub(super) fn activate(tx: &Connection, id: &str, promote: bool) -> Result<(), TaskRuntimeError> {
    tx.execute("UPDATE loop_items SET is_default=1,linked_at=CASE WHEN ?2 THEN ?1 ELSE linked_at END,updated_at=?1
                WHERE id=?3 AND is_default=0 AND unlinked_at IS NULL",params![now(),promote,id])?;
    tx.execute(
        "INSERT INTO local_binding_reconciliation(device_id, task_id, revision, due_at)
         SELECT device_id, task_id, randomblob(16), 0 FROM loop_items WHERE id=?1 AND loop_item_id IS NOT NULL
         ON CONFLICT(device_id, task_id) DO UPDATE SET revision=excluded.revision, due_at=0, external_probe=0",
        [id],
    )?;
    Ok(())
}

pub(super) fn remove_current(
    tx: &Connection,
    active: &TaskBinding,
) -> Result<Option<String>, TaskRuntimeError> {
    release(tx, active, false)?;
    resume_previous(tx, &active.device_id, &active.task_id)
}

fn resume_previous(
    tx: &Connection,
    device: &str,
    task: &str,
) -> Result<Option<String>, TaskRuntimeError> {
    let previous = tx.query_row(
        "SELECT link.id, project.id FROM loop_items AS link INDEXED BY ix_retained_task_link
         JOIN loop_items AS project ON project.id=COALESCE(link.cloud_project_id,
               CASE WHEN json_valid(link.metadata) THEN json_extract(link.metadata,'$.project_id') END)
         WHERE link.resource_type='execution' AND link.device_id=?1 AND link.task_id=?2
           AND link.is_default=0 AND link.unlinked_at IS NULL
           AND project.resource_type='project' AND project.deleted_at IS NULL
           AND (link.loop_item_id IS NULL OR EXISTS (
              SELECT 1 FROM loop_items issue WHERE issue.id=link.loop_item_id
                AND issue.resource_type='task' AND issue.cloud_project_id=project.id AND issue.deleted_at IS NULL))
         ORDER BY link.linked_at DESC,link.rowid DESC LIMIT 1",
        params![device, task],
        |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?)),
    ).optional()?;
    let Some((id, project)) = previous else {
        return Ok(None);
    };
    activate(tx, &id, false)?;
    Ok(Some(project))
}

impl LocalTaskStore {
    /// A cloud selection suspends the local projection without deleting its link.
    /// Never overwrite a newer local selection while a cloud write was in flight.
    pub fn suspend_local_issue(
        &self,
        device: &str,
        task: &str,
        expected_local: Option<&str>,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active = get_binding_by_kind(&tx, device, task, false)?;
        if active.as_ref().map(|row| row.id.as_str()) != expected_local {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if let Some(link) = active {
            release(&tx, &link, true)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Only the writer's empty cloud selection can resume a suspended local
    /// link. Preserve any newer local choice made while awaiting the receipt.
    pub fn resume_local_issue(
        &self,
        device: &str,
        task: &str,
    ) -> Result<Option<TaskBinding>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut active = get_binding_by_kind(&tx, device, task, false)?;
        if active.is_none() {
            resume_previous(&tx, device, task)?;
            active = get_binding_by_kind(&tx, device, task, false)?;
        }
        tx.commit()?;
        Ok(active)
    }
}
