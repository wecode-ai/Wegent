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
            &format!(
                "WITH requested(item) AS (VALUES (?4)), {LINK_TARGETS}
                 SELECT id FROM targets CROSS JOIN loop_items
                 WHERE task_id=?1 AND device_id=?2 AND resource_type='execution' AND unlinked_at IS NULL
                   AND {LINK_MATCH}
                   AND COALESCE(cloud_project_id,CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.project_id') END)=?3"
            ),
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

pub(super) fn activate(tx: &Connection, id: &str) -> Result<(), TaskRuntimeError> {
    tx.execute(
        "UPDATE loop_items SET is_default=1,linked_at=?1,updated_at=?1
                WHERE id=?2 AND is_default=0 AND unlinked_at IS NULL",
        params![now(), id],
    )?;
    tx.execute(
        "INSERT INTO local_binding_reconciliation(device_id, task_id, revision, due_at)
         SELECT device_id, task_id, randomblob(16), 0 FROM loop_items WHERE id=?1 AND loop_item_id IS NOT NULL
         ON CONFLICT(device_id, task_id) DO UPDATE SET revision=excluded.revision, due_at=0, external_probe=0",
        [id],
    )?;
    Ok(())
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
}
