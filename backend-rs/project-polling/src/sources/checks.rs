// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A completed workflow or check suite is a request to verify the current
//! revision. Individual jobs and polling must not create completion signals.
use super::{Event, Value, github, github_repository, json, resource, subject, text};
pub use wegent_project_coordination::project_change_requests::CHECKS_COMPLETED;

// Legacy notifications can derive a missing instance from provider defaults.
// Strict revision signals need a concrete repository origin in the delivery.
pub fn github_revision_source(payload: &Value, headers: &Value) -> bool {
    let repo = &payload["repository"];
    let Ok(url) = url::Url::parse(text(&repo["html_url"])) else {
        return false;
    };
    let path = github_repository(text(&repo["full_name"]));
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || path.is_empty()
        || github_repository(url.path()) != path
    {
        return false;
    }
    let name = text(&headers["x-github-event"]).to_ascii_lowercase();
    let item = &payload[&name];
    let pr = match name.as_str() {
        "pull_request"
            if item["merged"] != true
                && item["state"] != "closed"
                && !text(&payload["action"]).is_empty()
                && (payload["number"].is_null() || payload["number"] == item["number"]) =>
        {
            item
        }
        "check_run" | "check_suite" | "workflow_run" => {
            let Some([pr]) = item["pull_requests"].as_array().map(Vec::as_slice) else {
                return false;
            };
            pr
        }
        _ => return false,
    };
    let base = &pr["base"]["repo"];
    pr["number"].as_u64().is_some_and(|number| number > 0)
        && !text(&pr["head"]["sha"]).is_empty()
        && (base["id"].is_null() || base["id"] == repo["id"])
        && (base["full_name"].is_null() || github_repository(text(&base["full_name"])) == path)
}

pub fn github_webhook(payload: &Value, headers: &Value) -> Vec<Event> {
    let name = text(&headers["x-github-event"]).to_ascii_lowercase();
    if matches!(name.as_str(), "check_suite" | "workflow_run")
        && payload[&name]["conclusion"] == "success"
    {
        return completion(payload, &name).into_iter().collect();
    }
    github(payload, headers)
}

fn completion(payload: &Value, name: &str) -> Option<Event> {
    let check = &payload[name];
    let [pr] = check["pull_requests"].as_array()?.as_slice() else {
        return None;
    };
    let sha = check["head_sha"].as_str()?;
    let id = check["id"].as_u64().filter(|id| *id > 0)?;
    if payload["action"] != "completed"
        || check["status"] != "completed"
        || !matches!(sha.len(), 40 | 64)
        || !sha.bytes().all(|c| c.is_ascii_hexdigit())
        || !pr["head"]["sha"].as_str()?.eq_ignore_ascii_case(sha)
        || pr["number"].as_u64()? == 0
        || (!pr["base"]["repo"]["id"].is_null()
            && pr["base"]["repo"]["id"] != payload["repository"]["id"])
    {
        return None;
    }
    let resource = resource("github", &payload["repository"])?;
    let mut subject = subject("github", &resource, pr)?;
    // Use only the trusted repository identity and number to locate the PR.
    subject.as_object_mut()?.remove("url");
    let suite = if name == "check_suite" {
        Some(id)
    } else {
        check["check_suite_id"].as_u64().filter(|id| *id > 0)
    };
    Some(Event {
        event_type: CHECKS_COMPLETED.into(),
        source_type: "github".into(),
        resource,
        subject,
        payload: json!({
            "raw_event":name, "action":"completed", "conclusion":"success",
            "check":{"id":id, "head_sha":sha, "check_suite_id":suite,
                "app":{"slug":check["app"]["slug"].as_str()},
                "run_attempt":check["run_attempt"].as_u64().unwrap_or(1)}
        }),
    })
}

