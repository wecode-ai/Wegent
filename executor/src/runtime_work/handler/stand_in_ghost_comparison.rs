//! Keep each blind comparison bound to its original holdout, including on reversal.
use super::*;

#[derive(PartialEq, Debug)]
pub(super) enum ResultKind {
    Improvement,
    Tie,
    Incomplete,
}

struct Trial<'a> {
    case: &'a Value,
    answers: Value,
    verdict: Preference,
}

#[derive(Default)]
pub(super) struct Comparison<'a> {
    trials: Vec<Trial<'a>>,
    gap: Option<&'static str>,
}

impl<'a> Comparison<'a> {
    // Historical incidents take precedence so a follow-up cannot count as new.
    // Within a cohort, keep the first occurrence in the fixed sampling order.
    fn other_scenes(&self, samples: &'a Samples, index: usize) -> Vec<&'a Value> {
        let priority = |i: usize| (samples.holdout[i]["historical"] != true, i);
        let controls = samples.holdout.iter().enumerate().filter_map(|(i, case)| {
            (priority(i) < priority(index)
                && self
                    .trials
                    .get(i)
                    .is_none_or(|trial| trial.verdict != Preference::Duplicate))
            .then_some(case)
        });
        samples
            .training
            .iter()
            .chain(controls)
            .map(|case| &case["scene"])
            .collect()
    }

    fn retained(&self) -> impl Iterator<Item = &Trial<'a>> {
        self.trials
            .iter()
            .filter(|trial| trial.verdict != Preference::Duplicate)
    }

    fn result(&self) -> ResultKind {
        let verdicts: Vec<_> = self.retained().map(|trial| trial.verdict).collect();
        if self.gap.is_some() || verdicts.len() < 2 || verdicts.iter().any(|v| v.blocks_proposal())
        {
            ResultKind::Incomplete
        } else if improved(&verdicts) {
            ResultKind::Improvement
        } else {
            ResultKind::Tie
        }
    }

    // Coverage includes as-yet unjudged cases. Stop as soon as the original
    // holdout can no longer meet the minimum or represent both cohorts.
    fn stop(&mut self, samples: &Samples, index: usize) -> bool {
        let verdict = self.trials[index].verdict;
        if verdict != Preference::Duplicate {
            return verdict.blocks_proposal();
        }
        let remaining = self
            .retained()
            .map(|trial| trial.case)
            .chain(&samples.holdout[self.trials.len()..]);
        let historical = self.trials[index].case["historical"] == true;
        let (total, same_cohort) = remaining.fold((0, false), |(n, matched), case| {
            (n + 1, matched || (case["historical"] == true) == historical)
        });
        self.gap = if total < 2 {
            Some("too_few_cases")
        } else if same_cohort {
            None
        } else if historical {
            Some("missing_historical")
        } else {
            Some("missing_new")
        };
        self.gap.is_some()
    }

    pub(super) fn finish(self, sampling: &mut GhostSampling) -> (ResultKind, Vec<Value>) {
        let result = self.result();
        let mut rows = Vec::new();
        for mut trial in self.trials {
            if trial.verdict == Preference::Duplicate {
                sampling.exclude(trial.case, self.gap);
                if result != ResultKind::Incomplete {
                    continue;
                }
            }
            if result == ResultKind::Improvement {
                trial.answers["candidateWon"] = json!(trial.verdict == Preference::Better);
            }
            rows.push(trial.answers);
        }
        (result, rows)
    }
}

