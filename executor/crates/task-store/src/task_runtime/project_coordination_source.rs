//! Transactional routing changes for native SQLite projects.
use super::*;

const PAGE_SIZE: usize = 100;

#[derive(Debug, PartialEq, Eq)]
pub struct ProjectCoordinationChange {
    pub sequence: i64,
    pub kind: String,
    pub issue_id: String,
    pub entity_id: String,
}

struct Source {
    table: &'static str,
    project: &'static str,
    issue: &'static str,
    entity: &'static str,
    kind: &'static str,
    qualifies: &'static str,
    changes: &'static str,
}

const SOURCES: [Source; 3] = [
    Source {
        table: "loop_items",
        project: "cloud_project_id",
        issue: "id",
        entity: "id",
        kind: "issue",
        qualifies: " AND {row}.resource_type = 'task'",
        changes: "NEW.version IS NOT OLD.version OR NEW.status IS NOT OLD.status
                   OR NEW.deleted_at IS NOT OLD.deleted_at
                   OR NEW.assignee_agent_id IS NOT OLD.assignee_agent_id
                   OR NEW.assignee_user_id IS NOT OLD.assignee_user_id",
    },
    Source {
        table: "loop_item_comments",
        project: "project_id",
        issue: "task_id",
        entity: "message_id",
        kind: "comment",
        qualifies: "",
        changes: "NEW.updated_at IS NOT OLD.updated_at OR NEW.content IS NOT OLD.content
                   OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.status IS NOT OLD.status",
    },
    Source {
        table: "loop_item_executions",
        project: "cloud_project_id",
        issue: "loop_item_id",
        entity: "loop_item_id",
        kind: "issue",
        qualifies: "",
        changes: "NEW.status IS NOT OLD.status OR NEW.approval_status IS NOT OLD.approval_status",
    },
];

impl Source {
    fn eligible(&self, row: &str) -> String {
        format!(
            "{row}.{project} IS NOT NULL {qualifies}",
            project = self.project,
            qualifies = self.qualifies.replace("{row}", row),
        )
    }

    fn record(&self, row: &str, condition: &str) -> String {
        let project = self.project;
        let issue = self.issue;
        let entity = self.entity;
        let kind = self.kind;
        format!(
            "INSERT INTO project_coordination_clock(project_id, seq)
             SELECT {row}.{project}, 1 WHERE {condition}
             ON CONFLICT(project_id) DO UPDATE SET seq = seq + 1;
             INSERT INTO project_coordination_changes(project_id, kind, entity_id, issue_id, seq)
             SELECT project_id, '{kind}', {row}.{entity}, {row}.{issue}, seq
             FROM project_coordination_clock
             WHERE project_id = {row}.{project} AND ({condition})
             ON CONFLICT(project_id, kind, entity_id) DO UPDATE
             SET issue_id = excluded.issue_id, seq = excluded.seq;"
        )
    }

    fn triggers(&self) -> String {
        let table = self.table;
        let old = self.eligible("OLD");
        let new = self.eligible("NEW");
        let moved = format!(
            "OLD.{project} IS NOT NEW.{project} OR OLD.{issue} IS NOT NEW.{issue}
             OR OLD.{entity} IS NOT NEW.{entity}",
            project = self.project,
            issue = self.issue,
            entity = self.entity,
        );
        let removed = format!("({old}) AND (({moved}) OR NOT ({new}))");
        let changed = format!(
            "({new}) AND (({moved}) OR NOT ({old}) OR ({}))",
            self.changes
        );
        format!(
            "CREATE TRIGGER IF NOT EXISTS project_coordination_{table}_insert
             AFTER INSERT ON {table} WHEN {new} BEGIN {insert} END;
             CREATE TRIGGER IF NOT EXISTS project_coordination_{table}_delete
             AFTER DELETE ON {table} WHEN {old} BEGIN {delete} END;
             CREATE TRIGGER IF NOT EXISTS project_coordination_{table}_update
             AFTER UPDATE ON {table} WHEN ({removed}) OR ({changed}) BEGIN
             {remove_old}
             {write_new}
             END;",
            insert = self.record("NEW", &new),
            delete = self.record("OLD", &old),
            remove_old = self.record("OLD", &removed),
            write_new = self.record("NEW", &changed),
        )
    }
}

