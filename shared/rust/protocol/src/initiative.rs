//! One coordination lease contract for SQLite and cloud projects.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InitiativeMode {
    Reactive,
    Suggest,
    Autonomous,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitiativePolicy {
    pub mode: InitiativeMode,
    pub review_interval_minutes: std::num::NonZeroU32,
    pub max_concurrent_work: std::num::NonZeroU16,
    pub allow_create_issue: bool,
    pub include_existing_issues: bool,
}

impl InitiativePolicy {
    pub fn parse(value: &Value) -> Result<Self, &'static str> {
        Self::deserialize(value).map_err(|_| "Invalid initiative policy")
    }
}

pub const CONFLICT: &str = "project coordination conflict";

pub fn transition(
    previous: &Value,
    actor: i64,
    device: &str,
    can_stop_others: bool,
    input: &Value,
    revision: impl FnOnce() -> (String, String),
) -> Result<Value, &'static str> {
    let enabled = input["enabled"]
        .as_bool()
        .ok_or("An explicit enabled state is required")?;
    if input.get("expectedGeneration") != Some(&previous["generation"]) {
        return Err(CONFLICT);
    }
    let active = previous["enabled"] == true;
    let owner = previous["userId"] == actor && previous["deviceId"] == device;
    if !enabled {
        if !active {
            return Ok(previous.clone());
        }
        if previous["userId"] != actor && !can_stop_others {
            return Err(
                "Only the enabling member or a project administrator can stop this binding",
            );
        }
    } else if active && !owner && input["takeover"] != true {
        return Err("Explicit takeover is required for another member or device");
    }

    // Changing host must never silently grant the previous host's autonomous scope.
    let policy = if enabled && input.get("initiative").is_some() {
        Some(json!(InitiativePolicy::parse(&input["initiative"])?))
    } else if owner || !enabled {
        previous.get("initiative").cloned()
    } else {
        None
    };
    if enabled && active && owner && policy.as_ref() == previous.get("initiative") {
        return Ok(previous.clone());
    }
    let (generation, at) = revision();
    let mut binding = json!({
        "enabled": enabled,
        "userId": if enabled { json!(actor) } else { previous["userId"].clone() },
        "deviceId": if enabled { json!(device) } else { previous["deviceId"].clone() },
        "generation": generation,
        "sourceCutoff": if enabled && active { previous["sourceCutoff"].clone() } else { json!(at) },
        "updatedBy": actor,
        "updatedAt": at,
    });
    // Policy edits fence commands, but keep the same owner's work lineage.
    if active && enabled && owner {
        binding["trackingGeneration"] = previous
            .get("trackingGeneration")
            .unwrap_or(&previous["generation"])
            .clone();
    }
    if let Some(policy) = policy {
        binding["initiative"] = policy;
    }
    Ok(binding)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_edits_fence_stale_work_and_takeover_requires_fresh_scope() {
        let mut input = json!({"enabled":true,"expectedGeneration":null,"initiative":{
            "mode":"autonomous","reviewIntervalMinutes":240,"maxConcurrentWork":3,
            "allowCreateIssue":true,"includeExistingIssues":true
        }});
        let first = transition(&Value::Null, 1, "a", false, &input, || {
            ("one".into(), "start".into())
        })
        .unwrap();
        input["expectedGeneration"] = json!("one");
        assert_eq!(
            transition(&first, 1, "a", false, &input, || unreachable!()).unwrap(),
            first
        );
        input["initiative"]["mode"] = json!("suggest");
        let edited = transition(&first, 1, "a", false, &input, || {
            ("two".into(), "later".into())
        })
        .unwrap();
        assert_eq!(edited["sourceCutoff"], "start");
        assert_eq!(edited["generation"], "two");
        assert_eq!(edited["trackingGeneration"], "one");
        assert_eq!(
            transition(&edited, 1, "a", false, &input, || unreachable!()),
            Err(CONFLICT)
        );
        let takeover = transition(
            &edited,
            2,
            "b",
            false,
            &json!({"enabled":true,"expectedGeneration":"two","takeover":true}),
            || ("three".into(), "now".into()),
        )
        .unwrap();
        assert!(takeover.get("initiative").is_none());
        assert!(takeover.get("trackingGeneration").is_none());
    }
}
