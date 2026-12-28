// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn issue_summary(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut summary = json!({
        "id": row.get::<_, String>(0)?,
        "cloud_project_id": row.get::<_, String>(1)?,
        "sequence_number": row.get::<_, Option<i64>>(2)?.unwrap_or_default(),
        "parent_id": row.get::<_, Option<String>>(3)?,
        "title": row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        "status": row.get::<_, Option<String>>(5)?.unwrap_or_default(),
        "version": row.get::<_, i64>(6)?,
        "can_edit": true,
        "can_view_detail": true,
        "detail_loaded": false,
    });
    if let Some(name) = row.get::<_, Option<String>>(7)? {
        summary["project_name"] = Value::String(name);
    }
    Ok(summary)
}

pub(super) fn require_parent(
    connection: &Connection,
    project_id: &str,
    parent_id: &str,
    moving_task_id: Option<&str>,
) -> Result<(), TaskRuntimeError> {
    // Both writes run under BEGIN IMMEDIATE. Walk by primary key, including archived
    // ancestors, so restoring a project or Issue cannot complete a hidden cycle.
    let (found, cycle): (bool, bool) = connection.query_row(
        "WITH RECURSIVE ancestors(id, parent_id) AS (
             SELECT i.id, i.parent_id FROM loop_items i
             JOIN loop_items p ON p.id=i.cloud_project_id
             WHERE i.id=?1 AND i.resource_type='task' AND i.deleted_at IS NULL
               AND p.resource_type='project' AND p.deleted_at IS NULL
               AND COALESCE(json_extract(p.metadata,'$.task_provider'),'local')='local'
               AND (p.id=?2 OR (p.id!=?4 AND ?2!=?4))
             UNION
             SELECT i.id, i.parent_id FROM ancestors a JOIN loop_items i ON i.id=a.parent_id
             WHERE ?3 IS NOT NULL AND i.resource_type='task'
         )
         SELECT EXISTS(SELECT 1 FROM ancestors),
                EXISTS(SELECT 1 FROM ancestors WHERE id=?3)",
        params![
            parent_id,
            project_id,
            moving_task_id,
            DEFAULT_WORK_ITEM_PROJECT_ID
        ],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if !found {
        return Err(TaskRuntimeError::Invalid("parent task not found".into()));
    }
    if cycle {
        return Err(TaskRuntimeError::Invalid(
            "task hierarchy cannot contain a cycle".into(),
        ));
    }
    Ok(())
}

impl LocalTaskStore {
    /// Use the board index order without reading descriptions, metadata, runner
    /// histories or execution state for the Issue picker.
    pub fn hierarchy_candidates(&self, project: &str) -> Result<Value, TaskRuntimeError> {
        if project == DEFAULT_WORK_ITEM_PROJECT_ID
            || task_provider(&self.get_project(project)?)? != TaskProviderKind::Local
        {
            return Err(TaskRuntimeError::ProjectNotFound);
        }
        let connection = self.connection()?;
        let mut statement = connection.prepare_cached(
            "SELECT id,cloud_project_id,sequence_number,parent_id,title,status,version,NULL
             FROM loop_items INDEXED BY ix_loop_items_board_projection
             WHERE cloud_project_id=?1 AND resource_type='task' AND deleted_at IS NULL
             ORDER BY sort_order, updated_at DESC, id",
        )?;
        let rows = statement.query_map([project], issue_summary)?;
        Ok(Value::Array(rows.collect::<Result<Vec<_>, _>>()?))
    }

    /// Dispatches with project-scoped authority may name only an Issue in that
    /// project. External providers resolve their own project-relative IDs.
    pub fn require_scoped_parent(
        &self,
        project: &str,
        parent: &str,
    ) -> Result<(), TaskRuntimeError> {
        let valid: bool = self.connection()?.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM loop_items p
                 WHERE p.id=?1 AND p.resource_type='project' AND p.deleted_at IS NULL
                   AND (COALESCE(json_extract(p.metadata,'$.task_provider'),'local')!='local'
                     OR EXISTS(SELECT 1 FROM loop_items i
                               WHERE i.id=?2 AND i.cloud_project_id=p.id
                                 AND i.resource_type='task' AND i.deleted_at IS NULL))
             )",
            params![project, parent],
            |row| row.get(0),
        )?;
        valid.then_some(()).ok_or(TaskRuntimeError::TaskNotFound)
    }

    /// Detail-only projection. Never embed another project's content in a board
    /// snapshot, runtime context or delegated agent's task response.
    pub fn related_issues(&self, project: &str, task: &str) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut statement = connection.prepare_cached(
            "WITH source AS (
                 SELECT id,parent_id FROM loop_items
                 WHERE id=?1 AND cloud_project_id=?2 AND resource_type='task' AND deleted_at IS NULL
             ), related(id) AS (
                 SELECT parent_id FROM source WHERE parent_id IS NOT NULL
                 UNION ALL
                 SELECT c.id FROM source s CROSS JOIN loop_items c INDEXED BY idx_loop_items_parent_type
                 WHERE c.parent_id=s.id AND c.resource_type='task' AND c.deleted_at IS NULL
             )
             SELECT i.id,i.cloud_project_id,i.sequence_number,
                    CASE WHEN i.parent_id=?1 THEN ?1 END,i.title,i.status,i.version,p.name
             FROM related r CROSS JOIN loop_items i ON i.id=r.id
             CROSS JOIN loop_items p ON p.id=i.cloud_project_id
             WHERE i.resource_type='task' AND i.deleted_at IS NULL
               AND p.resource_type='project' AND p.deleted_at IS NULL
               AND (p.id=?2 OR (p.id!=?3 AND ?2!=?3))",
        )?;
        let rows = statement.query_map(
            params![task, project, DEFAULT_WORK_ITEM_PROJECT_ID],
            issue_summary,
        )?;
        Ok(Value::Array(rows.collect::<Result<Vec<_>, _>>()?))
    }
}
