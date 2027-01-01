// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{AuthConfig, Execution, ResourceLookup};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use wegent_identity::task_token::RuntimeIdentity;

// The admitted assignment owns the plugin identity across all member profiles.
// Model and callback credentials remain bound to their execution actors.
pub(super) struct PullRuntimeToken {
    identity: RuntimeIdentity,
    started: Option<i64>,
    token: Option<String>,
}

impl PullRuntimeToken {
    pub(super) fn new(row: &Execution, device: &str, task: &str) -> Self {
        Self {
            identity: RuntimeIdentity::dispatch(row.assigner_user_id, device, task, row.id),
            started: row
                .start_requested_at
                .map(|time| time.and_utc().timestamp()),
            token: None,
        }
    }

    pub(super) async fn apply(
        &mut self,
        lookup: ResourceLookup<'_>,
        auth_config: &AuthConfig,
        user: &crate::auth::UserRow,
        execution: &mut Value,
    ) -> Result<()> {
        if self.token.is_none() {
            ensure!(self.identity.actor > 0, "Missing collaboration initiator");
            let loaded: (String,);
            let name = if i64::from(user.id) == self.identity.actor {
                user.user_name.as_str()
            } else {
                loaded = lookup
                    .mysql
                    .fetch_one(
                        "SELECT user_name FROM users WHERE id = ? AND is_active = 1",
                        (self.identity.actor,),
                    )
                    .await?;
                loaded.0.as_str()
            };
            self.issue(auth_config, name)?;
        }

        self.bind(execution)
    }

    fn issue(&mut self, auth: &AuthConfig, name: &str) -> Result<()> {
        ensure!(
            self.identity.actor > 0 && !name.trim().is_empty(),
            "Invalid collaboration initiator"
        );
        self.token = Some(
            self.identity
                .issue(
                    auth,
                    name,
                    self.started
                        .unwrap_or_else(|| chrono::Utc::now().timestamp()),
                )
                .map_err(|_| anyhow::anyhow!("Unable to sign collaboration runtime credential"))?,
        );
        Ok(())
    }

    fn bind(&self, execution: &mut Value) -> Result<()> {
        let token = self
            .token
            .as_ref()
            .context("Missing collaboration runtime credential")?;
        execution["runtime_auth_token"] = Value::String(token.clone());
        if execution["task_data"]["project_group_execution"] == true {
            execution["remote_personal_runtime_identity"] = Value::Bool(true);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{ClaimPreparation, wire_request};
    use super::*;
    use serde_json::json;

    #[test]
    fn pull_keeps_initiator_identity_across_devices_and_member_profiles() {
        let auth = AuthConfig {
            jwt_key: "test-key".into(),
            legacy_jwt_keys: vec![],
            algorithm: "HS256".into(),
        };
        let prepared = ClaimPreparation::profile_template("task".into(), 1);
        let mut credential = PullRuntimeToken {
            identity: RuntimeIdentity::dispatch(7, "device", "task", 17),
            started: None,
            token: None,
        };
        assert!(credential.issue(&auth, "").is_err());
        assert!(credential.bind(&mut json!({})).is_err());
        credential.issue(&auth, "initiator").unwrap();
        for group in [false, true] {
            for actor in [7, 9, 42] {
                let mut execution = json!({"user_id":actor,"user_name":"execution-account","auth_token":"callback"});
                if group {
                    execution["task_data"] = json!({"project_group_execution":true});
                }
                credential.bind(&mut execution).unwrap();
                let payload = wire_request(json!({}), execution, &prepared);
                let request = &payload["executionRequest"];
                assert_eq!(request["auth_token"], "callback");
                assert_eq!(request["user_id"], actor);
                let token = request["runtime_auth_token"].as_str().unwrap();
                let identity =
                    wegent_identity::task_token::verify_credential(&auth, token).unwrap();
                assert_eq!(identity.user_id, 7);
                assert_eq!(identity.user_name, "initiator");
                assert_eq!((identity.task_id, identity.subtask_id), (0, 0));
                assert!(!identity.project_group_execution);
                assert_eq!(request["remote_personal_runtime_identity"] == true, group);
            }
        }
    }
}
