//! Authorize a batch of connection-work timings without reading message bodies.
use super::*;

// These expressions are shared by the index and the range probes. Missing
// provider IDs are legacy DingTalk records. Never read message bodies here.
static ACCOUNT_CLASS: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!(
        "CASE
    WHEN json_type(metadata,'$.source') IS NOT 'object'
      OR json_type(metadata,'$.source.delegated')='true' THEN 2
    WHEN json_type(metadata,'$.source.providerId') IS NOT 'text'
      OR json_extract(metadata,'$.source.providerId')='{}' THEN 1
    ELSE 0 END",
        super::personal_stand_in::DINGTALK_PROVIDER
    )
});

pub(super) fn ensure_index(db: &Connection) -> rusqlite::Result<()> {
    let class = ACCOUNT_CLASS.as_str();
    db.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS ix_stand_in_report_scope
        ON loop_items(json_extract(metadata,'$.userId'),json_extract(metadata,'$.workId'),
                      json_extract(metadata,'$.roleId'),{class})
        WHERE resource_type='stand_in_message' AND json_valid(metadata)"
    ))
}

// Compare directly with json_each.value. The TEXT affinity of w.id would
// prevent SQLite from seeking past the user prefix of the expression index.
// Each probe seeks to a boundary in the same index. NULL role IDs inherit
// the work role. A single foreign, delegated or malformed record denies access.
static VISIBLE_TASKS: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    let class = ACCOUNT_CLASS.as_str();
    let messages = "SELECT 1 FROM loop_items INDEXED BY ix_stand_in_report_scope
        WHERE resource_type='stand_in_message' AND json_valid(metadata)
        AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.workId')=ids.value";
    let role = "json_extract(metadata,'$.roleId')";
    format!(
        "SELECT w.id,json_extract(w.metadata,'$.taskId')
        FROM json_each(?3) ids CROSS JOIN loop_items w ON w.id=ids.value
        WHERE w.resource_type='stand_in_work' AND json_extract(w.metadata,'$.userId')=?1
        AND json_extract(w.metadata,'$.roleId')=?2 AND json_type(w.metadata,'$.taskId')='text'
        AND EXISTS({messages})
        AND NOT EXISTS({messages} AND {role} < ?2)
        AND NOT EXISTS({messages} AND {role} > ?2)
        AND NOT EXISTS({messages} AND {role} IS NULL AND {class} > ?4)
        AND NOT EXISTS({messages} AND {role} = ?2 AND {class} > ?4)"
    )
});

impl LocalTaskStore {
    pub fn visible_stand_in_report_tasks(
        &self,
        user: i64,
        role: &str,
        settings: &Value,
        work_ids: &[&str],
    ) -> Result<HashMap<String, String>, TaskRuntimeError> {
        if work_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection()?;
        let legacy_allowed = super::personal_stand_in::matches_delegation_account(
            settings,
            &json!(role),
            &json!({}),
        );
        let mut statement = connection.prepare_cached(&VISIBLE_TASKS)?;
        let rows = statement.query_map(
            params![
                user,
                role,
                json!(work_ids).to_string(),
                i64::from(legacy_allowed)
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timing_requires_every_message_to_belong_to_the_visible_account() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        {
            let db = store.connection().unwrap();
            for (id, kind, data) in [
                ("a", "stand_in_work", json!({"taskId":"first"})),
                ("b", "stand_in_work", json!({"taskId":"mixed"})),
                ("m1", "stand_in_message", json!({"workId":"a","source":{}})),
                ("m2", "stand_in_message", json!({"workId":"b","source":{}})),
                (
                    "m3",
                    "stand_in_message",
                    json!({"workId":"b","source":{"delegated":true}}),
                ),
            ] {
                let mut record = data;
                record["userId"] = json!(7);
                record["roleId"] = json!("assistant");
                db.execute("INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES (?1,?2,?3,?4,?4)",params![id,kind,record.to_string(),now()]).unwrap();
            }
        }
        let visible = |user, role| {
            store
                .visible_stand_in_report_tasks(user, role, &json!({}), &["a", "b", "missing"])
                .unwrap()
        };
        assert_eq!(
            visible(7, "assistant"),
            HashMap::from([("a".into(), "first".into())])
        );
        assert!(visible(7, "other").is_empty());
        assert!(visible(8, "assistant").is_empty());

        let db = store.connection().unwrap();
        let steps = || {
            let mut stmt = db.prepare(&VISIBLE_TASKS).unwrap();
            let tasks: Vec<String> = stmt
                .query_map(params![7, "assistant", r#"["a"]"#, 1], |row| row.get(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(tasks, ["first"]);
            stmt.get_status(rusqlite::StatementStatus::VmStep)
        };
        let small = steps();
        db.execute("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1024)
            INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
            SELECT 'extra'||i,resource_type,metadata,created_at,updated_at FROM seq,loop_items WHERE id='m1'", []).unwrap();
        let large = steps();
        assert!(
            large <= small + 20,
            "report scope query grew from {small} to {large}"
        );
        for patch in [
            json!({"roleId":"z"}),
            json!({"roleId":"a"}),
            json!({"source":null}),
            json!({"roleId":null,"source":{"delegated":true}}),
        ] {
            db.execute("UPDATE loop_items SET metadata=json_patch((SELECT metadata FROM loop_items WHERE id='m1'),?1) WHERE id='extra1'", [patch.to_string()]).unwrap();
            let denied = db
                .prepare(&VISIBLE_TASKS)
                .unwrap()
                .query_row(params![7, "assistant", r#"["a"]"#, 1], |row| {
                    row.get::<_, String>(0)
                })
                .optional()
                .unwrap();
            assert!(denied.is_none());
        }
    }
}
