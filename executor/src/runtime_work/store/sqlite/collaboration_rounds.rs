use super::*;
use crate::runtime_work::store::collaboration_rounds::{INDEX, READY, ROUND};

pub(super) fn ensure(connection: &Connection) -> io::Result<()> {
    connection
        .execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS {INDEX} ON runtime_work_tasks(task_id) WHERE {READY}"
        ))
        .map_err(io::Error::other)
}

impl TaskDatabase {
    pub(in crate::runtime_work::store) fn is_pending_collaboration_round(
        &self,
        id: &str,
        dispatch_id: &str,
        round_id: &str,
    ) -> io::Result<bool> {
        self.connection.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM runtime_work_tasks WHERE task_id = ?1
             AND {READY}
             AND json_extract(CAST(metadata AS TEXT), '$.runtime_handle.cloudCollaborationRound.dispatch_id') = ?2
             AND json_extract(CAST(metadata AS TEXT), '$.runtime_handle.cloudCollaborationRound.round_id') = ?3)"),
            params![id, dispatch_id, round_id],
            |row| row.get(0),
        ).map_err(io::Error::other)
    }

    pub(in crate::runtime_work::store) fn pending_collaboration_rounds(
        &self,
        after: &str,
        limit: usize,
    ) -> io::Result<Vec<(String, Value)>> {
        let mut query = self
            .connection
            .prepare_cached(&format!(
                "SELECT task_id, {ROUND} FROM runtime_work_tasks INDEXED BY {INDEX}
             WHERE task_id > ?1 AND {READY} ORDER BY task_id LIMIT ?2"
            ))
            .map_err(io::Error::other)?;
        let rows = query
            .query_map(params![after, limit], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(io::Error::other)?;
        rows.map(|row| {
            let (id, round) = row.map_err(io::Error::other)?;
            Ok((id, serde_json::from_str(&round)?))
        })
        .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_uses_the_partial_key_range_with_ten_thousand_unrelated_tasks() {
        let db = TaskDatabase {
            connection: Connection::open_in_memory().unwrap(),
            checkpointing: false,
        };
        db.connection.execute_batch(SCHEMA).unwrap();
        ensure(&db.connection).unwrap();
        db.connection.execute_batch(
            "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10040)
             INSERT INTO runtime_work_tasks(task_id, metadata)
             SELECT printf('%05d', n),
                 CAST(CASE WHEN n <= 10000 THEN '{}' ELSE
                     '{\"runtime_handle\":{\"cloudCollaborationRound\":{\"round_id\":\"pending\"}}}'
                 END AS BLOB)
             FROM numbers;"
        ).unwrap();
        let plan = db
            .connection
            .query_row(
                &format!(
            "EXPLAIN QUERY PLAN SELECT task_id, {ROUND} FROM runtime_work_tasks INDEXED BY {INDEX}
             WHERE task_id > ?1 AND {READY} ORDER BY task_id LIMIT ?2"
        ),
                params!["10010", 32],
                |row| row.get::<_, String>(3),
            )
            .unwrap();
        eprintln!("{plan}");
        assert!(plan.contains("SEARCH"));
        assert!(plan.contains(INDEX));
        assert!(plan.contains("task_id>?"));
        let page = db.pending_collaboration_rounds("10010", 32).unwrap();
        assert_eq!(page.len(), 30);
        assert_eq!(page[0].0, "10011");
        assert_eq!(page[29].0, "10040");
    }
}
