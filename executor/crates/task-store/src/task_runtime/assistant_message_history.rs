//! Indexed external messages, separate from the frequently serialized task handle.
use super::*;

fn key(prefix: &str, user: i64, task: &str, thread: &str, id: &str) -> String {
    stand_in_inbox::stand_in_record_key(prefix, &json!([user, task, thread, id]))
}

impl LocalTaskStore {
    pub fn assistant_history_message(
        &self,
        user: i64,
        task: &str,
        thread: &str,
        client_id: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let db = self.connection()?;
        let raw: Option<String> = db
            .query_row(
                "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type='assistant_history'",
                [key("assistant-history", user, task, thread, client_id)],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|raw| {
            serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
        })
        .transpose()
    }

    pub fn assistant_delivery_receipt(
        &self,
        user: i64,
        scope: &str,
        client: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let db = self.connection()?;
        let raw: Option<String> = db
            .query_row(
                "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type='assistant_receipt'",
                [key("assistant-receipt", user, scope, "", client)],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|raw| {
            serde_json::from_str(&raw).map_err(|error| TaskRuntimeError::Invalid(error.to_string()))
        })
        .transpose()
    }

    pub fn save_assistant_delivery_message(
        &self,
        user: i64,
        scope: &str,
        task: &str,
        thread: &str,
        message: &Value,
    ) -> Result<(), TaskRuntimeError> {
        self.save_assistant_message(user, task, thread, message, Some(scope))
    }

    pub fn save_assistant_history_message(
        &self,
        user: i64,
        task: &str,
        thread: &str,
        message: &Value,
    ) -> Result<(), TaskRuntimeError> {
        self.save_assistant_message(user, task, thread, message, None)
    }

    fn save_assistant_message(
        &self,
        user: i64,
        task: &str,
        thread: &str,
        message: &Value,
        receipt_scope: Option<&str>,
    ) -> Result<(), TaskRuntimeError> {
        let client = message["clientMessageId"]
            .as_str()
            .ok_or_else(|| TaskRuntimeError::Invalid("Assistant message id is missing".into()))?;
        let anchor = message["anchorTurnId"].as_str().unwrap_or("assistant-head");
        let parent = key("assistant-anchor", user, task, thread, anchor);
        let id = key("assistant-history", user, task, thread, client);
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let at = now();
        tx.execute("INSERT INTO loop_items(id,resource_type,created_at,updated_at) VALUES (?1,'assistant_anchor',?2,?2) ON CONFLICT(id) DO NOTHING",params![parent,at])?;
        tx.execute("INSERT INTO loop_items(id,resource_type,parent_id,metadata,sort_order,created_at,updated_at) VALUES (?1,'assistant_history',?2,?3,?4,?5,?5) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",
            params![id,parent,message.to_string(),tx.query_row("SELECT COALESCE((SELECT sort_order FROM loop_items WHERE parent_id=?1 AND resource_type='assistant_history' ORDER BY sort_order DESC LIMIT 1),0)+1",[&parent],|row| row.get::<_,i64>(0))?,at])?;
        if let Some(scope) = receipt_scope {
            let receipt = json!({"taskId":task,"threadId":thread,"message":message});
            tx.execute("INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES (?1,'assistant_receipt',?2,?3,?3) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at",
                params![key("assistant-receipt",user,scope,"",client),receipt.to_string(),at])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Explicit exports read all rows; ordinary rendering always uses a bounded page.
    pub fn assistant_history_all(
        &self,
        user: i64,
        task: &str,
        thread: &str,
        anchors: &[&str],
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let mut cursor = None;
        let mut pages = Vec::new();
        loop {
            let (messages, next) =
                self.assistant_history_page(user, task, thread, anchors, cursor.as_ref())?;
            pages.push(messages);
            cursor = next;
            if cursor.is_none() {
                break;
            }
        }
        Ok(pages.into_iter().rev().flatten().collect())
    }

    /// Read a fixed-size page in reverse chronological anchor order, with a keyset cursor.
    pub fn assistant_history_page(
        &self,
        user: i64,
        task: &str,
        thread: &str,
        anchors: &[&str],
        cursor: Option<&Value>,
    ) -> Result<(Vec<Value>, Option<Value>), TaskRuntimeError> {
        let db = self.connection()?;
        let mut query=db.prepare("SELECT metadata,sort_order FROM loop_items WHERE parent_id=?1 AND resource_type='assistant_history' AND sort_order<?2 ORDER BY sort_order DESC LIMIT ?3")?;
        let mut messages = Vec::new();
        let start = cursor
            .and_then(|cursor| cursor["anchor"].as_u64())
            .unwrap_or(0) as usize;
        let mut before = cursor
            .and_then(|cursor| cursor["before"].as_i64())
            .unwrap_or(i64::MAX);
        for (index, anchor) in anchors.iter().rev().enumerate().skip(start) {
            let rows = query.query_map(
                params![
                    key("assistant-anchor", user, task, thread, anchor),
                    before,
                    51 - messages.len()
                ],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )?;
            for row in rows {
                let (raw, sequence) = row?;
                if messages.len() == 50 {
                    messages.reverse();
                    return Ok((messages, Some(json!({"anchor":index,"before":before}))));
                }
                messages.push(
                    serde_json::from_str(&raw)
                        .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?,
                );
                before = sequence;
            }
            before = i64::MAX;
        }
        messages.reverse();
        Ok((messages, None))
    }
}
