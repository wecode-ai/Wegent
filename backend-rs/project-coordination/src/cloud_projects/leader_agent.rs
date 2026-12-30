// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A project leader references one project binding and conveys no execution grant.
use super::{
    cloud_project_not_found,
    collaboration_access::{CollaborativeProject, authorized_project_on},
    internal_error,
    members::has_permission,
    parse_project_id, role_for_priority,
};
use crate::{ProjectState, auth::RuntimeAccount, http_compat::FastApiError};
use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    pub version: i64,
    #[serde(deserialize_with = "serde::Deserialize::deserialize")]
    pub leader_agent_id: Option<String>,
}

fn decode(body: Value) -> Result<Input, FastApiError> {
    serde_json::from_value::<Input>(body)
        .ok()
        .filter(|input| {
            input.version > 0
                && input
                    .leader_agent_id
                    .as_ref()
                    .is_none_or(|id| !id.trim().is_empty() && id.trim() == id)
        })
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid project leader or version",
            )
        })
}

#[brz_http_server::put("/api/v1/cloud-projects/:project_id/leader-agent", group = project_coordination)]
async fn set_project_leader(
    #[inject(state)] state: &ProjectState,
    project_id: &str,
    #[auth] caller: RuntimeAccount,
    body: Value,
) -> Result<CollaborativeProject, FastApiError> {
    save(
        &state.mysql,
        parse_project_id(project_id)?,
        caller.id,
        &caller.user_name,
        decode(body)?,
    )
    .await
}

pub(super) async fn save<M: Mysql>(
    mysql: &M,
    project: i64,
    user: i32,
    name: &str,
    input: Input,
) -> Result<CollaborativeProject, FastApiError> {
    transaction_outcome::run(mysql, async |mut tx| {
        let access = authorized_project_on(&mut tx, user, project)
            .await.map_err(internal_error)?.ok_or_else(cloud_project_not_found)?;
        if !role_for_priority(access.priority).is_some_and(|role| has_permission(role, "Maintainer")) {
            return Err(FastApiError::forbidden("Insufficient permission"));
        }
        let id = project.to_string();
        // Acquire locks in the same order as Agent removal.
        let locked: Option<(i64,)> = tx.fetch_optional(
            "SELECT version FROM loop_items WHERE id=? AND resource_type='project' AND status='active' FOR UPDATE",
            (id.as_str(),),
        ).await.map_err(internal_error)?;
        if locked != Some((input.version,)) {
            return Err(FastApiError::detail(StatusCode::CONFLICT, "Project changed; refresh and try again"));
        }
        if let Some(agent) = &input.leader_agent_id {
            let active: Option<(String,)> = tx.fetch_optional(
                "SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='chat_agent' AND status='active'
                 AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.visibility')), 'public') <> 'private' FOR UPDATE",
                (agent.as_str(), id.as_str()),
            ).await.map_err(internal_error)?;
            if active.as_ref().map(|row| &row.0) != Some(agent) {
                return Err(FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "An active shared project Agent is required"));
            }
        }
        tx.execute("UPDATE loop_items SET metadata=IF(? IS NULL,
                JSON_REMOVE(COALESCE(metadata,JSON_OBJECT()),'$.leader_agent_id'),
                JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.leader_agent_id',?)),
                updated_by_user_id=?, updated_at=UTC_TIMESTAMP(6), version=version+1 WHERE id=?",
                (input.leader_agent_id.clone(), input.leader_agent_id, user, id)
        ).await.map_err(internal_error)?;
        let saved = authorized_project_on(&mut tx, user, project)
            .await.map_err(internal_error)?.ok_or_else(cloud_project_not_found)?;
        Ok(Completion::Commit(saved.response(user, name)))
    }, FastApiError::internal).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_explicit_null_can_clear_a_leader() {
        for value in [
            json!({"version":1}),
            json!({"version":1,"leader_agent_id":""}),
            json!({"version":1,"leader_agent_id":9}),
            json!({"version":0,"leader_agent_id":null}),
        ] {
            assert!(decode(value).is_err());
        }
        assert!(
            decode(json!({"version":1,"leader_agent_id":null}))
                .unwrap()
                .leader_agent_id
                .is_none()
        );
    }
}
