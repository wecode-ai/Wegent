use super::*;

const BATCH_SIZE: usize = 32;

impl LocalTaskStore {
    /// The runtime and project stores may open the shared database in either order.
    pub fn ensure_runtime_binding_journal(connection: &Connection) -> Result<(), rusqlite::Error> {
        let ready = connection.query_row(
            "SELECT count(*) = 3 FROM sqlite_master WHERE name IN
             ('local_binding_reconciliation', 'runtime_work_changes', 'ix_current_task_link')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
        if ready {
            connection.execute_batch(
                "DROP TRIGGER IF EXISTS enqueue_runtime_binding_reconciliation;
                 CREATE TRIGGER IF NOT EXISTS enqueue_current_binding_reconciliation
                 AFTER INSERT ON runtime_work_changes
                 BEGIN
                    INSERT INTO local_binding_reconciliation(device_id, task_id, revision, due_at)
                    SELECT binding.device_id, binding.task_id, randomblob(16), 0
                    FROM json_each(CAST(NEW.task_ids AS TEXT)) AS changed
                    CROSS JOIN loop_items AS binding INDEXED BY ix_current_task_link
                    WHERE binding.task_id = changed.value AND binding.device_id IS NOT NULL
                      AND binding.resource_type = 'execution' AND binding.unlinked_at IS NULL
                      AND binding.loop_item_id IS NOT NULL AND binding.is_default IS NOT 0
                    ON CONFLICT(device_id, task_id) DO UPDATE
                    SET revision = excluded.revision, due_at = 0, external_probe = 0;
                 END;",
            )?;
        }
        Ok(())
    }

    /// Seed one page of existing bindings. Legacy runtime storage cannot mark
    /// SQLite rows dirty as part of its file commit, so it repeats this pass.
    pub fn seed_binding_reconciliation(
        &self,
        device_id: &str,
        repeat: bool,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        if !repeat
            && connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM local_binding_bootstrap
             WHERE device_id = ?1 AND legacy = 0 AND after_task IS NULL)",
                [device_id],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Ok(());
        }
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let after_task = tx
            .query_row(
                "SELECT after_task FROM local_binding_bootstrap WHERE device_id = ?1 AND legacy = ?2",
                params![device_id, repeat],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?;
        let after_task = match after_task {
            Some(None) if !repeat => return Ok(()),
            Some(Some(task)) => task,
            _ => String::new(),
        };
        let tasks = {
            let mut statement = tx.prepare(
                "SELECT DISTINCT task_id FROM loop_items INDEXED BY ix_current_device_link
                 WHERE resource_type = 'execution' AND device_id = ?1 AND task_id > ?2
                   AND unlinked_at IS NULL AND is_default IS NOT 0 AND loop_item_id IS NOT NULL
                 ORDER BY task_id LIMIT ?3",
            )?;
            let rows = statement.query_map(params![device_id, after_task, BATCH_SIZE], |row| {
                row.get::<_, String>(0)
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for task_id in &tasks {
            tx.execute(
                "INSERT INTO local_binding_reconciliation(device_id, task_id, revision, due_at)
                 VALUES (?1, ?2, randomblob(16), 0) ON CONFLICT DO NOTHING",
                params![device_id, task_id],
            )?;
        }
        let next = (tasks.len() == BATCH_SIZE).then(|| tasks.last()).flatten();
        tx.execute(
            "INSERT INTO local_binding_bootstrap(device_id, legacy, after_task) VALUES (?1, ?2, ?3)
             ON CONFLICT(device_id, legacy) DO UPDATE SET after_task = excluded.after_task",
            params![device_id, repeat, next],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn due_binding_reconciliation(
        &self,
        device_id: &str,
        now_ms: i64,
        external_only: bool,
    ) -> Result<Vec<(String, Vec<u8>)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(if external_only {
            "SELECT task_id, revision FROM local_binding_reconciliation
             WHERE device_id = ?1 AND due_at <= ?2 AND external_probe = 1
             ORDER BY due_at, task_id LIMIT ?3"
        } else {
            "SELECT task_id, revision FROM local_binding_reconciliation
             WHERE device_id = ?1 AND due_at <= ?2 AND external_probe = 0
             ORDER BY due_at, task_id LIMIT ?3"
        })?;
        let limit = if external_only { 1 } else { BATCH_SIZE };
        let rows = statement.query_map(params![device_id, now_ms, limit], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn finish_binding_reconciliation(
        &self,
        device_id: &str,
        task_id: &str,
        revision: &[u8],
        retry_at: Option<(i64, bool)>,
    ) -> Result<(), TaskRuntimeError> {
        let connection = self.connection()?;
        if let Some((retry_at, external)) = retry_at {
            connection.execute(
                "UPDATE local_binding_reconciliation SET due_at = ?4, revision = randomblob(16), external_probe = ?5
                 WHERE device_id = ?1 AND task_id = ?2 AND revision = ?3",
                params![device_id, task_id, revision, retry_at, external],
            )?;
        } else {
            connection.execute(
                "DELETE FROM local_binding_reconciliation
                 WHERE device_id = ?1 AND task_id = ?2 AND revision = ?3",
                params![device_id, task_id, revision],
            )?;
        }
        Ok(())
    }

    pub fn has_reconcilable_binding(
        &self,
        device_id: &str,
        task_id: &str,
    ) -> Result<bool, TaskRuntimeError> {
        let connection = self.connection()?;
        Ok(connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM loop_items INDEXED BY ix_current_device_link
             WHERE resource_type = 'execution' AND device_id = ?1 AND task_id = ?2
               AND unlinked_at IS NULL AND is_default IS NOT 0 AND loop_item_id IS NOT NULL)",
            params![device_id, task_id],
            |row| row.get(0),
        )?)
    }
}
