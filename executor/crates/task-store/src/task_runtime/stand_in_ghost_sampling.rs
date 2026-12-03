//! Read the collection boundary and live cases in one database snapshot.
use super::*;
use std::collections::BTreeMap;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhostSampling {
    sampled_at: String,
    pool_digest: String,
}

impl GhostSampling {
    pub(super) fn from_cases(sampled_at: String, cases: &[Value]) -> Self {
        // The case query has a stable update-time and ID ordering.
        let mut hash = Sha256::new();
        for case in cases {
            hash.update(json!([case["id"], case["version"]]).to_string());
        }
        Self {
            sampled_at,
            pool_digest: format!("{:x}", hash.finalize()),
        }
    }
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
        let tx = db.transaction()?;
        let owner = owner_key(user, device, role);
        let sampled_at = now();
        let mut cases = training_cases_on(&tx, user, device, role.unwrap_or("@primary"), None)?;
        let sampling = GhostSampling::from_cases(sampled_at, &cases);
        if let Some(previous) = latest_evaluation(&tx, &owner)? {
            let data: Value = serde_json::from_str(&previous.metadata)
                .map_err(|_| invalid("Invalid Ghost evaluation"))?;
            if data["sampling"]["poolDigest"] == sampling.pool_digest
                && (previous.version == version
                    || matches!(
                        previous.status.as_str(),
                        "accepted" | "rejected" | "reverted"
                    ))
            {
                return Ok(None);
            }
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
        let ids: HashSet<_> = rows
            .iter()
            .filter_map(|row| row["caseId"].as_str())
            .collect();
        db.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.ghostReplayDevice',?1,'$.ghostReplayVersion',json_extract(metadata,'$.version'))
            WHERE resource_type='stand_in_memory' AND id IN (SELECT value FROM json_each(?2))
            AND id IN (SELECT json_extract(value,'$.id') FROM json_each(?3))",
            params![device, json!(ids).to_string(), data["evidence"].to_string()],
        )?;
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
    fn arrivals_during_replay_belong_to_the_next_round_and_legacy_records_use_creation_time() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["primary"] = json!({"enabled":true,"selfLearningEnabled":true,"prompt":"old"});
        let settings = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let version = settings["version"].as_i64().unwrap();
        let save = |scene: &str| {
            store.save_verified_training_memory(7,"mac",json!({
            "content":scene,"scope":{"kind":"personal"},"evidence":{"taskId":scene,"messageId":scene,
            "trainingCase":{"roleId":"@primary","group":scene,"scene":scene,"expected":"Ask","kind":"demonstration"}}})).unwrap()
        };
        let fit = save("training");
        let old = save("replay");
        let pool = || {
            store
                .ghost_training_pool(7, "mac", None, version)
                .unwrap()
                .unwrap()
        };
        let (_, sampling) = pool();
        let arrival = save("arrival");
        let evidence = json!([{"id":fit["id"],"version":1},{"id":old["id"],"version":1}]);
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
        assert_eq!(find(pool().0, &arrival["id"])["historical"], true);
        assert_eq!(find(pool().0, &old["id"])["replayed"], true);
        assert_eq!(find(pool().0, &fit["id"])["replayed"], false);
    }
}
