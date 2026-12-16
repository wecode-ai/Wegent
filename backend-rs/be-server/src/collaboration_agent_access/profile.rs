// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The collaboration editor reads and changes only the Team's public profile
//! and its leader's supplemental prompt. Bot and Ghost settings stay private.
use super::authorization::agent_access;
use crate::{
    auth::SessionUser, cloud_projects::internal_error, http_compat::FastApiError, state::AppState,
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(test)]
#[path = "profile_tests.rs"]
pub(super) mod tests;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    display_name: String,
    description: String,
    category: String,
    instructions: String,
    version: String,
}

impl Profile {
    fn validate(&self) -> Result<(), FastApiError> {
        if self.display_name.trim().is_empty()
            || self.display_name.chars().count() > 100
            || self.description.chars().count() > 20_000
            || self.category.chars().count() > 64
            || self.instructions.chars().count() > 50_000
            || self.version.is_empty()
        {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid collaboration agent profile",
            ));
        }
        Ok(())
    }
}

#[derive(FromMysqlRow)]
struct Snapshot {
    name: String,
    fields: Json<Value>,
    prompt_path: String,
    version: String,
}

impl Snapshot {
    fn profile(self) -> Profile {
        let fields = self.fields.0;
        Profile {
            display_name: fields["display_name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(&self.name)
                .into(),
            description: fields["description"].as_str().unwrap_or_default().into(),
            category: fields["category"].as_str().unwrap_or_default().into(),
            instructions: fields["instructions"].as_str().unwrap_or_default().into(),
            version: self.version,
        }
    }
}

async fn snapshot(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
    write: bool,
) -> MysqlResult<Option<Snapshot>> {
    let lock = if write {
        "FOR UPDATE OF k FOR SHARE OF u"
    } else {
        "FOR SHARE OF k,u"
    };
    let access = agent_access(actor, true);
    // Select the same leader as the Team editor, including solo Teams. Bind
    // the version to that member and its profile, even for same-second edits.
    tx.fetch_optional(
        format!(
            "SELECT k.name, p.fields,
                    CAST(CONCAT(leader.path,'.prompt') AS CHAR(64) CHARACTER SET utf8mb4) AS prompt_path,
                    SHA2(JSON_ARRAY(k.id,k.user_id,k.namespace,k.name,k.updated_at,leader.path,
                         JSON_EXTRACT(k.json,CONCAT(leader.path,'.botRef')),p.fields),256) AS version
             FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
             JOIN LATERAL (
                SELECT COALESCE(SUBSTRING_INDEX(JSON_UNQUOTE(
                    JSON_SEARCH(k.json,'one','leader',NULL,'$.spec.members[*].role')
                ),'.role',1),'$.spec.members[0]') AS path
             ) leader ON TRUE
             JOIN LATERAL (
                SELECT JSON_OBJECT(
                   'display_name',k.json->'$.metadata.displayName',
                   'description',k.json->'$.spec.description',
                   'category',k.json->'$.metadata.labels.collaboration_category',
                   'instructions',JSON_EXTRACT(k.json,CONCAT(leader.path,'.prompt'))
                ) AS fields
             ) p ON TRUE
             WHERE k.id=? AND {access}
               AND JSON_TYPE(k.json->'$.metadata')='OBJECT'
               AND COALESCE(JSON_TYPE(k.json->'$.metadata.labels'),'NULL') IN ('NULL','OBJECT')
               AND JSON_TYPE(k.json->'$.spec.members')='ARRAY'
               AND JSON_TYPE(JSON_EXTRACT(k.json,leader.path))='OBJECT' {lock}"
        ),
        (team_id,),
    ).await
}

fn unavailable() -> FastApiError {
    FastApiError::not_found("Agent profile unavailable")
}

#[brz_http_server::get("/api/v1/collaboration-agents/:team_id/profile", api_log = false)]
async fn read_profile(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<Profile, FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| snapshot(tx, team_id, user.id, false).await)
        .await
        .map_err(internal_error)?
        .map(Snapshot::profile)
        .ok_or_else(unavailable)
}

#[brz_http_server::patch("/api/v1/collaboration-agents/:team_id/profile", api_log = false)]
async fn update_profile(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
    body: Profile,
) -> Result<Response, FastApiError> {
    body.validate()?;
    state.mysql.with_transaction(async |tx| {
        let Some(current) = snapshot(tx, team_id, user.id, true).await? else {
            return Ok(Err(unavailable()));
        };
        if current.version != body.version {
            return Ok(Err(FastApiError::detail(StatusCode::CONFLICT, "Agent profile changed")));
        }
        // Match TeamUpdate's optional labels representation. Only the category
        // key can change, including when it is the last key being removed.
        let category = body.category.trim();
        tx.execute(
            "UPDATE kinds SET json=JSON_SET(json,
                '$.metadata.displayName',?, '$.spec.description',?,
                '$.metadata.labels',IF(?='',
                    NULLIF(JSON_REMOVE(json->'$.metadata.labels','$.collaboration_category'),JSON_OBJECT()),
                    JSON_SET(IF(JSON_TYPE(json->'$.metadata.labels')='OBJECT',
                        json->'$.metadata.labels',JSON_OBJECT()),'$.collaboration_category',?)),
                ?,?), updated_at=NOW() WHERE id=?",
            (body.display_name.trim(), body.description.as_str(), category, category,
             current.prompt_path.as_str(), body.instructions.as_str(), team_id),
        ).await?;
        Ok(Ok(()))
    }).await.map_err(internal_error)??;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}
