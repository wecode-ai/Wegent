// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Repository identity and webhook routing shared by rule writes and admission.

use serde_json::Value;

pub const CHECKS_COMPLETED: &str = "change_request.checks_completed";
pub const CHECKS_FAILED: &str = "change_request.checks_failed";
pub const CONFLICT: &str = "change_request.merge_conflict";

pub fn github_repository(value: &str) -> String {
    let mut path = value.trim().trim_matches('/').to_ascii_lowercase();
    if path.ends_with(".git") {
        path.truncate(path.len() - 4);
    }
    path
}

pub fn repository_matches(source: &str, repositories: &Value, observed: &Value) -> bool {
    let Some(paths) = repositories.as_array().filter(|paths| !paths.is_empty()) else {
        return true;
    };
    if source != "github" {
        return paths.contains(observed);
    }
    let repo = github_repository(observed.as_str().unwrap_or_default());
    !repo.is_empty()
        && paths
            .iter()
            .filter_map(Value::as_str)
            .any(|path| github_repository(path) == repo)
}

pub fn exact_head(metadata: &Value) -> bool {
    metadata["event_type"] == CHECKS_COMPLETED
        || matches!(
            metadata["event_type"].as_str(),
            Some(CHECKS_FAILED | CONFLICT)
        ) && metadata["event_config"]["require_head_match"] == true
}

// The Python claim predicate probes these same keys on the project/path index.
pub fn webhook_path(event: &str, subscription: &str) -> Option<String> {
    let family = match event {
        CHECKS_COMPLETED | CHECKS_FAILED => "check",
        CONFLICT => "conflict",
        _ => return None,
    };
    Some(format!("pr-webhook:{family}:{subscription}"))
}

pub(crate) fn rule_route(metadata: &Value) -> Option<String> {
    let config = &metadata["event_config"];
    let subscription = config["subscription_id"].as_str()?;
    if metadata["trigger_type"] != "event" || subscription.is_empty() {
        return None;
    }
    let event = metadata["event_type"].as_str()?;
    // Internal rules may be selected before a default hook exists.
    if event.starts_with("task.") {
        return None;
    }
    let excluded = event == CHECKS_FAILED
        && config["excluded_check_apps"]
            .as_array()
            .is_some_and(|apps| !apps.is_empty());
    if !exact_head(metadata) && !excluded {
        return Some(crate::project_store::subscription_rule_path(
            event,
            subscription,
        ));
    }
    webhook_path(event, subscription)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_rules_needing_rust_claim_their_webhook_family() {
        let mut rule = json!({"trigger_type":"event","event_type":CHECKS_FAILED,
            "event_config":{"subscription_id":"h"}});
        assert_eq!(
            rule_route(&rule).as_deref(),
            Some("event-rule:change_request.checks_failed:h")
        );
        rule["event_config"]["excluded_check_apps"] = json!(["bot"]);
        assert_eq!(rule_route(&rule).as_deref(), Some("pr-webhook:check:h"));
        rule["event_config"]["excluded_check_apps"] = json!([]);
        assert_eq!(
            rule_route(&rule).as_deref(),
            Some("event-rule:change_request.checks_failed:h")
        );
        rule["event_type"] = json!(CHECKS_COMPLETED);
        assert_eq!(rule_route(&rule).as_deref(), Some("pr-webhook:check:h"));
        rule["event_type"] = json!(CONFLICT);
        rule["event_config"]["require_head_match"] = json!(true);
        assert_eq!(rule_route(&rule).as_deref(), Some("pr-webhook:conflict:h"));
    }
}
