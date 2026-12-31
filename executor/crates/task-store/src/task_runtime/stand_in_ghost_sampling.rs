//! Read the collection boundary and live cases in one database snapshot.
use super::*;
use std::collections::BTreeMap;
#[path = "stand_in_ghost_feedback.rs"]
mod feedback;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhostSampling {
    #[serde(skip)]
    pub feedback: Value,
    sampled_at: String,
    pool_digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pool_token: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    excluded: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    coverage_gap: Option<&'static str>,
}

// Decisions retain sampling metadata after private evidence is removed.
// Scope an exclusion to the precise version without retaining a case ID.
pub(super) fn version_digest(case: &Value) -> String {
    let mut hash = Sha256::new();
    hash.update(case["id"].as_str().unwrap_or_default());
    hash.update(case["version"].as_i64().unwrap_or_default().to_be_bytes());
    format!("{:x}", hash.finalize())
}

pub(super) fn excluded_cases(excluded: &Value) -> impl Iterator<Item = &str> {
    excluded
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

impl GhostSampling {
    pub fn exclude(&mut self, case: &Value, gap: Option<&'static str>) {
        self.excluded.push(version_digest(case));
        self.coverage_gap = gap;
    }

    pub(super) fn from_cases(sampled_at: String, cases: &[Value]) -> Self {
        // The case query has a stable update-time and ID ordering.
        let mut hash = Sha256::new();
        for case in cases {
            serde_json::to_writer(&mut hash, &[&case["id"], &case["version"]])
                .expect("serializing JSON values into a digest cannot fail");
        }
        Self {
            feedback: Value::Null,
            sampled_at,
            pool_digest: format!("{:x}", hash.finalize()),
            pool_token: None,
            excluded: Vec::new(),
            coverage_gap: None,
        }
    }
}

// A token certifies a snapshot until a possible input changes. Deleting at most
// two rows coalesces writes between training rounds; the other runtime tables
// and replay evidence never need a backfill. Old evaluations still use the digest.
fn pool_already_evaluated(
    db: &mut Connection,
    owner: &str,
    version: i64,
) -> Result<bool, TaskRuntimeError> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ghost_pool_tokens')",
        [], |row| row.get::<_, bool>(0),
    )? {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS ghost_pool_tokens(
            local_issues INTEGER PRIMARY KEY CHECK(local_issues IN (0,1)), token TEXT NOT NULL)")?;
        for (event, row) in [("INSERT", "NEW"), ("DELETE", "OLD")] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS ghost_pool_{event} AFTER {event} ON loop_items
                 WHEN {row}.resource_type IN ('stand_in_memory','personal_stand_in','stand_in_settings','task','project')
                 BEGIN DELETE FROM ghost_pool_tokens WHERE local_issues=1 OR {row}.resource_type NOT IN ('task','project'); END;"
            ))?;
        }
        tx.execute_batch("CREATE TRIGGER IF NOT EXISTS ghost_pool_update
            AFTER UPDATE OF id,resource_type,metadata,updated_at,deleted_at,cloud_project_id ON loop_items
            WHEN CASE
              WHEN OLD.resource_type IS NOT NEW.resource_type THEN 1
              WHEN NEW.resource_type='task' THEN OLD.id IS NOT NEW.id OR OLD.deleted_at IS NOT NEW.deleted_at
                OR OLD.cloud_project_id IS NOT NEW.cloud_project_id OR CASE
                  WHEN OLD.metadata IS NEW.metadata THEN 0
                  WHEN json_valid(OLD.metadata) AND json_valid(NEW.metadata)
                    THEN json_extract(OLD.metadata,'$.tags') IS NOT json_extract(NEW.metadata,'$.tags')
                  ELSE 1 END
              WHEN NEW.resource_type='project' THEN OLD.id IS NOT NEW.id OR OLD.deleted_at IS NOT NEW.deleted_at
              WHEN NEW.resource_type IN ('stand_in_memory','personal_stand_in','stand_in_settings') THEN 1
              ELSE 0 END
            BEGIN DELETE FROM ghost_pool_tokens WHERE local_issues=1 OR OLD.resource_type NOT IN ('task','project')
                OR NEW.resource_type NOT IN ('task','project'); END;")?;
        tx.commit()?;
    }
    // Test the latest decision and token in one snapshot before taking any writer slot.
    let unchanged = db.query_row("SELECT EXISTS(SELECT 1 FROM ghost_pool_tokens WHERE token=(
        SELECT CASE WHEN version=?2 OR status IN ('accepted','rejected','reverted')
                    THEN json_extract(metadata,'$.sampling.poolToken') END
        FROM loop_items WHERE resource_type='ghost_evaluation' AND name=?1 ORDER BY rowid DESC LIMIT 1))",
        params![owner, version], |row| row.get::<_,bool>(0))?;
    if unchanged {
        return Ok(true);
    }
    let populated: bool = db.query_row("SELECT count(*)=2 FROM ghost_pool_tokens", [], |row| {
        row.get(0)
    })?;
    if !populated {
        db.execute(
            "INSERT OR IGNORE INTO ghost_pool_tokens VALUES
                    (0,hex(randomblob(16))),(1,hex(randomblob(16)))",
            [],
        )?;
    }
    Ok(false)
}

