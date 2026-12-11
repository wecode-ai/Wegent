//! Device-scoped durable inbox checkpoints and independently retried deliveries.
use super::*;

const STREAM: &str = "assistant_delivery_stream";
const DELIVERY: &str = "assistant_delivery";

fn stream_key(user: i64, backend: &str, device: &str) -> String {
    stand_in_inbox::stand_in_record_key("assistant-delivery", &json!([user, backend, device]))
}

impl LocalTaskStore {
    pub fn assistant_delivery_cursor(
        &self,
        user: i64,
        backend: &str,
        device: &str,
    ) -> Result<i64, TaskRuntimeError> {
        let db = self.connection()?;
        Ok(db
            .query_row(
                "SELECT sort_order FROM loop_items WHERE id=?1 AND resource_type=?2",
                params![stream_key(user, backend, device), STREAM],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }

    pub fn stage_assistant_deliveries(
        &self,
        user: i64,
        backend: &str,
        device: &str,
        events: &[Value],
    ) -> Result<(), TaskRuntimeError> {
        let key = stream_key(user, backend, device);
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let at = now();
        tx.execute("INSERT INTO loop_items(id,resource_type,sort_order,created_at,updated_at) VALUES (?1,?2,0,?3,?3) ON CONFLICT(id) DO NOTHING", params![key,STREAM,at])?;
        let mut cursor: i64 = tx.query_row(
            "SELECT sort_order FROM loop_items WHERE id=?1",
            [&key],
            |row| row.get(0),
        )?;
        for event in events {
            let sequence = event["sequence"]
                .as_i64()
                .filter(|seq| *seq > cursor)
                .ok_or_else(|| {
                    TaskRuntimeError::Invalid("Assistant inbox sequence did not advance".into())
                })?;
            if event["status"] != "delivered" {
                tx.execute("INSERT INTO loop_items(id,resource_type,parent_id,metadata,sort_order,created_at,updated_at) VALUES (?1,?2,?3,?4,0,?5,?5) ON CONFLICT(id) DO NOTHING",
                    params![format!("{key}:{sequence}"),DELIVERY,key,event.to_string(),at])?;
            }
            cursor = sequence;
        }
        tx.execute(
            "UPDATE loop_items SET sort_order=?2,updated_at=?3 WHERE id=?1",
            params![key, cursor, at],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn due_assistant_deliveries(
        &self,
        user: i64,
        backend: &str,
        device: &str,
        now_ms: i64,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let db = self.connection()?;
        let mut query=db.prepare("SELECT metadata FROM loop_items WHERE parent_id=?1 AND resource_type=?2 AND sort_order<=?3 ORDER BY sort_order LIMIT 100")?;
        let rows = query.query_map(
            params![stream_key(user, backend, device), DELIVERY, now_ms],
            |row| row.get::<_, String>(0),
        )?;
        rows.map(|row| {
            serde_json::from_str(&row?)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
        })
        .collect()
    }

    pub fn finish_assistant_delivery(
        &self,
        user: i64,
        backend: &str,
        device: &str,
        sequence: i64,
        retry_at: Option<i64>,
    ) -> Result<(), TaskRuntimeError> {
        let id = format!("{}:{sequence}", stream_key(user, backend, device));
        let db = self.connection()?;
        if let Some(at) = retry_at {
            db.execute(
                "UPDATE loop_items SET sort_order=?3 WHERE id=?1 AND resource_type=?2",
                params![id, DELIVERY, at],
            )?;
        } else {
            db.execute(
                "DELETE FROM loop_items WHERE id=?1 AND resource_type=?2",
                params![id, DELIVERY],
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_is_independent_durable_and_scoped_with_atomic_checkpoint() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let events = [
            json!({"sequence":1,"status":"pending"}),
            json!({"sequence":2,"status":"pending"}),
        ];
        store
            .stage_assistant_deliveries(7, "backend", "a", &events)
            .unwrap();
        store
            .finish_assistant_delivery(7, "backend", "a", 1, Some(200))
            .unwrap();
        assert_eq!(
            store
                .due_assistant_deliveries(7, "backend", "a", 100)
                .unwrap(),
            vec![events[1].clone()]
        );
        store
            .finish_assistant_delivery(7, "backend", "a", 2, None)
            .unwrap();
        assert!(store
            .stage_assistant_deliveries(
                7,
                "backend",
                "a",
                &[json!({"sequence":3}), json!({"sequence":2})]
            )
            .is_err());
        assert_eq!(
            store.assistant_delivery_cursor(7, "backend", "a").unwrap(),
            2
        );
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        assert_eq!(
            store
                .due_assistant_deliveries(7, "backend", "a", 200)
                .unwrap(),
            vec![events[0].clone()]
        );
        for (user, backend, device) in [(8, "backend", "a"), (7, "other", "a"), (7, "backend", "b")]
        {
            assert_eq!(
                store
                    .assistant_delivery_cursor(user, backend, device)
                    .unwrap(),
                0
            );
            assert!(store
                .due_assistant_deliveries(user, backend, device, 200)
                .unwrap()
                .is_empty());
        }
    }
}
