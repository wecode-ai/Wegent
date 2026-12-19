// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Rule history is addressed by project, rule, then reverse chronological run key.
use super::*;
use std::sync::LazyLock;

#[path = "local_automation_backfill.rs"]
mod backfill;

// The absolute internal path cannot collide with the relative project file
// namespace. Hex preserves exact rule identity even for names with separators.
pub(super) fn insert(connection: &Connection, run: &Value) -> Result<(), TaskRuntimeError> {
    backfill::preserve_boundary(connection, text(run, "projectId"), text(run, "createdAt"))?;
    connection.execute(
        "INSERT INTO loop_items
          (id,resource_type,cloud_project_id,path,metadata,created_at,updated_at)
         VALUES (?1,'automation_run',?2,
                 '/automation/' || hex(?3) || '/' || ?4 || '/' || ?1,?5,?4,?4)",
        params![
            text(run, "id"),
            text(run, "projectId"),
            text(run, "automationId"),
            text(run, "createdAt"),
            run.to_string()
        ],
    )?;
    Ok(())
}

// All conflicts for one creation share a timestamp and history boundary.
pub(super) fn insert_batch(
    connection: &Connection,
    project: &str,
    stamp: &str,
    runs: Vec<Value>,
) -> Result<(), TaskRuntimeError> {
    backfill::preserve_boundary(connection, project, stamp)?;
    connection.execute(
        "INSERT INTO loop_items
          (id,resource_type,cloud_project_id,path,metadata,created_at,updated_at)
         SELECT id,'automation_run',?1,
                '/automation/' || hex(rule) || '/' || ?2 || '/' || id,metadata,?2,?2
           FROM (SELECT json_extract(value,'$.id') AS id,
                        json_extract(value,'$.automationId') AS rule, value AS metadata
                   FROM json_each(?3))",
        params![project, stamp, Value::Array(runs).to_string()],
    )?;
    Ok(())
}

// All normal, resumed and retried attempts are linked in the transaction
// creating the execution. Status is always read from the execution itself.
pub(in crate::task_runtime::store) fn record_attempt(
    connection: &Connection,
    run: &str,
    execution: i64,
    issue: &str,
    project: &str,
    stamp: &str,
) -> Result<(), TaskRuntimeError> {
    let inserted = connection.execute(
        "INSERT INTO loop_items
           (id,resource_type,parent_id,sort_order,created_at,updated_at)
         SELECT 'automation-attempt:' || ?1,'automation_run_attempt',id,?1,?3,?3
           FROM loop_items
          WHERE id=?4 AND resource_type='automation_run' AND cloud_project_id=?2
            AND json_extract(metadata,'$.issueId')=?5",
        params![execution, project, stamp, run, issue],
    )?;
    if inserted != 1 {
        return Err(TaskRuntimeError::Invalid(
            "Automation run does not match the execution".into(),
        ));
    }
    Ok(())
}

