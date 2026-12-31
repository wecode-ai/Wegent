//! Expand common Git waits once; delivery evaluates the same durable predicate on every host.
use super::*;
use git_target::GitTarget;
use workbench_control::event_arguments::Step::Subscribe;

pub(super) fn resolve(args: &Value) -> Result<Value, AppIpcError> {
    let Some(preset) = args.get("git_wait") else {
        if args.get("head_sha").is_some() || args.get("settled_ci_sha").is_some() {
            return Err(
                Subscribe.error("git_wait", "specify merge, checks or run with SHA options")
            );
        }
        return Ok(args.get("match").cloned().unwrap_or(json!({})));
    };
    if args.get("match").is_some() {
        return Err(Subscribe.error("match", "omit match with git_wait"));
    }
    let preset = preset
        .as_str()
        .filter(|s| matches!(*s, "merge" | "checks" | "run"))
        .ok_or_else(|| Subscribe.error("git_wait", "expected merge, checks or run"))?;
    let GitTarget {
        topic,
        number,
        github,
        run,
        ..
    } = GitTarget::source(&args["source"], false)?;
    if (preset == "run") != run {
        return Err(Subscribe.error(
            "git_wait",
            if run {
                "use run for source.monitoredObjects[0].entityKind workflow_run or pipeline"
            } else {
                "use checks or merge for source.monitoredObjects[0].entityKind change_request"
            },
        ));
    }
    let settled_ci_sha = args
        .get("settled_ci_sha")
        .map(|sha| {
            sha.as_str()
                .filter(|s| {
                    preset == "merge" && s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
                })
                .map(str::to_ascii_lowercase)
                .ok_or_else(|| {
                    Subscribe.error(
                        "settled_ci_sha",
                        "use a full 40-character hexadecimal SHA only with git_wait merge",
                    )
                })
        })
        .transpose()?;
    let mut filter = json!({"/topicId":topic});
    if preset != "run" {
        filter["/external/eventType"] = json!("tracked.status");
    } else if !github {
        filter["/external/eventType"] = json!("tracked.pipeline");
    }
    if preset != "merge" || args.get("head_sha").is_some() {
        let sha = args["head_sha"]
            .as_str()
            .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| Subscribe.error("head_sha", "expected a full 40-character hexadecimal SHA for checks or run, optional for merge"))?;
        if preset != "merge" {
            filter[if preset == "run" && github {
                "/external/payload/head_sha"
            } else if github {
                "/external/payload/headRefOid"
            } else {
                "/external/payload/sha"
            }] = json!(sha.to_ascii_lowercase());
        }
    }
    if preset == "run" {
        filter["/external/payload/id"] = json!(number);
        if github {
            filter["$any"] = json!([
                {"/external/eventType":"tracked.workflow_run","/external/payload/status":"completed"},
                {"/external/eventType":"tracked.workflow_run_pr_conflict"}
            ]);
        } else {
            filter["$any"] = outcomes(
                "/external/payload/status",
                &["success", "failed", "canceled", "skipped", "manual"],
            );
        }
    } else {
        let mut alternatives = if github {
            outcomes(
                "/external/payload/statusCheckRollup/state",
                &["SUCCESS", "FAILURE", "ERROR"],
            )
        } else {
            outcomes(
                "/external/payload/head_pipeline/status",
                &["success", "failed", "canceled", "skipped", "manual"],
            )
        };
        if preset == "merge" {
            alternatives.as_array_mut().unwrap().extend(if github {
                vec![
                    json!({"/external/payload/mergeable":"CONFLICTING"}),
                    json!({"/external/payload/mergeStateStatus":"DIRTY"}),
                    json!({"/external/payload/state":"CLOSED"}),
                    json!({"/external/payload/state":"MERGED"}),
                ]
            } else {
                vec![
                    json!({"/external/payload/has_conflicts":true}),
                    json!({"/external/payload/detailed_merge_status":"conflict"}),
                    json!({"/external/payload/state":"closed"}),
                    json!({"/external/payload/state":"merged"}),
                ]
            });
        }
        if preset == "merge" {
            filter
                .as_object_mut()
                .unwrap()
                .remove("/external/eventType");
            let alternatives = alternatives.as_array_mut().unwrap();
            let (success_pointer, success_value, head_pointer) = if github {
                (
                    "/external/payload/statusCheckRollup/state",
                    "SUCCESS",
                    "/external/payload/headRefOid",
                )
            } else {
                (
                    "/external/payload/head_pipeline/status",
                    "success",
                    "/external/payload/sha",
                )
            };
            for alternative in alternatives.iter_mut() {
                alternative["/external/eventType"] = json!("tracked.status");
                if alternative[success_pointer] == success_value {
                    if let Some(sha) = &settled_ci_sha {
                        alternative["$not"] = json!({head_pointer:sha});
                    }
                }
            }
            if github {
                alternatives.extend(
                    ["failure", "timed_out", "action_required", "startup_failure"].map(
                        |conclusion| {
                            json!({"/external/eventType":"tracked.checks",
                        "/external/payload/status":"completed",
                        "/external/payload/conclusion":conclusion})
                        },
                    ),
                );
            }
            alternatives.push(json!({"/external/eventType":"tracked.review_feedback"}));
            if settled_ci_sha.is_some() {
                alternatives.push(json!({"/external/eventType":"tracked.status",success_pointer:success_value,"/external/payload/ciSuccessTransition":true}));
            }
        }
        filter["$any"] = alternatives;
    }
    Ok(filter)
}