impl LocalTaskStore {
    pub fn ghost_training_pool(
        &self,
        user: i64,
        device: &str,
        role: Option<&str>,
        version: i64,
    ) -> Result<Option<(Vec<Value>, GhostSampling)>, TaskRuntimeError> {
        let mut db = self.connection()?;
        ensure_report_index(&db)?;
        let owner = owner_key(user, device, role);
        if pool_already_evaluated(&mut db, &owner, version)? {
            return Ok(None);
        }
        let tx = db.transaction()?;
        let sampled_at = now();
        let previous = latest_evaluation(&tx, &owner)?;
        let data: Value = match &previous {
            Some(row) => serde_json::from_str(&row.metadata)
                .map_err(|_| invalid("Invalid Ghost evaluation"))?,
            None => Value::Null,
        };
        let reusable = previous.as_ref().is_some_and(|row| {
            row.version == version
                || matches!(row.status.as_str(), "accepted" | "rejected" | "reverted")
        });
        let (mut cases, local_issues, prompt) =
            training_cases_on(&tx, user, device, role.unwrap_or("@primary"), None)?;
        let mut sampling = GhostSampling::from_cases(sampled_at, &cases);
        sampling.pool_token = tx
            .query_row(
                "SELECT token FROM ghost_pool_tokens WHERE local_issues=?1",
                [local_issues],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(previous) = previous {
            if reusable && data["sampling"]["poolDigest"] == sampling.pool_digest {
                tx.commit()?;
                if let Some(token) = &sampling.pool_token {
                    // Changes after the snapshot invalidate this token even if the
                    // evaluation is annotated after another connection commits.
                    db.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.sampling.poolToken',?1)
                        WHERE id=?2 AND json_extract(metadata,'$.sampling.poolDigest')=?3",
                        params![token, previous.id, sampling.pool_digest])?;
                }
                return Ok(None);
            }
            let mut history = feedback::History::read(&tx, &owner, &data, &prompt_digest(&prompt))?;
            let cutoff = data["sampling"]["sampledAt"]
                .as_str()
                .unwrap_or(&previous.evaluated_at);
            let cutoff = DateTime::parse_from_rfc3339(cutoff).ok();
            // Older installations recorded replay IDs in judgments or comparisons.
            let replayed: HashSet<_> = ["evaluation", "judgments"]
                .iter()
                .filter_map(|key| data[*key].as_array())
                .flatten()
                .filter_map(|row| row["caseId"].as_str())
                .collect();
            let refs: HashMap<_, _> = data["evidence"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| Some((row["id"].as_str()?, row["version"].as_i64()?)))
                .collect();
            for case in &mut cases {
                history.include(case);
                let id = case["id"].as_str().unwrap_or_default();
                case["replayed"] = json!(
                    case["replayed"] == true
                        || (replayed.contains(id)
                            && refs.get(id).copied() == case["version"].as_i64())
                );
                case["historical"] = json!(case["createdAt"]
                    .as_str()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .zip(cutoff)
                    .is_some_and(|(created, cutoff)| created <= cutoff));
            }
            sampling.feedback = history.summary();
        }
        Ok(Some((cases, sampling)))
    }
}