// The page is materialized before looking up attempts. In particular, an
// unrelated rule or an unrelated execution of this same Issue costs no scan.
// The exclusive upper bound '0' immediately follows '/' in SQLite binary order.
static HISTORY: LazyLock<String> = LazyLock::new(|| {
    format!(
    "WITH {}, anchor AS MATERIALIZED (
        SELECT (SELECT coalesce(path,'') FROM loop_items
                 WHERE id=?3 AND resource_type='automation_run' AND cloud_project_id=?1
                   AND json_extract(metadata,'$.automationId')=?2) AS key
     ), readiness AS MATERIALIZED (
        SELECT boundary,(missing_keys AND (NOT ?5 OR (SELECT key FROM anchor)=''))
            OR (?4<0 AND EXISTS(SELECT 1 FROM loop_items INDEXED BY idx_loop_items_parent_type
                                WHERE parent_id=?1 AND resource_type='automation_history_issue')) AS blocked
          FROM backlog
     ), candidates AS MATERIALIZED (
        SELECT rowid AS position,id,metadata,created_at,json_extract(metadata,'$.issueId') AS issue_id
          FROM loop_items INDEXED BY idx_loop_items_project_path
         WHERE cloud_project_id=?1 AND resource_type='automation_run'
           AND path >= CASE WHEN ?5 THEN (SELECT key FROM anchor) ELSE '/automation/' || hex(?2) || '/' END
           AND path < CASE WHEN ?3 IS NULL THEN '/automation/' || hex(?2) || '0'
                           WHEN ?5 THEN (SELECT key FROM anchor) || '!'
                           ELSE (SELECT key FROM anchor) END
         ORDER BY path DESC
         LIMIT CASE WHEN (SELECT blocked FROM readiness) THEN 0 ELSE ?4 END
     ), coverage AS MATERIALIZED (
        SELECT blocked
            OR EXISTS(SELECT 1 FROM candidates c
                       CROSS JOIN loop_items ticket
                       WHERE c.position<=boundary AND ticket.id='automation-history:' || hex(?1) || '/' || hex(c.issue_id)
                         AND ticket.parent_id=?1 AND ticket.resource_type='automation_history_issue') AS pending
          FROM readiness
     ), runs AS MATERIALIZED (
        SELECT * FROM candidates WHERE NOT (SELECT pending FROM coverage)
     ), attempts AS MATERIALIZED (
        SELECT e.id,e.previous_execution_id,e.status,e.started_at,e.updated_at,e.completed_at,
               CAST(r.id AS TEXT) AS run_id
          FROM runs r
         CROSS JOIN loop_items a INDEXED BY idx_loop_items_parent_type
         CROSS JOIN loop_item_executions e
         WHERE a.parent_id=r.id AND a.resource_type='automation_run_attempt'
           AND e.id=a.sort_order AND e.loop_item_id=r.issue_id AND e.cloud_project_id=?1
     ), states AS MATERIALIZED (
        SELECT run_id,MAX(id) AS latest,MIN(started_at) AS started_at,
               MAX(updated_at) AS updated_at,MAX(completed_at) AS completed_at,
               MAX(status IN ('running','claimed','cancel_requested')) AS running,
               MAX(status='failed') AS failed,MAX(status='cancelled') AS cancelled,
               MAX(status IN ('queued','pending_approval','waiting_runtime')) AS queued
          FROM attempts
         WHERE id NOT IN (SELECT previous_execution_id FROM attempts WHERE previous_execution_id IS NOT NULL)
         GROUP BY run_id
     )
     SELECT r.metadata,
            CASE WHEN json_extract(t.metadata,'$.workflow.automation_run_id')=r.id
                 THEN json_extract(t.metadata,'$.workflow') END,
            s.latest,s.running,s.failed,s.cancelled,s.queued,
            e.runtime_task_id,e.runtime_device_id,e.error_message,
            s.started_at,s.updated_at,s.completed_at,b.pending,
            ?3 IS NOT NULL AND (SELECT key FROM anchor) IS NULL AS invalid_cursor,
            CASE WHEN json_type(r.metadata,'$.creationSelection')='object' AND {available}
                 THEN (SELECT version FROM loop_items
                        WHERE id=?1 AND resource_type='project' AND deleted_at IS NULL)
            END AS available_project_version,
            t.version AS issue_version,
            t.priority AS issue_priority,
            CASE WHEN json_type(r.metadata,'$.creationSelection')='object'
                 THEN json_extract(t.metadata,'$.tags') END AS issue_tags
       FROM coverage b
       LEFT JOIN runs r ON TRUE
       LEFT JOIN loop_items t ON t.id=r.issue_id AND t.cloud_project_id=?1
        AND t.resource_type='task' AND t.deleted_at IS NULL
       LEFT JOIN states s ON s.run_id=r.id
       LEFT JOIN loop_item_executions e ON e.id=s.latest
      ORDER BY r.created_at DESC,r.id DESC",backfill::BACKLOG,available=selection::AVAILABLE)
});

impl LocalTaskStore {
    pub fn list_project_automation_runs(
        &self,
        project_id: &str,
        rule_id: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        self.automation_history(project_id, rule_id, None, -1, false)
    }

