use super::*;

pub(in super::super) fn forget_evidence(
    connection: &Connection,
    user: i64,
    case_id: &str,
) -> Result<(), TaskRuntimeError> {
    forget_evidence_batch(connection, user, &json!([case_id]).to_string())
}

/// Invalidate every dependent evaluation once for a page of evicted case IDs.
pub(in super::super) fn forget_evidence_batch(
    connection: &Connection,
    user: i64,
    case_ids_json: &str,
) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "UPDATE loop_items
        SET status=CASE WHEN status='pending' THEN 'obsolete' ELSE status END,
            metadata=CASE WHEN status='pending' THEN json_object('roleId',json_extract(metadata,'$.roleId'),'sampling',json_extract(metadata,'$.sampling'))
                ELSE json_remove(metadata,'$.judgments','$.evidence') END,updated_at=?3
        WHERE resource_type='ghost_evaluation' AND user_id=?1
            AND (status='pending' OR (status='unchanged' AND json_type(metadata,'$.judgments')='array'))
            AND EXISTS (
        SELECT 1 FROM json_each(metadata,'$.evidence') WHERE json_extract(value,'$.id') IN (SELECT value FROM json_each(?2)))",
        params![user, case_ids_json, now()],
    )?;
    Ok(())
}

pub(super) fn evaluation_count(db: &Connection, owner: &str) -> Result<i64, TaskRuntimeError> {
    // Only evaluations created before iteration numbers were stored need to be counted.
    Ok(db.query_row(
        "SELECT COUNT(*) FROM loop_items WHERE resource_type='ghost_evaluation' AND name=?1",
        [owner],
        |row| row.get(0),
    )?)
}

/// The latest evaluation was already checked for evidence visibility in this transaction.
/// Older rounds expose only aggregate results, never case data or saved prompts.
pub(super) fn recent(
    db: &Connection,
    owner: &str,
    iterations: i64,
    latest: &EvaluationRow,
    status: &str,
    comparison: &Value,
    blocked_by: Option<&Value>,
) -> Result<Vec<Value>, TaskRuntimeError> {
    let mut history = vec![json!({
        "id":latest.id, "iteration":iterations, "evaluatedAt":latest.evaluated_at,
        "status":status, "baselineScore":comparison["baselineScore"],
        "candidateScore":comparison["candidateScore"], "blockedBy":blocked_by
    })];
    let mut statement = db.prepare(
        "SELECT id,sequence_number,created_at,status,
                json_extract(metadata,'$.comparison.baselineScore'),
                json_extract(metadata,'$.comparison.candidateScore'),
                (SELECT value ->> 'verdict' FROM json_each(loop_items.metadata,'$.judgments')
                 WHERE value ->> 'verdict' IN ('baseline_better','duplicate','insufficient') LIMIT 1)
         FROM loop_items WHERE resource_type='ghost_evaluation' AND name=?1
         ORDER BY rowid DESC LIMIT 9 OFFSET 1",
    )?;
    let mut rows = statement.query([owner])?;
    while let Some(row) = rows.next()? {
        let iteration = row
            .get::<_, Option<i64>>(1)?
            .unwrap_or(iterations - history.len() as i64);
        history.push(json!({
            "id":row.get::<_,String>(0)?, "iteration":iteration,
            "evaluatedAt":row.get::<_,String>(2)?, "status":row.get::<_,String>(3)?,
            "baselineScore":row.get::<_,Option<f64>>(4)?,
            "candidateScore":row.get::<_,Option<f64>>(5)?,
            "blockedBy":row.get::<_,Option<String>>(6)?
        }));
    }
    Ok(history)
}
