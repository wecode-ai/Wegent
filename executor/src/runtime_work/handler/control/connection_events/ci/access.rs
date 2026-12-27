//! Reuse the task's immutable grant and URL lookups for one subscription listing.
use super::*;
use std::cell::OnceCell;
use std::collections::HashSet;

pub(crate) struct SubscriptionAccess<'a> {
    link: &'a RuntimeTaskLink,
    binding: Option<Value>,
    github: OnceCell<HashSet<String>>,
    gitlab: OnceCell<HashSet<&'a str>>,
}

impl<'a> SubscriptionAccess<'a> {
    pub(crate) fn new(link: &'a RuntimeTaskLink) -> Self {
        Self {
            link,
            binding: binding(link),
            github: OnceCell::new(),
            gitlab: OnceCell::new(),
        }
    }

    pub(crate) fn binding(&self) -> Option<&Value> {
        self.binding.as_ref()
    }

    pub(crate) fn can_read(&self, record: &Value) -> bool {
        matches_scope(record, self.link, self.binding())
            && (record.get("ci_binding").is_none()
                || check_repository_with(self.link, &record["source"], |topic, github| {
                    let urls = || {
                        self.link.runtime_handle["changeRequests"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                    };
                    if github {
                        self.github
                            .get_or_init(|| urls().map(str::to_ascii_lowercase).collect())
                            .contains(&topic.to_ascii_lowercase())
                    } else {
                        self.gitlab.get_or_init(|| urls().collect()).contains(topic)
                    }
                })
                .is_ok())
    }
}

fn matches_scope(record: &Value, link: &RuntimeTaskLink, scope: Option<&Value>) -> bool {
    if record.get("ci_binding").is_some() {
        matches_owner(record, link) && record.get("ci_binding") == scope
    } else {
        scope.is_none() || is_issue_timer_record(record, link)
    }
}

fn matches_owner(record: &Value, link: &RuntimeTaskLink) -> bool {
    record["task_id"] == link.local_task_id
        && record["device_id"] == link.runtime_handle["origin"]["deviceId"]
        && record["ci_binding"].is_string()
}

pub(in crate::runtime_work::handler) fn bound(record: &Value, link: &RuntimeTaskLink) -> bool {
    matches_owner(record, link) && same_scope(record, link)
}

pub(crate) fn matches_task_scope(record: &Value, link: &RuntimeTaskLink) -> bool {
    matches_scope(record, link, binding(link).as_ref())
}

// Removing the last trusted PR must hide its observations while leaving
// the task owner able to cancel the obsolete wait.
pub(crate) fn can_read_subscription(record: &Value, link: &RuntimeTaskLink) -> bool {
    matches_task_scope(record, link)
        && (record.get("ci_binding").is_none() || check_repository(link, &record["source"]).is_ok())
}

pub(crate) fn check_repository(link: &RuntimeTaskLink, source: &Value) -> Result<(), AppIpcError> {
    check_repository_with(link, source, |topic, github| {
        link.runtime_handle["changeRequests"]
            .as_array()
            .is_some_and(|urls| urls.iter().any(|url| matches_topic(url, topic, github)))
    })
}

fn matches_topic(url: &Value, topic: &str, github: bool) -> bool {
    url.as_str().is_some_and(|url| {
        if github {
            url.eq_ignore_ascii_case(topic)
        } else {
            url == topic
        }
    })
}

fn check_repository_with(
    link: &RuntimeTaskLink,
    source: &Value,
    contains: impl FnOnce(&str, bool) -> bool,
) -> Result<(), AppIpcError> {
    let object = &source["monitoredObjects"][0];
    let mode = if object["entityKind"] == "change_request" {
        "checks"
    } else {
        "run"
    };
    let (topic, _, github) = conditions::selection(source, mode)?;
    let profile: Value = serde_json::from_str(source["profile"].as_str().ok_or_else(denied)?)
        .map_err(|_| denied())?;
    let instance = profile[0].as_str().ok_or_else(denied)?;
    let repo = source["name"].as_str().ok_or_else(denied)?;
    if object.as_object().is_none_or(|fields| fields.len() != 2)
        || !instance.starts_with("https://")
        || github != (instance == "https://github.com")
        || !topic.starts_with(&format!("{instance}/{repo}/"))
    {
        return Err(denied());
    }
    let origin = &link.runtime_handle["origin"];
    if let Some(target) = origin["roleDelegation"].get(TARGET) {
        // An explicit target also narrows a role that happens to have a workspace.
        if origin["type"] != "stand_in_task"
            || mode != "checks"
            || !matches_topic(target, &topic, github)
        {
            return Err(denied());
        }
        return Ok(());
    }
    if contains(&topic, github) {
        return Ok(());
    }
    let key = repository_key(instance, repo);
    link.runtime_handle[REPOSITORIES]
        .get(&key)
        .filter(|v| **v == true)
        .map(|_| ())
        .ok_or_else(denied)
}