const GITHUB_CONFLICT_FIELDS: [&str; 2] = [
    "/external/payload/mergeable",
    "/external/payload/mergeStateStatus",
];

fn conflict_alternative(alternative: &Value) -> bool {
    GITHUB_CONFLICT_FIELDS
        .iter()
        .any(|field| alternative.get(field).is_some())
}

pub(super) fn same_merge_wait(record: &Value, intent: &Value, session: &Value) -> bool {
    if record["session"] != *session
        || record["wake_reason"] == "timeout"
        || !matches!(
            record["status"].as_str(),
            Some("preparing" | "armed" | "pending")
        )
        || record["source"]["observeCurrentStatus"] != true
        || !["providerId", "profile", "kind", "id"]
            .iter()
            .all(|field| record["source"][*field] == intent["source"][*field])
    {
        return false;
    }
    merge_filter_for_intent(&record["match"], intent) == intent["match"]
}

pub(super) fn legacy_merge_retry(stored: &Value, intent: &Value, previous: &Value) -> bool {
    let mut normalized = stored.clone();
    let filter = merge_filter_for_intent(&stored["match"], intent);
    if filter == stored["match"] {
        return false;
    }
    normalized["match"] = filter;
    normalized == *intent || normalized == *previous
}

fn merge_filter_for_intent(filter: &Value, intent: &Value) -> Value {
    let mut filter = filter.clone();
    if let Some(fields) = filter.as_object_mut() {
        fields.remove("/external/payload/headRefOid");
        fields.remove("/external/payload/sha");
    }
    let github = intent["source"]["providerId"] == "@wegent/dsh-connection-git/github";

    // Match only the exact historical merge predicates when replacing old waits.
    let Some(alternatives) = intent["match"]["$any"].as_array() else {
        return filter;
    };
    let mut current = intent["match"].clone();
    let mut candidate = filter.clone();
    for predicate in [&mut current, &mut candidate] {
        if let Some(branches) = predicate.get_mut("$any").and_then(Value::as_array_mut) {
            branches.retain(|branch| branch["/external/payload/ciSuccessTransition"] != true);
            if github {
                merge_failure::normalize(branches);
            }
            for branch in branches {
                if branch["/external/eventType"] == "tracked.status"
                    && (branch["/external/payload/statusCheckRollup/state"] == "SUCCESS"
                        || branch["/external/payload/head_pipeline/status"] == "success")
                {
                    branch.as_object_mut().unwrap().remove("$not");
                }
            }
        }
    }
    if current == candidate {
        return intent["match"].clone();
    }
    let previous_alternatives: Vec<_> = alternatives
        .iter()
        .filter(|alternative| alternative["/external/eventType"] != "tracked.review_feedback")
        .filter(|alternative| alternative["/external/payload/ciSuccessTransition"] != true)
        .map(|alternative| {
            let mut alternative = alternative.clone();
            alternative.as_object_mut().unwrap().remove("$not");
            alternative
        })
        .collect();
    let status: Vec<_> = previous_alternatives
        .iter()
        .filter(|alternative| alternative["/external/eventType"] == "tracked.status")
        .map(|alternative| {
            let mut alternative = alternative.as_object().unwrap().clone();
            alternative.remove("/external/eventType");
            Value::Object(alternative)
        })
        .collect();
    let conflicts: Vec<_> = status
        .iter()
        .filter(|alternative| conflict_alternative(alternative))
        .cloned()
        .collect();
    let checks: Vec<_> = previous_alternatives
        .iter()
        .filter(|alternative| !conflict_alternative(alternative))
        .cloned()
        .collect();
    let topic = &intent["match"]["/topicId"];
    if filter == json!({"/topicId":topic,"/external/eventType":"tracked.status","$any":status})
        || (github
            && (filter == json!({"/topicId":topic,"$any":previous_alternatives})
                || filter
                    == json!({"/topicId":topic,"/external/eventType":"tracked.status","$any":conflicts})
                || filter == json!({"/topicId":topic,"$any":checks})))
    {
        return intent["match"].clone();
    }
    filter
}