pub(super) fn ensure_schema(connection: &Connection) -> Result<(), rusqlite::Error> {
    let tx = connection.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_coordination_clock(
            project_id TEXT PRIMARY KEY,
            seq INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_coordination_changes(
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            issue_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            PRIMARY KEY(project_id, kind, entity_id)
         ) WITHOUT ROWID;
         CREATE UNIQUE INDEX IF NOT EXISTS ix_project_coordination_changes_seq
             ON project_coordination_changes(project_id, seq);
         CREATE INDEX IF NOT EXISTS ix_project_coordination_legacy_issues
             ON loop_items(cloud_project_id, id)
             WHERE resource_type = 'task' AND deleted_at IS NULL;
         CREATE INDEX IF NOT EXISTS ix_project_coordination_legacy_comments
             ON loop_item_comments(project_id, id)
             WHERE deleted_at IS NULL AND sequence_number > 0;
         CREATE INDEX IF NOT EXISTS ix_loop_item_executions_latest
             ON loop_item_executions(loop_item_id, id DESC);
         CREATE TABLE IF NOT EXISTS project_router_legacy_seen(
            context_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            PRIMARY KEY(context_id, event_id)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS project_router_pending(
            context_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            source_entity TEXT NOT NULL,
            due INTEGER NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY(context_id, event_id),
            UNIQUE(context_id, source_entity)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS ix_project_router_pending_due
            ON project_router_pending(context_id, due, event_id);
         CREATE TABLE IF NOT EXISTS project_router_receipts(
            context_id TEXT NOT NULL,
            snapshot_id TEXT NOT NULL,
            receipt TEXT NOT NULL,
            PRIMARY KEY(context_id, snapshot_id)
         ) WITHOUT ROWID;",
    )?;
    for source in SOURCES {
        tx.execute_batch(&source.triggers())?;
    }
    tx.commit()
}

pub(super) fn watermark(connection: &Connection, project_id: &str) -> Result<i64, rusqlite::Error> {
    connection
        .query_row(
            "SELECT seq FROM project_coordination_clock WHERE project_id = ?1",
            [project_id],
            |row| row.get(0),
        )
        .optional()
        .map(|seq| seq.unwrap_or(0))
}

impl LocalTaskStore {
    /// The binding fences a page to the currently enabled owner and device.
    pub fn project_coordination_changes(
        &self,
        project_id: &str,
        group_id: &str,
        binding: &Value,
        after: i64,
    ) -> Result<Vec<ProjectCoordinationChange>, TaskRuntimeError> {
        let connection = self.connection()?;
        let tx = connection.unchecked_transaction()?;
        read_changes(&tx, project_id, group_id, binding, after)
    }
}

pub(super) fn read_changes(
    connection: &Connection,
    project_id: &str,
    group_id: &str,
    binding: &Value,
    after: i64,
) -> Result<Vec<ProjectCoordinationChange>, TaskRuntimeError> {
    let start = validate_binding(connection, project_id, group_id, binding)?;
    read_changes_after(connection, project_id, after.max(start))
}

pub(super) fn read_changes_after(
    connection: &Connection,
    project_id: &str,
    after: i64,
) -> Result<Vec<ProjectCoordinationChange>, TaskRuntimeError> {
    let mut query = connection.prepare(
        "SELECT seq, kind, issue_id, entity_id FROM project_coordination_changes
             WHERE project_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
    )?;
    let rows = query.query_map(params![project_id, after, PAGE_SIZE], |row| {
        Ok(ProjectCoordinationChange {
            sequence: row.get(0)?,
            kind: row.get(1)?,
            issue_id: row.get(2)?,
            entity_id: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(super) fn validate_binding(
    connection: &Connection,
    project_id: &str,
    group_id: &str,
    binding: &Value,
) -> Result<i64, TaskRuntimeError> {
    let project = get_item_from(connection, project_id, "project")?
        .ok_or(TaskRuntimeError::ProjectNotFound)?;
    let provider = task_provider(&project)?;
    if provider != TaskProviderKind::Local {
        return Err(TaskRuntimeError::UnsupportedProvider(format!(
            "{provider:?}"
        )));
    }
    let current = &project.metadata["projectCoordination"][group_id];
    if current["enabled"] != true || current != binding {
        return Err(TaskRuntimeError::VersionConflict);
    }
    current.get("sourceStartSeq").map_or(Ok(0), |start| {
        start.as_i64().ok_or(TaskRuntimeError::VersionConflict)
    })
}
