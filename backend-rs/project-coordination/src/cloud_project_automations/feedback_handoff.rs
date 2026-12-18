// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A signed-in editor authorizes one creation rule to send classified feedback.
//! The public event_config accepts only {project_id: string, automation_id: string}.
//! Omission on PATCH preserves the destination. Explicit null removes it.

use super::{ApiResult, internal_error, invalid, require_role};
use crate::project_store::{self, LIVE};
use brz_mysql::{Json, Mysql};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const CANDIDATE_TAG: &str = "feedback-candidate";

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Destination {
    pub project_id: String,
    pub automation_id: String,
}

impl Destination {
    fn parse(value: &Value, source: i64) -> Option<Self> {
        let destination = Self::deserialize(value).ok()?;
        let id = destination.project_id.parse::<i64>().ok()?;
        let rule = &destination.automation_id;
        (id > 0
            && id != source
            && id.to_string() == destination.project_id
            && !rule.is_empty()
            && rule.len() <= 64
            && rule
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
        .then_some(destination)
    }

    pub(super) fn grant(&self, rule: &str, source: i64, user: i32) -> Value {
        json!({"source_project_id":source.to_string(),"source_rule_id":rule,"user_id":user,
            "revision":project_store::new_uuid(),"destination":self})
    }
}

pub(super) fn destination(
    event: Option<&str>,
    config: &mut Value,
    old: &Value,
    source: i64,
) -> ApiResult<Option<Destination>> {
    if config.get("feedback_handoff_grant").is_some() {
        return Err(invalid(
            "Feedback handoff authorization is managed by the server",
        ));
    }
    let Some(fields) = config.as_object_mut() else {
        return Ok(None);
    };
    if event == Some("task.created")
        && !fields.contains_key("feedback_handoff")
        && let Some(existing) = old["event_config"].get("feedback_handoff")
    {
        fields.insert("feedback_handoff".into(), existing.clone());
    }
    let Some(value) = fields.get("feedback_handoff") else {
        return Ok(None);
    };
    if value.is_null() {
        fields.remove("feedback_handoff");
        return Ok(None);
    }
    if event != Some("task.created") {
        return Err(invalid("Feedback handoff requires a task.created rule"));
    }
    Destination::parse(value, source).map(Some).ok_or_else(|| {
        invalid("feedback_handoff requires project_id and automation_id strings in another project")
    })
}

/// Recheck the rule and its binding on delivery. Neither a copied definition nor
/// a creation already queued when another editor changed it carries authority.
pub fn approved(
    metadata: &Value,
    source: i64,
    rule: &str,
    revision: &str,
) -> Option<(i32, Destination)> {
    let grant = &metadata["feedback_handoff_grant"];
    let config = &metadata["event_config"]["feedback_handoff"];
    if revision.is_empty()
        || metadata["trigger_type"] != "event"
        || metadata["event_type"] != "task.created"
        || grant["revision"] != revision
        || grant["source_project_id"].as_str()? != source.to_string()
        || grant["source_rule_id"] != rule
        || grant["destination"] != *config
    {
        return None;
    }
    let actor = i32::try_from(grant["user_id"].as_i64()?)
        .ok()
        .filter(|id| *id > 0)?;
    Some((actor, Destination::parse(config, source)?))
}

pub(super) async fn validate_destination(
    mysql: &impl Mysql,
    actor: i32,
    destination: &Destination,
) -> ApiResult<()> {
    let invalid_target = || {
        invalid(
            "Choose an enabled task.created rule on a writable native project without another feedback handoff",
        )
    };
    let project = destination
        .project_id
        .parse::<i64>()
        .map_err(|_| invalid_target())?;
    let access = require_role(mysql, project, actor, "Developer").await?;
    if access.project.task_provider() != "local" {
        return Err(invalid_target());
    }
    let row: Option<(Json<Value>,)> = mysql.fetch_optional(
        format!("SELECT metadata FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='automation_rule' AND status='enabled' AND {LIVE}"),
        (destination.automation_id.as_str(),destination.project_id.as_str())
    ).await.map_err(internal_error)?;
    if !row.is_some_and(|(metadata,)| accepts_candidates(&metadata.0)) {
        return Err(invalid_target());
    }
    Ok(())
}

/// Reject chaining even if a destination was edited after authorization.
pub fn accepts_candidates(metadata: &Value) -> bool {
    let config = &metadata["event_config"];
    let tags = &config["tags"];
    metadata["trigger_type"] == "event"
        && metadata["event_type"] == "task.created"
        && config["feedback_handoff"].is_null()
        && metadata["feedback_handoff_grant"].is_null()
        && (config["execution_target"].is_null() || config["execution_target"] == "existing_issue")
        && (tags.is_null()
            || tags
                .as_array()
                .is_some_and(|list| list.is_empty() || list.iter().any(|tag| tag == CANDIDATE_TAG)))
        && metadata["dispatch_target"]["id"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty())
        && matches!(
            metadata["dispatch_target"]["kind"].as_str(),
            Some("human" | "agent" | "collaboration_group")
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn destination_config() -> Value {
        json!({"feedback_handoff":{"project_id":"2","automation_id":"rule-b"}})
    }

    #[test]
    fn rejects_chained_or_incompatible_candidate_rules() {
        let mut target = json!({"trigger_type":"event","event_type":"task.created",
            "event_config":{"tags":[CANDIDATE_TAG]},"dispatch_target":{"kind":"agent","id":"7"}});
        assert!(accepts_candidates(&target));
        for config in [
            destination_config(),
            json!({"tags":["unrelated"]}),
            json!({"execution_target":"create_issue"}),
            json!({"execution_target":false}),
        ] {
            target["event_config"] = config;
            assert!(!accepts_candidates(&target));
        }
    }

    #[test]
    fn only_an_explicit_cross_project_creation_destination_is_valid() {
        for value in [
            json!({}),
            json!({"project_id":"2","automation_id":"   "}),
            json!({"project_id":"02","automation_id":"rule-b"}),
            json!({"project_id":"1","automation_id":"rule-b"}),
            json!({"project_id":"2","automation_id":"rule-b","user_id":9}),
            json!({"project_id":2,"automation_id":"rule-b"}),
        ] {
            let mut config = json!({"feedback_handoff":value});
            assert!(destination(Some("task.created"), &mut config, &Value::Null, 1).is_err());
        }
        let mut config = destination_config();
        assert!(destination(Some("task.tag_added"), &mut config, &Value::Null, 1).is_err());
        config["feedback_handoff_grant"] = json!({"user_id":9});
        assert!(destination(Some("task.created"), &mut config, &Value::Null, 1).is_err());
    }

    #[test]
    fn an_old_event_cannot_follow_a_copied_edited_or_revoked_grant() {
        let mut config = destination_config();
        let target = destination(Some("task.created"), &mut config, &Value::Null, 1)
            .unwrap()
            .unwrap();
        let grant = target.grant("rule-a", 1, 7);
        let revision = grant["revision"].as_str().unwrap();
        let mut metadata = json!({"trigger_type":"event","event_type":"task.created",
            "event_config":config,"feedback_handoff_grant":grant});
        assert_eq!(approved(&metadata, 1, "rule-a", revision).unwrap().0, 7);
        assert!(approved(&metadata, 3, "rule-a", revision).is_none());
        assert!(approved(&metadata, 1, "copy", revision).is_none());
        for malformed in [json!(1), json!("01")] {
            metadata["feedback_handoff_grant"]["source_project_id"] = malformed;
            assert!(approved(&metadata, 1, "rule-a", revision).is_none());
        }
        metadata["feedback_handoff_grant"] = grant.clone();
        metadata["event_config"]["feedback_handoff"]["project_id"] = json!("4");
        assert!(approved(&metadata, 1, "rule-a", revision).is_none());
        metadata["event_config"] = config;
        metadata["feedback_handoff_grant"] = target.grant("rule-a", 1, 8);
        assert!(approved(&metadata, 1, "rule-a", revision).is_none());
        metadata["feedback_handoff_grant"] = Value::Null;
        assert!(approved(&metadata, 1, "rule-a", revision).is_none());
    }

    #[test]
    fn patch_omission_preserves_destination_and_explicit_null_clears_it() {
        let old = json!({"event_config":destination_config()});
        let mut config = json!({"tags":["issue"]});
        assert!(
            destination(Some("task.created"), &mut config, &old, 1)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            config["feedback_handoff"],
            old["event_config"]["feedback_handoff"]
        );
        config["feedback_handoff"] = Value::Null;
        assert!(
            destination(Some("task.created"), &mut config, &old, 1)
                .unwrap()
                .is_none()
        );
        assert_eq!(config, json!({"tags":["issue"]}));
    }
}
