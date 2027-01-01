// SPDX-License-Identifier: Apache-2.0

//! Read a question, its continuation and the latest attempt in one statement.
//! Reading the batch first and the attempt later can report a question as a delivery.
use super::{current_execution, member_status};
use brz_mysql::{Json, Mysql, MysqlResult};
use serde_json::Value;
use std::collections::HashMap;

// Each assignment (or reply) owns a scope. New assignments allow one retry.
// The anchor is itself a candidate, so earlier attempts cannot win. Aggregate
// within the scope instead of sorting retries or walking the global PK backwards.
const LATEST: &str = "LEFT JOIN LATERAL (
    SELECT MAX(attempt.id) AS id FROM loop_item_executions attempt
    WHERE attempt.execution_scope=original.execution_scope
      AND attempt.id>=original.id
      AND attempt.loop_item_id=original.loop_item_id
      AND attempt.cloud_project_id=original.cloud_project_id
) latest ON TRUE
LEFT JOIN loop_item_executions e ON e.id=latest.id";

// Keep the detail view and provider lists on the same assignment snapshot.
// Filter after electing the latest attempt so a failed retry hides the old question.
fn assignment_rows(extra_columns: &str) -> String {
    format!(
        "JOIN JSON_TABLE(b.metadata, '$.dispatch_assignments[*]' COLUMNS(
    ord FOR ORDINALITY, {extra_columns} agent_id VARCHAR(128) PATH '$.agent_id',
    pending JSON PATH '$.pending_reply',
    initial_id BIGINT PATH '$.execution_id',
    continuation_id BIGINT PATH '$.continuation_execution_id'
)) j ON TRUE
LEFT JOIN loop_item_executions original
  ON original.id=COALESCE(j.continuation_id,j.initial_id)
 AND original.cloud_project_id=b.project_id AND original.loop_item_id=b.task_id
 {LATEST}"
    )
}

const CURRENT_QUESTION: &str = "j.pending->'$.execution_id'=e.id
    AND e.agent_id=j.agent_id
    AND e.status IN ('claimed','running','completed')
    AND b.metadata->>'$.activity_type'='manager_assignment'";

pub(crate) fn list_questions_sql(params: &str) -> String {
    let assignments = assignment_rows("");
    format!(
        "SELECT r.message_id, JSON_OBJECT('group',r.metadata->'$.group','round',r.metadata->'$.round',
           'pending_reply',r.metadata->'$.pending_reply',
           'manager_reply_comment_id',r.metadata->'$.manager_reply_comment_id',
           'member_questions',(
              SELECT JSON_ARRAYAGG(j.pending)
              FROM project_chat_messages b {assignments}
              WHERE b.message_id=r.metadata->>'$.last_batch'
                AND b.project_id=r.metadata->>'$.project_id' AND b.task_id=r.metadata->>'$.issue_id'
                AND JSON_CONTAINS_PATH(b.metadata,'one','$.dispatch_assignments[*].pending_reply')
                AND j.pending IS NOT NULL
                AND {CURRENT_QUESTION}
           ))
         FROM project_chat_messages r WHERE r.message_id IN ({params})
           AND r.message_type='coordination' AND r.status='active'
           AND (r.metadata->'$.pending_reply' IS NOT NULL OR r.metadata->'$.last_batch' IS NOT NULL)"
    )
}

pub(super) struct Snapshot {
    pub entries: Vec<Value>,
    pub agents: HashMap<i64, (i64, String)>,
}