pub(super) fn identity(event: &Event) -> String {
    let check = &event.payload["check"];
    // A GitHub Actions workflow and its check suite can both deliver the
    // same completion. Collapse that pair, while preserving workflow reruns.
    let source = check["check_suite_id"].as_u64().map_or_else(
        || ("workflow", &check["id"]),
        |_| ("suite", &check["check_suite_id"]),
    );
    let key = json!([
        CHECKS_COMPLETED,
        source,
        check["run_attempt"],
        event.subject["id"],
        check["head_sha"]
    ]);
    wegent_storage::s3_signing::hex_sha256(key.to_string().as_bytes())[..36].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "68f084598b44a05ce53735dc9fb9d38e8808d4f0";

    fn payload(name: &str) -> Value {
        json!({
            "action":"completed","repository":{"id":3,"full_name":"Acme/app","html_url":"https://github.com/Acme/app"},
            name:{"status":"completed","conclusion":"success","id":17,"head_sha":SHA,
                "pull_requests":[{"number":7,"head":{"sha":SHA},"base":{"repo":{"id":3}}}],
                "output":{"text":"private check log"}}
        })
    }

    #[test]
    fn one_webhook_signal_per_suite_and_revision_without_logs_or_successful_jobs() {
        let suite = payload("check_suite");
        let headers = json!({"x-github-event":"check_suite"});
        assert!(super::super::normalize("github", &suite, &headers).is_empty());
        let event = github_webhook(&suite, &headers).pop().unwrap();
        assert_eq!(event.event_type, CHECKS_COMPLETED);
        assert!(!event.payload.to_string().contains("private check log"));
        assert!(
            github_webhook(
                &payload("check_run"),
                &json!({"x-github-event":"check_run"})
            )
            .is_empty()
        );
        let mut workflow = payload("workflow_run");
        workflow["workflow_run"]["id"] = json!(311);
        workflow["workflow_run"]["check_suite_id"] = json!(17);
        let workflow_headers = json!({"x-github-event":"workflow_run"});
        let id = |body: &Value| {
            github_webhook(body, &workflow_headers)
                .pop()
                .unwrap()
                .identity()
        };
        assert_eq!(id(&workflow), event.identity());
        workflow["workflow_run"]["run_attempt"] = json!(2);
        assert_ne!(id(&workflow), event.identity());
    }

    #[test]
    fn rejects_incomplete_ambiguous_stale_and_cross_repository_completions() {
        for (path, value) in [
            ("/action", json!("requested")),
            ("/check_suite/status", json!("in_progress")),
            ("/check_suite/head_sha", json!("a".repeat(40))),
            ("/check_suite/pull_requests", json!([])),
            (
                "/check_suite/pull_requests",
                json!([{"number":7},{"number":8}]),
            ),
            ("/check_suite/pull_requests/0/base/repo/id", json!(4)),
            ("/check_suite/pull_requests/0/head/sha", Value::Null),
        ] {
            let mut body = payload("check_suite");
            *body.pointer_mut(path).unwrap() = value;
            assert!(
                github_webhook(&body, &json!({"x-github-event":"check_suite"})).is_empty(),
                "{path}"
            );
        }
    }

    #[test]
    fn strict_webhooks_require_an_observed_origin_and_preserve_the_app_slug() {
        let headers = json!({"x-github-event":"check_suite"});
        let mut delivery = payload("check_suite");
        assert!(github_revision_source(&delivery, &headers));
        delivery["check_suite"]["app"] = json!({"slug":"review-bot","private":"secret"});
        assert!(github_revision_source(&delivery, &headers));
        let normalized = github_webhook(&delivery, &headers);
        assert_eq!(
            normalized[0].payload["check"]["app"],
            json!({"slug":"review-bot"})
        );
        let mut delivery = payload("check_suite");
        delivery["repository"]["html_url"] = json!("https://github.com/acme/fork");
        assert!(!github_revision_source(&delivery, &headers));
        delivery["repository"]["html_url"] = Value::Null;
        assert!(!github_revision_source(&delivery, &headers));
    }
}
