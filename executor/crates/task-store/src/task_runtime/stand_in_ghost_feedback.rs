//! Bounded, version-specific feedback. Never send judge text or holdout IDs to the proposer.
use super::*;

#[derive(Default)]
struct Feedback {
    insufficient: usize,
    duplicate: bool,
    regressions: usize,
    axes: HashSet<&'static str>,
}

impl Feedback {
    fn observe(&mut self, judgment: &Value) {
        match judgment["verdict"].as_str() {
            Some("duplicate") => self.duplicate = true,
            Some("insufficient") => self.insufficient += 1,
            Some("baseline_better") => {
                self.regressions += 1;
                for axis in GHOST_LEARNING_AXES {
                    if judgment["regressedAxes"]
                        .as_array()
                        .is_some_and(|axes| axes.iter().any(|a| a == axis))
                    {
                        self.axes.insert(axis);
                    }
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub(super) struct History {
    by_case: HashMap<String, HashMap<i64, Feedback>>,
    excluded: HashSet<String>,
    regressions: usize,
    axes: HashSet<&'static str>,
}

impl History {
    pub(super) fn read(
        db: &Connection,
        owner: &str,
        latest: &Value,
        current_prompt: &str,
    ) -> Result<Self, TaskRuntimeError> {
        let mut history = Self::default();
        history
            .excluded
            .extend(excluded_cases(&latest["sampling"]["excluded"]).map(str::to_owned));
        history.record(
            &latest["evidence"],
            &latest["judgments"],
            latest["feedbackPrompt"] == current_prompt,
        )?;
        let mut statement = db.prepare(
            "SELECT json_extract(metadata,'$.feedbackPrompt','$.evidence','$.judgments','$.sampling.excluded')
             FROM loop_items WHERE resource_type='ghost_evaluation' AND name=?1
             ORDER BY rowid DESC LIMIT 9 OFFSET 1",
        )?;
        let mut rows = statement.query([owner])?;
        while let Some(row) = rows.next()? {
            let data: Value = serde_json::from_str(&row.get::<_, String>(0)?)
                .map_err(|_| invalid("Invalid Ghost feedback"))?;
            history
                .excluded
                .extend(excluded_cases(&data[3]).map(str::to_owned));
            history.record(&data[1], &data[2], data[0] == current_prompt)?;
        }
        Ok(history)
    }

    fn record(
        &mut self,
        evidence: &Value,
        judgments: &Value,
        same_prompt: bool,
    ) -> Result<(), TaskRuntimeError> {
        let Some(rows) = judgments.as_array() else {
            return Ok(());
        };
        let refs = evidence_refs(evidence)?;
        for judgment in rows {
            if !same_prompt && judgment["verdict"] == "baseline_better" {
                continue;
            }
            let Some(id) = judgment["caseId"].as_str() else {
                continue;
            };
            if let Some(version) = refs.get(id) {
                self.by_case
                    .entry(id.to_owned())
                    .or_default()
                    .entry(*version)
                    .or_default()
                    .observe(judgment);
            }
        }
        Ok(())
    }

    pub(super) fn include(&mut self, case: &mut Value) {
        if !self.excluded.is_empty() && self.excluded.contains(&version_digest(case)) {
            case["quarantined"] = json!(true);
            return;
        }
        let Some(feedback) = case["id"]
            .as_str()
            .and_then(|id| self.by_case.get(id))
            .and_then(|versions| versions.get(&case["version"].as_i64()?))
        else {
            return;
        };
        // Legacy judges used insufficient for both duplicate incidents and weak references.
        if feedback.duplicate || feedback.insufficient >= 2 {
            case["quarantined"] = json!(true);
        } else {
            self.regressions += feedback.regressions;
            self.axes.extend(feedback.axes.iter().copied());
        }
    }

    pub(super) fn summary(&self) -> Value {
        let axes: Vec<_> = GHOST_LEARNING_AXES
            .into_iter()
            .filter(|axis| self.axes.contains(axis))
            .collect();
        json!({"regressions":self.regressions,"regressedAxes":axes})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_live_versions_contribute_allowed_axes_and_repeated_weak_references_are_isolated() {
        let mut history = History::default();
        let evidence = json!([{"id":"failed","version":1},{"id":"weak","version":1}]);
        let weak = json!({"caseId":"weak","verdict":"insufficient"});
        history.record(&evidence,&json!([weak,{"caseId":"failed","verdict":"baseline_better","reason":"private","regressedAxes":["verification","private"]}]),true).unwrap();
        let mut cases = evidence.as_array().unwrap().clone();
        history.include(&mut cases[0]);
        history.include(&mut cases[1]);
        assert_eq!(
            history.summary(),
            json!({"regressions":1,"regressedAxes":["verification"]})
        );
        assert!(cases[1]["quarantined"].is_null());
        history.record(&evidence, &json!([weak]), true).unwrap();
        history.include(&mut cases[1]);
        assert_eq!(cases[1]["quarantined"], true);
        let mut updated = json!({"id":"weak","version":2});
        history.include(&mut updated);
        assert!(updated["quarantined"].is_null());
    }
}