    pub fn project_automation_run_page(
        &self,
        project_id: &str,
        rule_id: &str,
        before_run_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<Value>, Option<String>), TaskRuntimeError> {
        let count = i64::try_from(limit)
            .ok()
            .filter(|n| *n > 0)
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| {
                TaskRuntimeError::Invalid("Expected a positive history page size".into())
            })?;
        let mut page = self.automation_history(project_id, rule_id, before_run_id, count, false)?;
        let next = if page.len() > limit {
            page.pop();
            Some(text(&page[limit - 1], "id").to_owned())
        } else {
            None
        };
        Ok((page, next))
    }

    pub(super) fn automation_run_state(
        &self,
        project: &str,
        run: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        self.automation_history(
            project,
            text(run, "automationId"),
            Some(text(run, "id")),
            1,
            true,
        )?
        .pop()
        .ok_or_else(|| TaskRuntimeError::Invalid("automation run not found".into()))
    }

    fn automation_history(
        &self,
        project: &str,
        rule: &str,
        anchor: Option<&str>,
        limit: i64,
        exact: bool,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let read = || self.read_automation_history(project, rule, anchor, limit, exact);
        if let Some(page) = read()? {
            return Ok(page);
        }
        if backfill::try_small_batch(self.path(), project)? {
            if let Some(page) = read()? {
                return Ok(page);
            }
        }
        backfill::start(self.path(), project)?;
        Err(TaskRuntimeError::AutomationHistoryIndexing)
    }

    fn read_automation_history(
        &self,
        project: &str,
        rule: &str,
        anchor: Option<&str>,
        limit: i64,
        exact: bool,
    ) -> Result<Option<Vec<Value>>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare_cached(&HISTORY)?;
        let mut rows = statement.query(params![project, rule, anchor, limit, exact])?;
        let mut page = Vec::new();
        let current_project = std::cell::OnceCell::new();
        let mut current_rule = None;
        while let Some(row) = rows.next()? {
            if row.get::<_, bool>(14)? {
                return Err(TaskRuntimeError::Invalid(
                    "Invalid automation history cursor".into(),
                ));
            }
            if row.get::<_, bool>(13)? {
                // Never report partial states or mutate a run before all of
                // its attempts are linked. The caller can reuse the same cursor.
                return Ok(None);
            }
            if !matches!(row.get_ref(0)?, rusqlite::types::ValueRef::Null) {
                let mut run = run_state(row)?;
                if let Some(choice) = run
                    .as_object_mut()
                    .and_then(|run| run.remove("creationSelection"))
                {
                    let retryable = match row.get::<_, Option<i64>>(15)? {
                        None => false,
                        // Agents and their project bindings can be archived without a
                        // project version bump. Only direct human choices are static.
                        Some(version)
                            if choice["targetKind"] == "human"
                                && choice["revision"].is_string()
                                && choice["projectVersion"] == version
                                && choice["issueVersion"]
                                    == row.get::<_, i64>("issue_version")? =>
                        {
                            true
                        }
                        Some(_) => {
                            // Recheck edited Issues and projects, including old choices that
                            // predate filter enforcement. Resolve the rule once per page.
                            if current_rule.is_none() {
                                let loaded = get_item_from(&connection, project, "project")?
                                    .ok_or(TaskRuntimeError::ProjectNotFound)?;
                                let project = current_project.get_or_init(|| loaded);
                                let candidate =
                                    rules(project).iter().find(|item| text(item, "id") == rule);
                                current_rule =
                                    Some(selection::Current::new(&connection, project, candidate)?);
                            }
                            match current_rule.as_ref().and_then(Option::as_ref) {
                                Some(current) => current.matches(text(&choice, "revision"), row)?,
                                None => false,
                            }
                        }
                    };
                    run["retryable"] = json!(retryable);
                }
                page.push(run);
            }
        }
        Ok(Some(page))
    }
}