fn outcomes(pointer: &str, values: &[&str]) -> Value {
    Value::Array(values.iter().map(|value| json!({pointer:*value})).collect())
}

pub(super) fn valid_repository(repo: &str, github: bool) -> bool {
    if repo.len() > crate::runtime_work::git_connections::MAX_REPOSITORY_BYTES {
        return false;
    }
    let mut parts = repo.split('/');
    let count = parts.clone().count();
    count >= 2
        && (!github || count == 2)
        && parts.all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input(preset: &str) -> Value {
        json!({"git_wait":preset,"head_sha":"bcefb56682a9e1ea1ccfbbeaffa2a9bee31f9d34",
            "source":{"providerId":"@wegent/dsh-connection-git/github","kind":"repository",
                "profile":"[\"https://github.com\",\"4157870\"]","name":"wecode-ai/Wegent",
                "monitoredObjects":[{"entityKind":"change_request","number":4749}]}})
    }
    fn event(state: &str, mergeable: &str) -> Value {
        json!({"topicId":"https://github.com/wecode-ai/Wegent/pull/4749","external":{"eventType":"tracked.status",
            "payload":{"headRefOid":"bcefb56682a9e1ea1ccfbbeaffa2a9bee31f9d34",
                "statusCheckRollup":{"state":state},"mergeable":mergeable}}})
    }
    #[test]
    fn merge_wait_wakes_on_conflict_while_ci_is_pending() {
        let filter = resolve(&input("merge")).unwrap();
        validate_filter(&filter).unwrap();
        assert!(matches_event(&filter, &event("PENDING", "CONFLICTING")));
        assert!(!matches_event(&filter, &event("PENDING", "MERGEABLE")));
        for state in ["SUCCESS", "FAILURE", "ERROR"] {
            assert!(matches_event(&filter, &event(state, "MERGEABLE")));
        }
        let mut dirty = event("PENDING", "UNKNOWN");
        dirty["external"]["payload"]["mergeStateStatus"] = json!("DIRTY");
        assert!(matches_event(&filter, &dirty));
        for state in ["CLOSED", "MERGED"] {
            let mut closed = event("PENDING", "UNKNOWN");
            closed["external"]["payload"]["state"] = json!(state);
            assert!(matches_event(&filter, &closed));
        }
        let mut wrong = event("PENDING", "CONFLICTING");
        wrong["external"]["payload"]["headRefOid"] = json!("other");
        assert!(matches_event(&filter, &wrong));
        wrong = event("FAILURE", "MERGEABLE");
        wrong["topicId"] = json!("https://github.com/other/repo/pull/4749");
        assert!(!matches_event(&filter, &wrong));
    }
    #[test]
    fn checks_wait_does_not_wake_for_unrequested_conflicts() {
        assert!(!matches_event(
            &resolve(&input("checks")).unwrap(),
            &event("PENDING", "CONFLICTING")
        ));
    }
    #[test]
    fn github_review_wait_skips_only_the_confirmed_success() {
        let mut args = input("merge");
        args["settled_ci_sha"] = args["head_sha"].clone();
        let filter = resolve(&args).unwrap();
        validate_filter(&filter).unwrap();
        assert!(!matches_event(&filter, &event("SUCCESS", "MERGEABLE")));
        let mut rerun = event("SUCCESS", "MERGEABLE");
        rerun["external"]["payload"]["ciSuccessTransition"] = json!(true);
        assert!(matches_event(&filter, &rerun));
        assert!(matches_event(&filter, &event("SUCCESS", "CONFLICTING")));
        assert!(matches_event(&filter, &event("FAILURE", "MERGEABLE")));
        let mut new_head = event("SUCCESS", "MERGEABLE");
        new_head["external"]["payload"]["headRefOid"] = json!("a".repeat(40));
        assert!(matches_event(&filter, &new_head));
        let mut review = event("SUCCESS", "MERGEABLE");
        review["external"]["eventType"] = json!("tracked.review_feedback");
        assert!(matches_event(&filter, &review));
        assert!(!matches_event(&resolve(&input("checks")).unwrap(), &review));
    }
    #[test]
    fn run_requires_the_full_head_before_retrying_subscription() {
        for (provider, kind) in [("github", "workflow_run"), ("gitlab", "pipeline")] {
            let mut args = input("run");
            args["source"]["providerId"] = json!(format!("@wegent/dsh-connection-git/{provider}"));
            args["source"]["monitoredObjects"][0]["entityKind"] = json!(kind);
            args.as_object_mut().unwrap().remove("head_sha");
            let error = resolve(&args).unwrap_err();
            assert_eq!(error.code, "invalid_event_subscription");
            for expected in ["head_sha", "40", "Retry subscribe_connection_events"] {
                assert!(error.message.contains(expected));
            }
            args["head_sha"] = json!("b".repeat(40));
            assert!(resolve(&args).is_ok());
        }
    }

    #[test]
    fn workflow_wait_covers_every_terminal_conclusion() {
        let mut args = input("run");
        args["source"]["monitoredObjects"][0]["entityKind"] = json!("workflow_run");
        let filter = resolve(&args).unwrap();
        validate_filter(&filter).unwrap();
        for conclusion in ["success", "failure", "cancelled", "timed_out"] {
            let mut e = json!({"topicId":"https://github.com/wecode-ai/Wegent/actions/runs/4749",
                "external":{"eventType":"tracked.workflow_run","payload":{"id":4749,
                    "head_sha":args["head_sha"],"status":"completed","conclusion":conclusion}}});
            assert!(matches_event(&filter, &e));
            e["external"]["payload"]["id"] = json!(4750);
            assert!(!matches_event(&filter, &e));
        }
    }
    #[test]
    fn github_run_wait_matches_conflict_for_the_exact_run_and_head() {
        let mut args = input("run");
        args["source"]["monitoredObjects"][0]["entityKind"] = json!("workflow_run");
        let filter = resolve(&args).unwrap();
        let mut event = json!({
            "topicId": "https://github.com/wecode-ai/Wegent/actions/runs/4749",
            "external": {
                "eventType": "tracked.workflow_run_pr_conflict",
                "payload": {"id":4749,"head_sha":args["head_sha"]}
            }
        });
        assert!(matches_event(&filter, &event));
        event["external"]["payload"]["head_sha"] = json!("stale");
        assert!(!matches_event(&filter, &event));
        event["external"]["payload"]["head_sha"] = args["head_sha"].clone();
        event["external"]["payload"]["id"] = json!(4750);
        assert!(!matches_event(&filter, &event));
    }
    #[test]
    fn rejects_ambiguous_or_mismatched_conditions() {
        for (pointer, value) in [
            ("/match", json!({})),
            ("/git_wait", json!("unknown")),
            ("/head_sha", json!("short")),
            ("/source/providerId", json!("other")),
            ("/source/monitoredObjects", json!([])),
            ("/source/name", json!("../repo")),
        ] {
            let mut args = input("merge");
            if pointer == "/match" {
                args["match"] = json!({});
            }
            *args
                .pointer_mut(pointer)
                .unwrap_or_else(|| panic!("{pointer}")) = value;
            assert!(resolve(&args).is_err(), "{pointer}");
        }
    }
    #[test]
    fn gitlab_uses_the_same_wait_modes_and_exact_nested_repository_scope() {
        let mut args = input("merge");
        args["source"]["providerId"] = json!("@wegent/dsh-connection-git/gitlab");
        args["source"]["name"] = json!("group/sub/repo");
        args["source"]["profile"] = json!("[\"https://git.example\",\"7\"]");
        let filter = resolve(&args).unwrap();
        validate_filter(&filter).unwrap();
        let mut e = json!({"topicId":"https://git.example/group/sub/repo/-/merge_requests/4749",
            "external":{"eventType":"tracked.status","payload":{"sha":args["head_sha"],
                "head_pipeline":{"status":"running"},"has_conflicts":true}}});
        assert!(matches_event(&filter, &e));
        let mut review_args = args.clone();
        review_args["settled_ci_sha"] = args["head_sha"].clone();
        let review = resolve(&review_args).unwrap();
        validate_filter(&review).unwrap();
        let mut passing = e.clone();
        passing["external"]["payload"]["has_conflicts"] = json!(false);
        passing["external"]["payload"]["head_pipeline"]["status"] = json!("success");
        assert!(!matches_event(&review, &passing));
        passing["external"]["payload"]["ciSuccessTransition"] = json!(true);
        assert!(matches_event(&review, &passing));
        passing["external"]["eventType"] = json!("tracked.review_feedback");
        assert!(matches_event(&review, &passing));
        args["git_wait"] = json!("checks");
        assert!(!matches_event(&resolve(&args).unwrap(), &e));
        e["external"]["payload"]["has_conflicts"] = json!(false);
        for status in ["success", "failed", "canceled", "skipped", "manual"] {
            e["external"]["payload"]["head_pipeline"]["status"] = json!(status);
            assert!(matches_event(&resolve(&args).unwrap(), &e));
        }
        args["git_wait"] = json!("run");
        args["source"]["monitoredObjects"][0]["entityKind"] = json!("pipeline");
        e = json!({"topicId":"https://git.example/group/sub/repo/-/pipelines/4749",
            "external":{"eventType":"tracked.pipeline","payload":{"id":4749,"sha":args["head_sha"],"status":"failed"}}});
        let filter = resolve(&args).unwrap();
        assert!(matches_event(&filter, &e));
        e["external"]["payload"]["status"] = json!("running");
        assert!(!matches_event(&filter, &e));
    }
}
