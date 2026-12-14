//! Conversation history and aligned, paginated role request projections.
use super::*;

pub(super) const ROLE_REQUESTS_FOR_CONVERSATION_SQL: &str =
    "SELECT id,created_at,metadata FROM loop_items
 WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
   AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.intent.sourceDevice')=?2
   AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
 ORDER BY json_extract(metadata,'$.resultReceipt') IS NULL DESC,created_at DESC,id DESC LIMIT 64";

impl LocalTaskStore {
    pub fn role_requests_for_conversation(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
    ) -> Result<Vec<(String, String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(ROLE_REQUESTS_FOR_CONVERSATION_SQL)?;
        let rows = statement.query_map(params![user, device, conversation], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (id, created_at, raw) = row?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, created_at, metadata))
        })
        .collect()
    }

    /// Route an Issue result without loading the entire source task twice.
    /// A stale sibling cannot become an ordinary continuation when its source
    /// advances and clears the coordination marker. Admission rechecks both rows.
    pub fn issue_role_result_target(
        &self,
        id: &str,
        user: i64,
        root: &str,
        trigger: Option<&str>,
        attempt: Option<u64>,
        authority: &Value,
    ) -> Result<Option<(Value, String, bool)>, TaskRuntimeError> {
        let target = self
            .connection()?
            .query_row(
                "SELECT target.metadata,target.created_at,CASE
               WHEN json_extract(target.metadata,'$.root')<>?3 THEN 1
               WHEN ?4 IS NULL OR ?4=target.id THEN 0
               ELSE (SELECT CASE
                       WHEN ?5 < coalesce(json_extract(source.metadata,'$.attempt'),0) THEN 1
                       WHEN ?5 > coalesce(json_extract(source.metadata,'$.attempt'),0) THEN NULL
                       ELSE json_type(source.metadata,'$.coordinatedResult') IS 'object'
                         OR json_type(source.metadata,'$.preparedCoordination.activatedReceipt') IS 'text'
                       END
                     FROM loop_items AS source
                     WHERE source.id=?4 AND source.resource_type='stand_in_role_request'
                       AND json_extract(source.metadata,'$.userId')=?2
                       AND json_extract(source.metadata,'$.root')=?3)
             END
             FROM loop_items AS target WHERE target.id=?1
               AND target.resource_type='stand_in_role_request'
               AND json_extract(target.metadata,'$.userId')=?2",
                params![id, user, root, trigger, attempt],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<bool>>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((raw, created, Some(coordinated))) = target else {
            return Ok(None);
        };
        let record = serde_json::from_str(&raw)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        if coordinated && !Self::issue_role_candidate(id, &record, authority, "continue", &created)
        {
            return Ok(None);
        }
        Ok(Some((record, created, coordinated)))
    }

    /// Read the identity of each direct assignment, including work routed to another device.
    pub fn direct_role_request_page(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
    ) -> Result<Value, TaskRuntimeError> {
        self.direct_role_request_page_with_details(user, device, conversation, before, false)
            .map(|(page, _)| page)
    }

    /// The caller projects the recorded requests into an authorized status view.
    pub fn direct_role_request_details_page(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
    ) -> Result<(Value, Vec<String>), TaskRuntimeError> {
        self.direct_role_request_page_with_details(user, device, conversation, before, true)
    }

    fn direct_role_request_page_with_details(
        &self,
        user: i64,
        device: &str,
        conversation: &str,
        before: Option<(&str, &str)>,
        include_details: bool,
    ) -> Result<(Value, Vec<String>), TaskRuntimeError> {
        const PAGE: usize = 20;
        let range = if before.is_some() {
            "AND (created_at,id)<(?5,?6)"
        } else {
            ""
        };
        let details_column = if include_details {
            format!(",CASE WHEN EXISTS(SELECT 1 FROM loop_items AS stop WHERE stop.id={} AND stop.resource_type='stand_in_role_turn') THEN json_set(metadata,'$.coordinationCancelled',json('true')) ELSE metadata END",cancellation::CANCELLATION_KEY)
        } else {
            String::new()
        };
        let connection = self.connection()?;
        let mut statement = connection.prepare(&format!(
            "SELECT id,created_at,json_extract(metadata,'$.intent.roleId'),json_extract(metadata,'$.intent.title'),
                    CASE WHEN json_extract(metadata,'$.resultReceipt') IS NOT NULL
                         THEN json_extract(metadata,'$.resultStatus') END {details_column}
             FROM loop_items WHERE resource_type='stand_in_role_request' AND json_valid(metadata)
               AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.intent.sourceDevice')=?2
               AND json_extract(metadata,'$.intent.sourceTaskId')=?3
               AND json_extract(metadata,'$.intent.roleDelegation.ancestors[0]')=?3
               {range} ORDER BY created_at DESC,id DESC LIMIT ?4"
        ))?;
        let mut rows = if let Some((created, id)) = before {
            statement.query(params![user, device, conversation, PAGE + 1, created, id])?
        } else {
            statement.query(params![user, device, conversation, PAGE + 1])?
        };
        let mut tasks = Vec::new();
        let mut details = Vec::new();
        let mut next_cursor = None;
        while let Some(row) = rows.next()? {
            if tasks.len() == PAGE {
                let last: &Value = &tasks[PAGE - 1];
                next_cursor = Some(json!([last["createdAt"], last["taskId"]]).to_string());
                break;
            }
            let mut task = json!({"taskId":row.get::<_, String>(0)?, "createdAt":row.get::<_, String>(1)?,
                "roleId":row.get::<_, String>(2)?, "title":row.get::<_, Option<String>>(3)?});
            if let Some(status) = row.get::<_, Option<String>>(4)? {
                task["recordedResultStatus"] = json!(status);
            }
            if include_details {
                details.push(row.get::<_, String>(5)?);
            }
            tasks.push(task);
        }
        Ok((json!({"tasks":tasks,"nextCursor":next_cursor}), details))
    }

    /// Indexed lookup of unsettled direct role requests spawned from a parent conversation.
    pub fn direct_role_requests_for_parent(
        &self,
        user: i64,
        device: &str,
        parent: &str,
    ) -> Result<Vec<(String, Value)>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT id,metadata FROM loop_items INDEXED BY ix_stand_in_role_outstanding WHERE resource_type='stand_in_role_request'
             AND json_valid(metadata)
             AND json_extract(metadata,'$.userId')=?1
             AND json_extract(metadata,'$.intent.sourceDevice')=?2
             AND json_extract(metadata,'$.intent.sourceTaskId')=?3
             AND json_extract(metadata,'$.resultConsumedAttempt') IS NOT coalesce(json_extract(metadata,'$.attempt'),0)
             AND (json_extract(metadata,'$.resultReceipt') IS NULL
                  OR coalesce(json_extract(metadata,'$.resultConsumedReceipt'),'')
                     != json_extract(metadata,'$.resultReceipt'))
             ORDER BY created_at DESC,id DESC",
        )?;
        let rows = statement.query_map(params![user, device, parent], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|item| {
            let (id, raw) = item?;
            let metadata = serde_json::from_str(&raw)
                .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
            Ok((id, metadata))
        })
        .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_role_history_pages_across_groups_within_the_original_conversation() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let save = |id: &str, user, device, parent, ancestors| {
            let intent = json!({"sourceTaskId":parent,"sourceDevice":device,"roleId":"writer",
                "title":id,"roleDelegation":{"root":id,"ancestors":ancestors}});
            store
                .reserve_stand_in_role_request(id, user, id, &intent, 1)
                .unwrap();
        };
        for index in 0..21 {
            save(
                &format!("draft-{index:02}"),
                7,
                "mac",
                "assistant",
                json!(["assistant"]),
            );
        }
        save("other-user", 8, "mac", "assistant", json!(["assistant"]));
        save(
            "other-device",
            7,
            "cloud",
            "assistant",
            json!(["assistant"]),
        );
        save("other-parent", 7, "mac", "teammate", json!(["teammate"]));
        save(
            "nested",
            7,
            "mac",
            "draft-00",
            json!(["assistant", "draft-00"]),
        );
        store
            .record_remote_stand_in_role_result("draft-20", 7, 0, "cancelled", Some("receipt"))
            .unwrap();
        store
            .record_remote_stand_in_role_result("draft-19", 7, 0, "done", None)
            .unwrap();
        // A timestamp tie must not lose the last branch on the next page.
        store.connection().unwrap().execute(
            "UPDATE loop_items SET created_at='2026-01-01' WHERE resource_type='stand_in_role_request'", [],
        ).unwrap();
        let first = store
            .direct_role_request_page(7, "mac", "assistant", None)
            .unwrap();
        let (details_page, details) = store
            .direct_role_request_details_page(7, "mac", "assistant", None)
            .unwrap();
        assert_eq!(details_page, first);
        assert_eq!(details.len(), 20);
        for (detail, task) in details.iter().zip(first["tasks"].as_array().unwrap()) {
            let detail: Value = serde_json::from_str(detail).unwrap();
            assert_eq!(detail["intent"]["title"], task["title"]);
        }
        let tasks = first["tasks"].as_array().unwrap();
        assert_eq!(tasks[0]["recordedResultStatus"], "cancelled");
        assert!(tasks[1].get("recordedResultStatus").is_none());
        let ids: Vec<_> = tasks
            .iter()
            .map(|item| item["taskId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            (1..=20)
                .rev()
                .map(|i| format!("draft-{i:02}"))
                .collect::<Vec<_>>()
        );
        let cursor: (String, String) =
            serde_json::from_str(first["nextCursor"].as_str().unwrap()).unwrap();
        let last = store
            .direct_role_request_page(7, "mac", "assistant", Some((&cursor.0, &cursor.1)))
            .unwrap();
        assert_eq!(
            last,
            json!({"tasks":[{"createdAt":"2026-01-01","taskId":"draft-00","title":"draft-00","roleId":"writer"}],"nextCursor":null})
        );
    }
}