fn run_state(row: &Row<'_>) -> Result<Value, TaskRuntimeError> {
    let mut run: Value = serde_json::from_str(&row.get::<_, String>(0)?)
        .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
    let workflow: Value = row
        .get::<_, Option<String>>(1)?
        .map(|raw| serde_json::from_str(&raw))
        .transpose()
        .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?
        .unwrap_or_default();
    let workflow_pending = workflow["cancelled"] != true
        && workflow["nodes"].as_array().is_some_and(|nodes| {
            nodes
                .iter()
                .any(|node| !matches!(text(node, "status"), "completed" | "forced_completed"))
        });
    if row.get::<_, Option<i64>>(2)?.is_none() {
        if workflow_pending && text(&run, "status") == "queued" {
            run["status"] = json!("running");
        }
        return Ok(run);
    }
    let workflow_error = workflow["error"].as_str();
    let status = if row.get::<_, bool>(3)? {
        "running"
    } else if text(&run, "status") == "cancelled" {
        "cancelled"
    } else if workflow_error.is_some() || row.get::<_, bool>(4)? {
        "failed"
    } else if row.get::<_, bool>(5)? {
        "cancelled"
    } else if row.get::<_, bool>(6)? {
        "queued"
    } else if workflow_pending {
        "running"
    } else {
        "succeeded"
    };
    run["status"] = json!(status);
    run["taskId"] = json!(row.get::<_, Option<String>>(7)?);
    run["deviceId"] = json!(row.get::<_, Option<String>>(8)?);
    let error: String = row.get(9)?;
    if !error.is_empty() {
        run["error"] = json!(error);
    } else if let Some(error) = workflow_error {
        run["error"] = json!(error);
    }
    run["startedAt"] = json!(row.get::<_, Option<String>>(10)?);
    run["updatedAt"] = json!(row.get::<_, String>(11)?);
    if !matches!(status, "succeeded" | "failed" | "cancelled") {
        run["completedAt"] = Value::Null;
    } else if run["completedAt"].is_null() {
        run["completedAt"] = json!(row.get::<_, Option<String>>(12)?);
    }
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::StatementStatus::VmStep;

    fn page_steps(connection: &Connection, project: &str) -> i32 {
        let mut statement = connection.prepare(&HISTORY).unwrap();
        let mut page = statement
            .query(params![project, "review/day", None::<&str>, 3, false])
            .unwrap();
        assert!(page.next().unwrap().is_some());
        while page.next().unwrap().is_some() {}
        drop(page);
        statement.get_status(VmStep)
    }

    #[test]
    fn interrupted_history_build_preserves_equal_time_pages_and_skips_unrelated_work() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("history.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(serde_json::from_value(json!({"name":"History"})).unwrap())
            .unwrap()
            .id;
        let stamp = "2026-11-12T07:00:00Z";
        store.connection().unwrap().execute(
            "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<130)
             INSERT INTO loop_items(id,resource_type,cloud_project_id,metadata,created_at,updated_at)
             SELECT printf('old-%03d',n),'automation_run',?1,
                    json_object('id',printf('old-%03d',n),'automationId','review/day',
                                'issueId','issue-a','status','succeeded'),?2,?2 FROM seq",
            params![project, stamp],
        ).unwrap();
        backfill::advance(&mut store.connection().unwrap(), &project, false).unwrap();
        insert(
            &store.connection().unwrap(),
            &json!({"id":"new-001","projectId":project,
            "automationId":"review","issueId":"issue-a","createdAt":stamp,"status":"succeeded"}),
        )
        .unwrap();
        // Only the last attempt belongs to this run. Until it is linked a
        // partial projection would incorrectly report the stored success.
        store.connection().unwrap().execute(
            "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<513)
             INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,status,execution_payload,created_at,updated_at)
             SELECT 'issue-a',?1,'runner','failed',
                    CASE WHEN n=513 THEN json_object('automation_run_id','old-130') END,?2,?2 FROM seq",
            params![project, stamp],
        ).unwrap();
        let before_build = store
            .project_migration_snapshot(&project)
            .unwrap()
            .fingerprint;
        drop(store);

        let store = LocalTaskStore::open(&path).unwrap();
        // A competing writer cannot force a history read to wait for a write
        // lock. Existing cursors and mutations must never see a partial page.
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        let pending = store.project_automation_run_page(&project, "review/day", None, 2);
        assert!(matches!(
            pending,
            Err(TaskRuntimeError::AutomationHistoryIndexing)
        ));
        let cancelled = store.cancel_project_automation_run(&project, "old-130");
        assert!(matches!(
            cancelled,
            Err(TaskRuntimeError::AutomationHistoryIndexing)
        ));
        let indexed = store
            .cancel_project_automation_run(&project, "new-001")
            .unwrap();
        assert_eq!(indexed["run"]["status"], "succeeded");
        writer.execute_batch("COMMIT").unwrap();
        backfill::wait_for_build(&path, &project);
        let (first, before) = store
            .project_automation_run_page(&project, "review/day", None, 2)
            .unwrap();
        assert_eq!(first[0]["id"], "old-130");
        assert_eq!(first[0]["status"], "failed");
        assert_eq!(before.as_deref(), Some("old-129"));
        let (next, end) = store
            .project_automation_run_page(&project, "review/day", before.as_deref(), 128)
            .unwrap();
        assert_eq!(next[0]["id"], "old-128");
        assert_eq!(next.last().unwrap()["id"], "old-001");
        assert!(end.is_none());
        assert_eq!(
            before_build,
            store
                .project_migration_snapshot(&project)
                .unwrap()
                .fingerprint
        );
        assert!(store
            .project_automation_run_page(&project, "review", before.as_deref(), 1)
            .is_err());

        let connection = store.connection().unwrap();
        let baseline = page_steps(&connection, &project);
        connection.execute(
            "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,agent_id,status,created_at,updated_at)
             SELECT 'issue-a',?1,'runner','completed',created_at,updated_at FROM loop_items
              WHERE resource_type='automation_run'",
            [&project],
        ).unwrap();
        connection.execute(
            "INSERT INTO loop_items(id,resource_type,cloud_project_id,path,metadata,created_at,updated_at)
             SELECT 'copy-' || id,'automation_run',?1,'/automation/' || hex('review') || '/' || created_at || '/copy-' || id,
                    json_set(metadata,'$.automationId','review'),created_at,updated_at FROM loop_items
              WHERE resource_type='automation_run'",
            [&project],
        ).unwrap();
        let after = page_steps(&connection, &project);
        assert!(
            after <= baseline + 100,
            "history page grew from {baseline} to {after} VM steps"
        );
    }
}
