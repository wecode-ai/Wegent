// SPDX-License-Identifier: Apache-2.0
//! Retain the execution scope of the credential selected by flexible authentication.
use super::*;

pub struct ScopedUser(pub UserRow, pub ExecutionScope);
#[derive(Debug, PartialEq, Eq)]
pub enum ExecutionScope {
    Personal,
    ProjectGroup,
    LegacyTask(i64),
}

#[derive(Deserialize)]
pub(super) struct TaskTokenClaims {
    #[serde(rename = "type")]
    token_type: String,
    pub(super) user_id: i32,
    task_id: i64,
    #[serde(rename = "subtask_id")]
    _subtask_id: i64,
    #[serde(rename = "user_name")]
    _user_name: String,
    project_group_execution: Option<serde_json::Value>,
    device_manager_execution_id: Option<serde_json::Value>,
    dispatch_id: Option<serde_json::Value>,
}

impl TaskTokenClaims {
    pub(super) fn verified(config: &AuthConfig, token: &str) -> Option<Self> {
        let claims = decode_with_keys::<Self>(config, token)?;
        (claims.token_type == "task_token").then_some(claims)
    }
    pub(super) fn scope(&self) -> ExecutionScope {
        if self.device_manager_execution_id.is_some()
            || self
                .dispatch_id
                .as_ref()
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.starts_with("collaboration-group:"))
        {
            return ExecutionScope::ProjectGroup;
        }
        match self
            .project_group_execution
            .as_ref()
            .and_then(|v| v.as_bool())
        {
            Some(true) => ExecutionScope::ProjectGroup,
            None if self.task_id > 0 => ExecutionScope::LegacyTask(self.task_id),
            _ => ExecutionScope::Personal,
        }
    }
}
impl brz_http_server::Authenticator<ScopedUser> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<ScopedUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        let x_api_key = request
            .header("x-api-key")
            .and_then(|value| std::str::from_utf8(value).ok());
        let headers = crate::headers::OwnedHeaders::from_pairs([
            ("authorization", authorization),
            ("x-api-key", x_api_key),
        ]);
        get_scoped_user(&self.state().auth, &self.state().mysql, &headers.view())
            .await
            .map_err(flexible_failure)
    }

    fn api_log_id<'a>(&'a self, principal: &'a ScopedUser) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        flexible_rejection(failure, arena)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn mandatory_claims_and_group_overrides() {
        let mut v =
            json!({"type":"task_token","user_id":1,"task_id":2,"user_name":"u","subtask_id":3});
        let scope = |v: &serde_json::Value| {
            serde_json::from_value::<TaskTokenClaims>(v.clone())
                .unwrap()
                .scope()
        };
        assert_eq!(scope(&v), ExecutionScope::LegacyTask(2));
        v["project_group_execution"] = json!(false);
        assert_eq!(scope(&v), ExecutionScope::Personal);
        v["dispatch_id"] = json!("collaboration-group:5");
        assert_eq!(scope(&v), ExecutionScope::ProjectGroup);
        v["dispatch_id"] = json!(null);
        v["device_manager_execution_id"] = json!(0);
        assert_eq!(scope(&v), ExecutionScope::ProjectGroup);
        for key in ["user_id", "task_id", "user_name", "subtask_id"] {
            let mut bad = v.clone();
            bad.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<TaskTokenClaims>(bad).is_err());
        }
    }
}