impl Snapshot {
    pub async fn read(
        mysql: &impl Mysql,
        project: &str,
        issue: &str,
        batch: &str,
        include_details: bool,
    ) -> MysqlResult<Self> {
        // The round monitor only needs the execution ID for its barrier.
        let (stage_column, details) = if include_details {
            (
                "stage_id JSON PATH '$.workflow_stage_id',",
                format!(
                    "'workflow_stage_id',j.stage_id,'member_question',IF({CURRENT_QUESTION},j.pending,NULL),"
                ),
            )
        } else {
            ("", String::new())
        };
        let assignments = assignment_rows(&format!(
            "assignment_id JSON PATH '$.assignment_id', assignee_type JSON PATH '$.assignee_type',
             {stage_column}
             assignee_id JSON PATH '$.assignee_id', human_user_id JSON PATH '$.human_user_id',
             human_assignment_id JSON PATH '$.human_assignment_id', assignment_status JSON PATH '$.status',"
        ));
        let sql = format!(
            "SELECT JSON_OBJECT(
                'assignment_id',j.assignment_id, 'assignee_type',j.assignee_type,
                'assignee_id',COALESCE(j.assignee_id,j.human_user_id),
                'human_assignment_id',j.human_assignment_id,
                'execution_id',j.initial_id,'continuation_execution_id',j.continuation_id,
                'pending_reply',JSON_OBJECT('execution_id',j.pending->'$.execution_id'),
                {details} 'status',j.assignment_status
             ) AS entry_data, e.id, e.status
             FROM project_chat_messages b {assignments}
             WHERE b.message_id=? AND b.project_id=? AND b.task_id=? ORDER BY j.ord"
        );
        let rows: Vec<(Json<Value>, Option<i64>, Option<String>)> =
            mysql.fetch_all(sql, (batch, project, issue)).await?;
        let mut entries = Vec::with_capacity(rows.len());
        let mut agents = HashMap::with_capacity(rows.len());
        for (Json(entry), latest, status) in rows {
            if let (Some(id), Some(latest), Some(status)) =
                (current_execution(&entry), latest, status)
            {
                agents.insert(
                    id,
                    (latest, member_status(&entry, latest, &status).to_owned()),
                );
            }
            entries.push(entry);
        }
        Ok(Self { entries, agents })
    }
}

// Only the manager's admission paths already hold the batch lock. Reuse their
// metadata and query the latest attempt for all referenced anchors in one trip.
pub(super) async fn locked_attempts(
    mysql: &impl Mysql,
    project: &str,
    issue: &str,
    entries: &[Value],
) -> MysqlResult<HashMap<i64, (i64, String)>> {
    let ids = entries
        .iter()
        .filter_map(current_execution)
        .map(|id| id.to_string())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT original.id,e.id,e.status FROM loop_item_executions original {LATEST}
         WHERE original.cloud_project_id=? AND original.loop_item_id=?
         AND original.id IN ({}) AND e.id IS NOT NULL",
        ids.join(",")
    );
    let rows: Vec<(i64, i64, String)> = mysql.fetch_all(sql, (project, issue)).await?;
    Ok(rows
        .into_iter()
        .map(|(id, latest, status)| (id, (latest, status)))
        .collect())
}

// Never resolve the scope again when loading evidence. A later attempt must
// not supply the result for a different execution observed in the snapshot.
pub(super) async fn evidence(
    mysql: &impl Mysql,
    project: &str,
    issue: &str,
    latest: impl Iterator<Item = i64>,
) -> MysqlResult<HashMap<i64, Value>> {
    let ids = latest.map(|id| id.to_string()).collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT e.id, JSON_OBJECT('result',COALESCE(r.metadata->>'$.result',e.execution_payload->>'$.assignment_result'),'error',e.error_message,
        'dispatch',e.execution_payload->>'$.origin_context.dispatch_id',
        'round',e.execution_payload->>'$.origin_context.coordination_round_id',
        'assignment',e.execution_payload->>'$.origin_context.assignment_id')
         FROM loop_item_executions e
         LEFT JOIN loop_items r ON r.id=CONCAT('execution-result-',e.id)
            AND r.resource_type='execution_result' AND r.cloud_project_id=?
            AND r.loop_item_id=?
         WHERE e.cloud_project_id=? AND e.loop_item_id=? AND e.id IN ({})",
        ids.join(",")
    );
    let rows: Vec<(i64, Json<Value>)> = mysql
        .fetch_all(sql, (project, issue, project, issue))
        .await?;
    Ok(rows
        .into_iter()
        .map(|(id, Json(data))| (id, data))
        .collect())
}
