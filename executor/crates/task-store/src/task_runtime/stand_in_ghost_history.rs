use super::*;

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
) -> Result<Vec<Value>, TaskRuntimeError> {
    let mut history = vec![json!({
        "id":latest.id, "iteration":iterations, "evaluatedAt":latest.evaluated_at,
        "status":status, "baselineScore":comparison["baselineScore"],
        "candidateScore":comparison["candidateScore"]
    })];
    let mut statement = db.prepare(
        "SELECT id,sequence_number,created_at,status,
                json_extract(metadata,'$.comparison.baselineScore'),
                json_extract(metadata,'$.comparison.candidateScore')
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
            "candidateScore":row.get::<_,Option<f64>>(5)?
        }));
    }
    Ok(history)
}
