// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A signed-in editor authorizes one creation rule to send classified feedback.
//! The grant binds the destination, optional approved profile and locale.
//! Omission on PATCH preserves the destination. Explicit null removes it.

use super::{ApiResult, FastApiError, internal_error, invalid, triggers::matches_any};
use crate::cloud_projects::{
    cloud_project_not_found, members::has_permission, project_permission_statement,
    provider_access_statement, role_for_priority,
};
use crate::project_store::{self, LIVE};
use brz_mysql::{Json, Mysql, MysqlRow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub use wegent_protocol::feedback::CANDIDATE_TAG;
use wegent_protocol::feedback::Profile;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Destination {
    pub project_id: String,
    pub automation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    locale: Option<String>,
}

impl Destination {
    fn parse(value: &Value, source: i64) -> Option<Self> {
        if ["profile", "locale"]
            .iter()
            .any(|key| value.get(*key).is_some_and(Value::is_null))
        {
            return None;
        }
        let destination = Self::deserialize(value).ok()?;
        destination.classification_profile()?;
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

    pub fn classification_profile(&self) -> Option<Profile> {
        Profile::select(self.profile.as_deref(), self.locale.as_deref())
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
        invalid("feedback_handoff requires another project, a rule ID, and a supported classification profile and locale")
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

async fn writable_board(mysql: &impl Mysql, project: i64, actor: i32) -> ApiResult<Value> {
    let access: MysqlRow = mysql
        .fetch_optional(provider_access_statement(actor, project), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let priority = access.get_required("priority").map_err(internal_error)?;
    if !role_for_priority(priority).is_some_and(|role| has_permission(role, "Developer")) {
        return Err(FastApiError::forbidden("Insufficient permission"));
    }
    let metadata = access
        .get::<Json<Value>>("loop_items_metadata")
        .map_err(internal_error)?;
    Ok(metadata.map_or(Value::Null, |metadata| metadata.0))
}

pub(super) async fn validate_destination(
    mysql: &impl Mysql,
    actor: i32,
    destination: &Destination,
) -> ApiResult<()> {
    let invalid_target = || {
        invalid(
            "Choose an enabled task.created rule that can receive feedback candidates on a writable native project without a bound workflow or another handoff",
        )
    };
    let project = destination
        .project_id
        .parse::<i64>()
        .map_err(|_| invalid_target())?;
    let board = writable_board(mysql, project, actor).await?;
    if !accepts_board(&board, &destination.automation_id) {
        return Err(invalid_target());
    }
    let row: Option<(Option<Json<Value>>, Option<i32>)> = mysql
        .fetch_optional(
            format!("SELECT metadata,created_by_user_id FROM loop_items WHERE id=? AND cloud_project_id=? \
                AND resource_type='automation_rule' AND status='enabled' AND {LIVE}"),
            (destination.automation_id.as_str(), destination.project_id.as_str()),
        )
        .await
        .map_err(internal_error)?;
    let Some((Some(Json(rule)), Some(owner))) = row else {
        return Err(invalid_target());
    };
    if owner <= 0 || !accepts_candidates(&rule) {
        return Err(invalid_target());
    }
    // The scheduler acts as the rule creator. The grant holder creates the
    // Issue, so a different creator must also be able to see related Issues.
    if owner != actor {
        let security = board["default_issue_security"].as_str();
        let access: Option<(Option<i64>, Option<i64>)> = mysql
            .fetch_optional(project_permission_statement(owner, project), ())
            .await
            .map_err(internal_error)?;
        if !matches!(access, Some((Some(_), Some(priority))) if owner_can_dispatch(priority, security))
        {
            return Err(invalid_target());
        }
    }
    Ok(())
}

fn owner_can_dispatch(priority: i64, security: Option<&str>) -> bool {
    let required = if security == Some("related") {
        "Maintainer"
    } else {
        "Developer"
    };
    role_for_priority(priority).is_some_and(|role| has_permission(role, required))
}

/// Legacy project definitions infer DAG mode when they omit the stage mode.
pub fn bound_workflow(workflow: &Value) -> bool {
    workflow["stage_mode"] == "dag"
        || workflow["advancement_policy"] == "ai"
        || (workflow.get("stage_mode").is_none()
            && workflow["nodes"]
                .as_array()
                .is_some_and(|nodes| !nodes.is_empty()))
}

pub fn accepts_board(board: &Value, id: &str) -> bool {
    (board.is_null() || board.is_object())
        && (board["task_provider"].is_null() || board["task_provider"] == "local")
        && !bound_workflow(&board["workflow_definition"])
        && board["workflow_automation_id"] != id
}

fn dispatchable(target: &Value) -> bool {
    let Some(id) = target["id"].as_str() else {
        return false;
    };
    match target["kind"].as_str() {
        Some("human") => id.parse::<i32>().is_ok_and(|id| id > 0),
        Some("collaboration_group") => id.parse::<i64>().is_ok_and(|id| id > 0),
        Some("agent") => !id.trim().is_empty(),
        _ => false,
    }
}

/// Reject chaining even if a destination was edited after authorization.
pub fn accepts_candidates(metadata: &Value) -> bool {
    let config = &metadata["event_config"];
    metadata["trigger_type"] == "event"
        && metadata["event_type"] == "task.created"
        && (config.is_null() || config.is_object())
        && config["feedback_handoff"].is_null()
        && metadata["feedback_handoff_grant"].is_null()
        && (config["execution_target"].is_null() || config["execution_target"] == "existing_issue")
        && !bound_workflow(&config["runtime_workflow_definition"])
        // Creation selects before the internal hook exists. A generated
        // candidate has the native priority default and a single fixed tag.
        && !crate::project_authority::truthy(&config["subscription_id"])
        && matches_any(&config["sources"], &["wework", "local"])
        && matches_any(&config["priorities"], &["none"])
        && matches_any(&config["tags"], &[CANDIDATE_TAG])
        && matches_any(&config["repositories"], &[])
        && matches_any(&config["target_branches"], &[])
        && dispatchable(&metadata["dispatch_target"])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn destination_config() -> Value {
        json!({"feedback_handoff":{"project_id":"2","automation_id":"rule-b"}})
    }

    #[tokio::test]
    async fn destination_preflight_checks_access_without_reloading_the_grant_holder() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Col};
        let destination = Destination::parse(&destination_config()["feedback_handoff"], 1).unwrap();
        for (actor_priority, owner, security, owner_priority, error_status, queries) in [
            (4, 7, "open", 1, Some(403), 1),
            (2, 7, "related", 2, None, 2),
            (2, 8, "open", 2, None, 3),
            (2, 8, "open", 4, Some(422), 3),
            (2, 8, "related", 2, Some(422), 3),
            (2, 8, "related", 1, None, 3),
        ] {
            let database = MysqlRows::start(move |sql| {
                if sql.contains("loop_items_metadata") {
                    let board = json!({"default_issue_security":security});
                    return vec![
                        ("priority", Col::I64(actor_priority)),
                        ("loop_items_metadata", Col::Text(board.to_string())),
                    ];
                }
                if sql.contains("resource_type='automation_rule'") {
                    let rule = json!({"trigger_type":"event","event_type":"task.created",
                        "dispatch_target":{"kind":"human","id":"7"}});
                    return vec![
                        ("metadata", Col::Text(rule.to_string())),
                        ("created_by_user_id", Col::I32(owner)),
                    ];
                }
                vec![
                    ("workspace_id", Col::I64(44)),
                    ("priority", Col::I64(owner_priority)),
                ]
            })
            .await;
            let result = validate_destination(&database.mysql, 7, &destination).await;
            assert_eq!(
                result.as_ref().err().map(|error| error.status().as_u16()),
                error_status,
                "{owner} {security} {owner_priority}: {result:?}"
            );
            assert_eq!(database.queries().len(), queries);
        }
    }

    #[test]
    fn native_creation_cannot_bypass_the_destination_workflow() {
        let accepts = |board| accepts_board(&board, "rule-b");
        assert!(accepts(json!({})));
        assert!(accepts(
            json!({"task_provider":"local","workflow_automation_id":"other"})
        ));
        assert!(!accepts(json!({"task_provider":"github"})));
        assert!(!accepts(
            json!({"workflow_definition":{"advancement_policy":"ai"}})
        ));
        assert!(!accepts(
            json!({"workflow_definition":{"stage_mode":"dag"}})
        ));
        assert!(!accepts(
            json!({"workflow_definition":{"nodes":[{"id":"review"}]}})
        ));
        assert!(accepts(
            json!({"workflow_definition":{"stage_mode":"none","nodes":[{"id":"review"}]}})
        ));
        assert!(!accepts(json!({"workflow_automation_id":"rule-b"})));
    }

    #[test]
    fn rejects_chained_or_incompatible_candidate_rules() {
        let mut target = json!({"trigger_type":"event","event_type":"task.created",
            "event_config":{"tags":[CANDIDATE_TAG]},"dispatch_target":{"kind":"agent","id":"7"}});
        assert!(accepts_candidates(&target));
        for source in ["local", "wework"] {
            target["event_config"] = json!({"sources":[source],"priorities":["none","high"],
                "tags":["other",CANDIDATE_TAG]});
            assert!(accepts_candidates(&target));
        }
        for config in [
            destination_config(),
            json!({"priorities":["high"]}),
            json!({"subscription_id":"unrelated"}),
            json!({"sources":["github"]}),
            json!({"repositories":["acme/project"]}),
            json!({"target_branches":["main"]}),
            json!({"runtime_workflow_definition":{"stage_mode":"dag"}}),
            json!({"tags":["unrelated"]}),
            json!({"execution_target":"create_issue"}),
            json!({"execution_target":false}),
        ] {
            target["event_config"] = config;
            assert!(!accepts_candidates(&target), "{target}");
        }
        target["event_config"] = json!({});
        for kind in ["human", "collaboration_group"] {
            target["dispatch_target"] = json!({"kind":kind,"id":"not-numeric"});
            assert!(!accepts_candidates(&target));
            target["dispatch_target"]["id"] = json!("7");
            assert!(accepts_candidates(&target));
        }
    }

    #[test]
    fn only_an_explicit_cross_project_creation_destination_is_valid() {
        for value in [
            json!({}),
            json!({"project_id":"2","automation_id":"   "}),
            json!({"project_id":"02","automation_id":"rule-b"}),
            json!({"project_id":"1","automation_id":"rule-b"}),
            json!({"project_id":"2","automation_id":"rule-b","locale":"secret"}),
            json!({"project_id":"2","automation_id":"rule-b","profile":"private title"}),
            json!({"project_id":"2","automation_id":"rule-b","profile":null}),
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
