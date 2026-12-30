// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) fn task_connection_subscriptions<'a>(
    subscriptions: impl IntoIterator<Item = &'a Value>,
) -> Vec<Value> {
    let mut handled = HashSet::new();
    subscriptions
        .into_iter()
        .filter_map(|subscription| {
            // Point removals leave holes so the remaining subscriptions keep their order.
            if subscription.is_null() {
                return None;
            }
            if subscription["status"] != "delivered" {
                return Some(subscription.clone());
            }

            let source = &subscription["source"];
            let urls = monitored_change_requests(source)?;
            // Auto-repair only needs proof that this conversation handled a failed PR head.
            let events: Vec<_> = subscription["handled_events"]
                .as_array()?
                .iter()
                .filter_map(|event| {
                    let (topic, head) = failed_change_request_head(event)?;
                    (urls.contains(topic) && handled.insert((topic, head))).then_some(event)
                })
                .collect();
            (!events.is_empty()).then(|| {
                json!({
                    "subscription_key": subscription["subscription_key"],
                    "source": source,
                    "status": "delivered",
                    "handled_events": events,
                })
            })
        })
        .collect()
}

fn monitored_change_requests(source: &Value) -> Option<HashSet<String>> {
    if source["kind"] != "repository" {
        return None;
    }
    let route = match source["providerId"].as_str()? {
        "@wegent/dsh-connection-git/github" => "pull",
        "@wegent/dsh-connection-git/gitlab" => "-/merge_requests",
        _ => return None,
    };
    let profile: Value = serde_json::from_str(source["profile"].as_str()?).ok()?;
    let instance = profile[0].as_str()?.trim_end_matches('/');
    let repo = source["name"].as_str()?;
    Some(
        source["monitoredObjects"]
            .as_array()?
            .iter()
            .filter(|object| object["entityKind"] == "change_request")
            .filter_map(|object| object["number"].as_u64().filter(|number| *number > 0))
            .map(|number| format!("{instance}/{repo}/{route}/{number}"))
            .collect(),
    )
}

fn failed_change_request_head(event: &Value) -> Option<(&str, &str)> {
    let external = &event["external"];
    let kind = external["objectKind"].as_str()?;
    let status = external["conclusion"]
        .as_str()
        .or_else(|| external["status"].as_str())?;
    if !matches!(
        kind,
        "change_request_state" | "checks" | "check_run" | "pipeline"
    ) || !matches!(
        status,
        "failure" | "failed" | "cancelled" | "timed_out" | "action_required"
    ) {
        return None;
    }
    event["topicId"].as_str().zip(external["headSha"].as_str())
}
