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
                (SELECT COALESCE(MAX(CASE WHEN value ->> 'verdict' IN ('baseline_better','insufficient')
                                         THEN value ->> 'verdict' END),
                                 json_extract(loop_items.metadata,'$.sampling.coverageGap'),
                                 MAX(CASE WHEN value ->> 'verdict' = 'duplicate' THEN 'duplicate' END))
                 FROM json_each(loop_items.metadata,'$.judgments'))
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

impl LocalTaskStore {
    pub fn ghost_learning_report(
        &self,
        user: i64,
        device: &str,
        role: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        let mut db = self.connection()?;
        ensure_report_index(&db)?;
        let tx = db.transaction()?;
        let mut settings = read_personal(&tx, user, device)?;
        if !role_device_matches(&settings, role, device) {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let owner = owner_key(user, device, role);
        let (revision, last_accepted_score) =
            latest_applied_ghost_on(&tx, &mut settings, &owner, role)?;
        let Some(row) = latest_evaluation(&tx, &owner)? else {
            return Ok(json!({"iterations":0,"history":[],"latest":null,"revision":revision}));
        };
        let iterations = match row.iteration {
            Some(count) => count,
            None => history::evaluation_count(&tx, &owner)?,
        };
        let data: Value =
            serde_json::from_str(&row.metadata).map_err(|_| invalid("Invalid Ghost evaluation"))?;
        let stale = row.status == "pending"
            && visible_cases(&tx, user, device, role, &data["evidence"])?.is_none();
        let status = if stale { "obsolete" } else { &row.status };
        let comparison = if stale {
            &Value::Null
        } else {
            &data["comparison"]
        };
        let judgments = if data["judgments"].is_array()
            && visible_cases(&tx, user, device, role, &data["evidence"])?.is_some()
        {
            &data["judgments"]
        } else {
            &Value::Null
        };
        let decisions = judgments.as_array().map(Vec::as_slice).unwrap_or_default();
        let blocker = decisions.iter().rfind(|row| {
            matches!(
                row["verdict"].as_str(),
                Some("baseline_better" | "insufficient" | "duplicate")
            )
        });
        let blocked_by = blocker.map(|row| {
            data["sampling"]
                .get("coverageGap")
                .unwrap_or(&row["verdict"])
        });
        let excluded = sampling::excluded_cases(&data["sampling"]["excluded"]).count();
        let checked = comparison["sampleCount"]
            .as_u64()
            .map(|count| count as usize + excluded)
            .unwrap_or_else(|| {
                decisions
                    .iter()
                    .filter(|row| row["round"] == "initial")
                    .count()
            });
        let current = prompt_digest(&identity(&mut settings, role)?["prompt"]);
        let current_score = if comparison["baselinePrompt"] == current {
            comparison["baselineScore"].as_f64()
        } else if status == "accepted" && comparison["candidatePrompt"] == current {
            comparison["candidateScore"].as_f64()
        } else {
            previous_score(&tx, &owner, &current)?
        };
        Ok(json!({
            "iterations":iterations,"revision":revision,"lastAcceptedScore":last_accepted_score,
            "history":history::recent(&tx, &owner, iterations, &row, status, comparison, blocked_by)?,
            "latest":{"status":status,"evaluatedAt":row.evaluated_at,"currentScore":current_score,
                "blockedBy":blocked_by,"blockReason":blocker.map(|row| &row["reason"]),
                "excludedCount":excluded,"checked":checked,
                "pendingProposalId":(status == "pending").then_some(row.id),
                "baselineScore":comparison["baselineScore"],"candidateScore":comparison["candidateScore"],
                "sampleCount":comparison["sampleCount"],"dimensions":comparison["dimensions"],"judgments":judgments}
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_tracks_the_decisive_judgment_after_an_exclusion() {
        let (_root, store, settings, mut evidence) = super::super::tests::training_fixture();
        let version = settings["version"].as_i64().unwrap();
        for (i, blocker) in ["missing_new", "baseline_better"].into_iter().enumerate() {
            let scene = format!("extra-{i}");
            let memory = store.save_verified_training_memory(7, "mac", json!({
                "content":scene, "scope":{"kind":"personal"},
                "evidence":{"taskId":scene,"messageId":scene,"trainingCase":{
                    "roleId":"@primary","group":scene,"scene":scene,"expected":"Ask","kind":"demonstration"}}
            })).unwrap();
            evidence
                .as_array_mut()
                .unwrap()
                .push(json!({"id":memory["id"],"version":memory["version"]}));
            let mut sampling = GhostSampling::from_cases(now(), evidence.as_array().unwrap());
            sampling.exclude(&evidence[0], None);
            let verdict = if i == 0 {
                sampling.exclude(&evidence[1], Some("missing_new"));
                "duplicate"
            } else {
                "baseline_better"
            };
            let judgments = [
                json!({"caseId":evidence[0]["id"],"round":"initial","verdict":"duplicate","reason":"First exclusion"}),
                json!({"caseId":evidence[1]["id"],"round":"initial","verdict":verdict,"reason":"Decisive reason"}),
            ];
            store
                .record_ghost_evaluation_no_change(
                    7, "mac", None, version, &evidence, None, &judgments, &sampling,
                )
                .unwrap();
            let report = store.ghost_learning_report(7, "mac", None).unwrap();
            assert_eq!(report["latest"]["checked"], 2);
            assert_eq!(report["latest"]["excludedCount"], 2 - i);
            assert_eq!(report["latest"]["blockedBy"], blocker);
            assert_eq!(report["latest"]["blockReason"], "Decisive reason");
            assert_eq!(report["history"][i]["blockedBy"], "missing_new");
        }
    }
}
