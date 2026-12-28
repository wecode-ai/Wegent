// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{Deserialize, Serialize};
use crate::config::AuthConfig;
use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use wegent_identity::auth::{get_current_user, session_auth_error};
use wegent_identity::task_token::{extract_token_from_header, verify_mcp_task_token};

#[derive(Serialize)]
struct SessionIdentity {
    user_id: i32,
    user_name: String,
}

// The private registry has no gateway authenticator. Use the exact SessionUser
// verifier here, including its active-account check and bearer challenge.
#[brz_http_server::post("/uds/auth/session", group = ipc, access = public)]
async fn session(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[header("authorization")] authorization: Option<&str>,
) -> Result<SessionIdentity, FastApiError> {
    let user = get_current_user(auth_config, mysql, authorization)
        .await
        .map_err(session_auth_error)?;
    Ok(SessionIdentity {
        user_id: user.id,
        user_name: user.user_name,
    })
}

#[derive(Deserialize, Serialize)]
struct TaskIdentity {
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
    user_name: String,
    dispatch_id: Option<String>,
    dispatch_role: Option<String>,
    manager_agent_id: Option<String>,
    device_manager_execution_id: Option<i64>,
    #[serde(rename(deserialize = "exp"))]
    expire_at: Option<i64>,
    // Legacy tasks require a persisted scope lookup; never default to false.
    #[serde(skip_deserializing)]
    project_group_execution: Option<bool>,
    #[serde(skip_deserializing)]
    personal_runtime_control: bool,
}

fn task_identity(claims: serde_json::Value) -> Option<TaskIdentity> {
    let scope = claims["project_group_execution"].as_bool();
    let personal = claims["personal_runtime_control"] == true;
    let mut identity: TaskIdentity = serde_json::from_value(claims).ok()?;
    identity.personal_runtime_control = personal;
    identity.project_group_execution = if identity.device_manager_execution_id.is_some()
        || identity
            .dispatch_id
            .as_deref()
            .is_some_and(|id| id.starts_with("collaboration-group:"))
    {
        Some(true)
    } else {
        scope
    };
    Some(identity)
}

#[brz_http_server::post("/uds/auth/task", group = ipc, access = public)]
async fn task(
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[header("authorization")] authorization: Option<&str>,
) -> Result<TaskIdentity, FastApiError> {
    authorization
        .and_then(extract_token_from_header)
        .and_then(|token| verify_mcp_task_token(auth_config, token).ok())
        .and_then(|(claims, _)| task_identity(claims))
        .ok_or_else(|| FastApiError::unauthorized("Could not validate credentials"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn project_authority_preserves_legacy_and_forced_scopes() {
        let mut claims =
            json!({"task_id":1,"subtask_id":2,"user_id":3,"user_name":"caller","exp":123});
        let legacy = task_identity(claims.clone()).unwrap();
        assert_eq!(legacy.project_group_execution, None);
        assert_eq!(serde_json::to_value(legacy).unwrap()["expire_at"], 123);
        claims["project_group_execution"] = json!(false);
        assert_eq!(
            task_identity(claims.clone())
                .unwrap()
                .project_group_execution,
            Some(false)
        );
        claims["dispatch_id"] = json!("collaboration-group:4");
        assert_eq!(
            task_identity(claims.clone())
                .unwrap()
                .project_group_execution,
            Some(true)
        );
        claims["dispatch_id"] = json!(null);
        claims["device_manager_execution_id"] = json!(0);
        assert_eq!(
            task_identity(claims).unwrap().project_group_execution,
            Some(true)
        );
    }
}