// Memory revisions replace their metadata, automatically invalidating this marker.
// Keep case text, version, and collection ordering intact.
pub(super) fn mark_replayed(
    db: &Connection,
    device: &str,
    data: &Value,
) -> Result<(), TaskRuntimeError> {
    if let Some(rows) = data["evaluation"]
        .as_array()
        .or_else(|| data["judgments"].as_array())
    {
        let replayed: HashSet<_> = rows
            .iter()
            .filter_map(|row| row["caseId"].as_str())
            .collect();
        let mut update = db.prepare_cached(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.ghostReplayDevice',?1,'$.ghostReplayVersion',json_extract(metadata,'$.version'))
             WHERE id=?2 AND resource_type='stand_in_memory'",
        )?;
        // The evidence IDs and versions were checked in this write transaction.
        for id in data["evidence"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["id"].as_str())
            .filter(|id| replayed.contains(id))
        {
            update.execute(params![device, id])?;
        }
    }
    Ok(())
}

pub(super) fn evidence_refs(evidence: &Value) -> Result<BTreeMap<&str, i64>, TaskRuntimeError> {
    let entries = evidence
        .as_array()
        .filter(|entries| entries.len() >= 2)
        .ok_or_else(|| {
            invalid("Ghost evaluation requires training and independent evaluation evidence")
        })?;
    let mut refs = BTreeMap::new();
    for row in entries {
        let id = row["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid("Missing training case id"))?;
        let version = row["version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or_else(|| invalid("Missing training case version"))?;
        if refs.insert(id, version).is_some() {
            return Err(invalid("Repeated training case"));
        }
    }
    Ok(refs)
}

pub(super) fn fingerprint(evidence: &Value) -> Result<String, TaskRuntimeError> {
    let bytes =
        serde_json::to_vec(&evidence_refs(evidence)?).map_err(|_| invalid("Invalid evidence"))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restoring_a_hidden_local_issue_invalidates_an_unchanged_pool_across_connections() {
        use crate::task_runtime::personal_stand_in::{
            issue_training_source, training_memory_scope,
        };
        let (_root, store, mut settings, evidence) = super::super::tests::training_fixture();
        settings["primary"]["collaboration"] = json!({"enabled":true,"allProjects":true,
            "projects":[],"excludedProjects":[],"tags":[]});
        let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let version = settings["version"].as_i64().unwrap();
        let other = Connection::open(store.path()).unwrap();
        other
            .execute_batch(
                "INSERT INTO loop_items(id,resource_type,created_at,updated_at)
            VALUES('proj','project','t','t');
            INSERT INTO loop_items(id,resource_type,cloud_project_id,metadata,created_at,updated_at)
            VALUES('issue','task','proj','{}','t','t')",
            )
            .unwrap();
        let source = issue_training_source(&settings["primary"], "proj", "local", "issue").unwrap();
        let memory = store.save_verified_training_memory(7,"mac",json!({
            "scope":training_memory_scope(&source),"content":"ask first",
            "evidence":{"taskId":"issue","messageId":"m3","trainingCase":{"roleId":"@primary",
                "source":source,"group":"issue","scene":"issue","expected":"ask","kind":"demonstration"}}
        })).unwrap();
        other
            .execute("UPDATE loop_items SET deleted_at='t' WHERE id='issue'", [])
            .unwrap();
        let pool = || store.ghost_training_pool(7, "mac", None, version).unwrap();
        let (cases, sampling) = pool().unwrap();
        assert_eq!(cases.len(), 2);
        store
            .record_ghost_evaluation_no_change(
                7,
                "mac",
                None,
                version,
                &evidence,
                None,
                &[],
                &sampling,
            )
            .unwrap();
        assert!(pool().is_none());
        let before = store.connection().unwrap().total_changes();
        other
            .execute(
                "UPDATE loop_items SET status='done',updated_at='later' WHERE id='issue'",
                [],
            )
            .unwrap();
        assert!(pool().is_none());
        assert_eq!(store.connection().unwrap().total_changes(), before);
        other
            .execute("UPDATE loop_items SET deleted_at=NULL WHERE id='issue'", [])
            .unwrap();
        assert!(pool()
            .unwrap()
            .0
            .iter()
            .any(|case| case["id"] == memory["id"]));
    }

    #[test]
    fn new_pool_uses_prior_regressions_without_replaying_duplicate_incidents() {
        let (_root, store, settings, mut evidence) = super::super::tests::training_fixture();
        let version = settings["version"].as_i64().unwrap();
        let pool = || {
            store
                .ghost_training_pool(7, "mac", None, version)
                .unwrap()
                .unwrap()
        };
        for (index, scene) in ["third", "fourth"].into_iter().enumerate() {
            let (_, sampling) = pool();
            let judgments = [
                json!({"caseId":evidence[0]["id"],"verdict":"baseline_better","regressedAxes":["intent"],"reason":"private"}),
                json!({"caseId":evidence[1]["id"],"verdict":"duplicate"}),
            ];
            store
                .record_ghost_evaluation_no_change(
                    7,
                    "mac",
                    None,
                    version,
                    &evidence,
                    None,
                    &judgments[index..=index],
                    &sampling,
                )
                .unwrap();
            let memory = store.save_verified_training_memory(7,"mac",json!({
                "content":scene,"scope":{"kind":"personal"},"evidence":{"taskId":scene,"messageId":scene,
                "trainingCase":{"roleId":"@primary","group":scene,"scene":scene,"expected":"Ask","kind":"demonstration"}}})).unwrap();
            evidence
                .as_array_mut()
                .unwrap()
                .push(json!({"id":memory["id"],"version":memory["version"]}));
        }
        let (cases, sampling) = pool();
        assert_eq!(
            sampling.feedback,
            json!({"regressions":1,"regressedAxes":["intent"]})
        );
        assert!(cases
            .iter()
            .any(|case| case["id"] == evidence[1]["id"] && case["quarantined"] == true));
        let report = store.ghost_learning_report(7, "mac", None).unwrap();
        assert_eq!(report["history"][1]["blockedBy"], "baseline_better");
        assert!(report["history"][1]["reason"].is_null());

        let mut edited = settings;
        edited["primary"]["prompt"] = json!("different responsibilities");
        let edited = store.save_personal_stand_in(7, "mac", edited).unwrap();
        let (cases, sampling) = store
            .ghost_training_pool(7, "mac", None, edited["version"].as_i64().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(sampling.feedback["regressions"], 0);
        assert!(cases
            .iter()
            .any(|case| case["id"] == evidence[1]["id"] && case["quarantined"] == true));
    }

    #[test]
    fn arrivals_during_replay_belong_to_the_next_round_and_legacy_records_use_creation_time() {
        let (_root, store, settings, evidence) = super::super::tests::training_fixture();
        let version = settings["version"].as_i64().unwrap();
        let save = |scene: &str| {
            store.save_verified_training_memory(7,"mac",json!({
            "content":scene,"scope":{"kind":"personal"},"evidence":{"taskId":scene,"messageId":scene,
            "trainingCase":{"roleId":"@primary","group":scene,"scene":scene,"expected":"Ask","kind":"demonstration"}}})).unwrap()
        };
        let fit = &evidence[0];
        let old = &evidence[1];
        let pool = || {
            store
                .ghost_training_pool(7, "mac", None, version)
                .unwrap()
                .unwrap()
        };
        let (_, sampling) = pool();
        let arrival = save("arrival");
        let judgments = [json!({"caseId":old["id"],"verdict":"tie"})];
        store
            .record_ghost_evaluation_no_change(
                7, "mac", None, version, &evidence, None, &judgments, &sampling,
            )
            .unwrap();
        let find =
            |rows: Vec<Value>, id: &Value| rows.into_iter().find(|row| &row["id"] == id).unwrap();
        assert_eq!(find(pool().0, &arrival["id"])["historical"], false);
        assert_eq!(find(pool().0, &old["id"])["replayed"], true);

        let db = store.connection().unwrap();
        db.execute("UPDATE loop_items SET metadata=json_remove(metadata,'$.sampling') WHERE resource_type='ghost_evaluation'", []).unwrap();
        db.execute("UPDATE loop_items SET metadata=json_remove(metadata,'$.ghostReplayDevice','$.ghostReplayVersion') WHERE id=?1", [old["id"].as_str().unwrap()]).unwrap();
        drop(db);
        assert_eq!(find(pool().0, &arrival["id"])["historical"], true);
        assert_eq!(find(pool().0, &old["id"])["replayed"], true);
        assert_eq!(find(pool().0, &fit["id"])["replayed"], false);
    }
}
