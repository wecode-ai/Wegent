// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::http_compat::validation::{self, Issue, Rule, defaulted, optional};

#[derive(Debug)]
pub(super) struct Create {
    pub user_id: i64,
    pub role: String,
    pub entity_type: String,
    pub entity_id: String,
    pub snapshot: Option<String>,
    pub implicit_user: bool,
}

const ROLES: Rule = Rule::Enum(&[
    "Owner",
    "Maintainer",
    "Developer",
    "Reporter",
    "Viewer",
    "RestrictedAnalyst",
]);

fn assignable(role: &mut Value) -> Result<(), Issue> {
    if role == "Owner" {
        let reason = "Owner role cannot be assigned via API";
        return Err(Issue::value(reason).context(json!({"error": reason})));
    }
    Ok(())
}

impl Create {
    pub fn parse(mut body: Value) -> Result<Self, Error> {
        validation::validate(
            &mut body,
            &[
                defaulted("user_id", Rule::Integer),
                defaulted("role", Rule::After(&ROLES, assignable)),
                optional("entity_type", Rule::Text),
                optional("entity_id", Rule::Text),
                optional("entity_display_name", Rule::Text),
            ],
        )?;
        let user_id = body["user_id"].as_i64().unwrap_or_default();
        let role = body["role"].as_str().unwrap_or("Reporter").to_owned();
        let text = |name: &str| body[name].as_str().filter(|s| !s.is_empty());
        let implicit_user = text("entity_type").is_none();
        let entity_type = text("entity_type").unwrap_or("user").to_lowercase();
        let entity_id = text("entity_id");
        if entity_type != "user" && (entity_id.is_none() || user_id != 0) {
            let reason = if entity_id.is_none() {
                "entity_id is required for non-user entity members"
            } else {
                "user_id must be 0 for non-user entity members"
            };
            return Err(Error::request_validation(json!([{
                "type":"value_error","loc":["body"],"msg":format!("Value error, {reason}"),
                "input":body,"ctx":{"error":reason}
            }])));
        }
        let snapshot = match entity_type.as_str() {
            "user" | "namespace" => None,
            _ => text("entity_display_name").map(str::to_owned),
        };
        Ok(Self {
            user_id,
            role,
            entity_type,
            implicit_user,
            snapshot,
            entity_id: entity_id
                .map(str::to_owned)
                .unwrap_or_else(|| user_id.to_string()),
        })
    }

    pub fn namespace_id(&self) -> Option<i64> {
        (self.entity_type == "namespace")
            .then(|| self.entity_id.trim().parse().ok())
            .flatten()
    }

    pub fn validate_child(&self, group: &str, target: Option<&str>) -> Result<(), Error> {
        if self.role != "Reporter" {
            return Err(bad(
                "Team namespace authorization only supports Reporter role",
            ));
        }
        if group == "default" {
            return Err(bad("Only group teams can be authorized to child groups"));
        }
        if self.namespace_id().is_none() {
            return Err(bad("namespace entity_id must be a namespace id"));
        }
        let target = target.ok_or_else(|| bad("Target namespace not found"))?;
        if target == group {
            return Err(bad("Cannot authorize a team to its own group"));
        }
        if !target.starts_with(&format!("{group}/")) {
            return Err(bad(
                "Team can only be authorized to child groups of its namespace",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_identity_and_role_before_access() {
        let user = Create::parse(json!({"user_id":"42","entity_display_name":"snapshot"})).unwrap();
        assert_eq!(
            (user.user_id, user.role.as_str(), user.entity_id.as_str()),
            (42, "Reporter", "42")
        );
        assert!(user.snapshot.is_none());
        for input in [
            json!({"role":"Owner"}),
            json!({"entity_type":"namespace"}),
            json!({"entity_type":"namespace","entity_id":"17","user_id":5}),
        ] {
            assert_eq!(
                Create::parse(input).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }

    #[test]
    fn namespace_grants_require_a_real_child_and_reporter() {
        let mut child = Create::parse(json!({"entity_type":"NAMESPACE","entity_id":"3"})).unwrap();
        assert_eq!(child.namespace_id(), Some(3));
        assert!(child.validate_child("a", Some("a/b/c")).is_ok());
        for group in [None, Some("a"), Some("ab/c")] {
            assert!(child.validate_child("a", group).is_err());
        }
        child.role = "Developer".into();
        assert!(child.validate_child("a", Some("a/b")).is_err());
    }
}