impl Evaluation<'_> {
    async fn judge(
        &self,
        other_scenes: &[&Value],
        case: &Value,
        answers: &Value,
        candidate_first: bool,
    ) -> Result<(Preference, Value, Value), AppIpcError> {
        let baseline = &answers["baseline"];
        let candidate = &answers["candidate"];
        let (first, second) = if candidate_first {
            (candidate, baseline)
        } else {
            (baseline, candidate)
        };
        let judgement = self
            .generate(
                JUDGE,
                json!({
                    "scene":case["scene"], "kind":case["kind"], "otherScenes":other_scenes,
                    "referenceAuthor":case["expectedAuthor"], "historicalAnswer":case["actual"],
                    "reference":case["expected"], "A":first, "B":second
                }),
                &["winner", "reason"],
            )
            .await?;
        let verdict = preference(&judgement["winner"], candidate_first)?;
        let verdict = if baseline == candidate
            && !matches!(verdict, Preference::Insufficient | Preference::Duplicate)
        {
            Preference::Equal
        } else {
            verdict
        };
        let (baseline, candidate) = if candidate_first {
            ("B", "A")
        } else {
            ("A", "B")
        };
        Ok((
            verdict,
            judgement["reason"].clone(),
            json!({"baseline":judgement[baseline],"candidate":judgement[candidate]}),
        ))
    }

    pub(super) async fn compare<'a>(
        &self,
        samples: &'a Samples,
        old: &str,
        new: &str,
    ) -> Result<Comparison<'a>, AppIpcError> {
        let mut comparison = Comparison::default();
        for (index, case) in samples.holdout.iter().enumerate() {
            let baseline = self
                .generate(REPLAY, replay_input(old, case), &["answer"])
                .await?;
            let candidate = self
                .generate(REPLAY, replay_input(new, case), &["answer"])
                .await?;
            let mut answers = json!({"caseId":case["id"],"baseline":baseline["answer"],"candidate":candidate["answer"]});
            let scenes = comparison.other_scenes(samples, index);
            let (verdict, reason, dimensions) =
                self.judge(&scenes, case, &answers, index % 2 == 1).await?;
            answers["reason"] = reason;
            answers["verdict"] = json!(verdict.as_str());
            answers["dimensionRounds"] = json!([dimensions]);
            comparison.trials.push(Trial {
                case,
                answers,
                verdict,
            });
            if comparison.stop(samples, index) {
                return Ok(comparison);
            }
        }
        if comparison.result() == ResultKind::Improvement {
            self.confirm(samples, &mut comparison).await?;
        }
        Ok(comparison)
    }

    async fn confirm<'a>(
        &self,
        samples: &'a Samples,
        comparison: &mut Comparison<'a>,
    ) -> Result<(), AppIpcError> {
        for index in 0..comparison.trials.len() {
            let scenes = comparison.other_scenes(samples, index);
            let trial = &mut comparison.trials[index];
            let answers = &mut trial.answers;
            if trial.verdict == Preference::Duplicate || answers["baseline"] == answers["candidate"]
            {
                continue;
            }
            let (reverse, reason, dimensions) = self
                .judge(&scenes, trial.case, answers, index % 2 == 0)
                .await?;
            answers["confirmationReason"] = reason;
            answers["confirmationVerdict"] = json!(reverse.as_str());
            if let Some(rounds) = answers["dimensionRounds"].as_array_mut() {
                rounds.push(dimensions);
            }
            trial.verdict = trial.verdict.confirmed_by(reverse);
            if comparison.stop(samples, index) {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_duplicate_on_reversal_cannot_supply_a_win_or_required_coverage() {
        for (cohorts, expected) in [
            (&[true, false][..], Some("too_few_cases")),
            (&[true, false, true], Some("missing_new")),
            (&[false, true, false], Some("missing_historical")),
            (&[false, true, true], None),
        ] {
            let samples = Samples {
                training: vec![json!({"scene":"training"})],
                holdout: cohorts
                    .iter()
                    .enumerate()
                    .map(|(i, historical)| json!({"scene":i,"historical":historical}))
                    .collect(),
            };
            let mut comparison = Comparison::default();
            for (i, case) in samples.holdout.iter().enumerate() {
                comparison.trials.push(Trial {
                    case,
                    answers: Value::Null,
                    verdict: if i == 1 {
                        Preference::Better
                    } else {
                        Preference::Equal
                    },
                });
            }
            assert_eq!(comparison.result(), ResultKind::Improvement);
            let winner = &mut comparison.trials[1];
            winner.verdict = winner.verdict.confirmed_by(Preference::Duplicate);
            assert_eq!(comparison.stop(&samples, 1), expected.is_some());
            assert_eq!(comparison.gap, expected);
            if expected.is_some() {
                assert_eq!(comparison.result(), ResultKind::Incomplete);
            } else {
                assert_eq!(comparison.result(), ResultKind::Tie);
                assert_eq!(comparison.other_scenes(&samples, 2), [&json!("training")]);
                assert_eq!(
                    comparison.other_scenes(&samples, 0),
                    [&json!("training"), &json!(2)]
                );
                comparison.trials[2].verdict = Preference::Equal.confirmed_by(Preference::Worse);
                assert!(comparison.stop(&samples, 2));
                assert_eq!(comparison.result(), ResultKind::Incomplete);
            }
        }
    }
}
