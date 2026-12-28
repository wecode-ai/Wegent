// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, SessionUser, database, hook, registered_endpoint, registration};
use crate::background_jobs::project::{authority, store::LIVE};
use crate::config::AuthConfig;
use brz_http_server::Query;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde_json::{Value, json};

const PAGE: usize = 64;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DirectoryQuery {
    after: Option<String>,
}

#[derive(FromMysqlRow)]
struct Candidate {
    position_id: String,
    agent_id: Option<String>,
    name: Option<String>,
    binding: Option<String>,
}

#[brz_http_server::get(
    "/api/v1/cloud-projects/:project_id/external-agents/a2a",
    api_log = false
)]
async fn directory(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[auth] user: SessionUser,
    project_id: i64,
    query: Query<DirectoryQuery>,
) -> Result<Value, FastApiError> {
    let actor = i64::from(user.0.id);
    let project = project_id.to_string();
    // A page may end at a private or revoked registration. Keep that
    // position opaque and bind it to the authenticated user and project.
    let scope = format!("a2a-directory:{project}:{actor}");
    let key = &auth_config.jwt_key;
    let after = match query.0.after {
        None => String::new(),
        Some(token) => hook::unprotect(key, &scope, &token)
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| super::super::invalid("Invalid A2A directory cursor"))?,
    };
    let rows = candidates(mysql, actor, &project, &after).await?;
    page(auth_config, rows, &scope, &registration::allowed_origins())
}

fn page(
    auth_config: &AuthConfig,
    rows: Vec<Candidate>,
    scope: &str,
    origins: &str,
) -> Result<Value, FastApiError> {
    let next = if rows.len() > PAGE {
        let position = rows[PAGE - 1].position_id.as_bytes();
        Some(
            hook::protect(&auth_config.jwt_key, scope, position)
                .ok_or_else(FastApiError::internal)?,
        )
    } else {
        None
    };
    let items: Vec<_> = rows
        .into_iter()
        .take(PAGE)
        .filter_map(|row| {
            let id = row.agent_id?;
            if row.position_id != registration::config_id(&id) {
                return None;
            }
            let endpoint = registered_endpoint(auth_config, &id, row.binding.as_deref()?)?;
            let name = row.name?;
            endpoint
                .approved(origins)
                .then(|| json!({"id":id,"name":name}))
        })
        .collect();
    Ok(json!({"items":items,"nextCursor":next}))
}

async fn candidates(
    mysql: &MysqlService,
    actor: i64,
    project: &str,
    after: &str,
) -> Result<Vec<Candidate>, FastApiError> {
    mysql
        .with_transaction(async |tx| {
            let access = match authority::execution_access_on(&mut &mut *tx, project, actor).await {
                Ok(access) => access,
                Err(error) => {
                    return match error.downcast::<brz_mysql::MysqlError>() {
                        Ok(error) => Err(error),
                        Err(_) => Ok(None),
                    };
                }
            };
            let rows = tx
                .fetch_all(
                    candidate_query(),
                    (project, after, access.workspace_id, project, actor),
                )
                .await?;
            Ok(Some(rows))
        })
        .await
        .map_err(database)?
        .ok_or_else(|| FastApiError::not_found("A2A directory unavailable"))
}

// Seek in registration order before filtering. Each external registration
// binds a standalone chat agent and an explicit Workspace grant. Never use
// a Team grant or infer a binding from an ordinary chat agent's metadata.
fn candidate_query() -> String {
    let live_agent = LIVE.replace("deleted_at", "a.deleted_at");
    format!(
        "SELECT c.id position_id,a.id agent_id,a.name,
            CAST(IF(a.id IS NULL,NULL,c.binding) AS CHAR CHARACTER SET utf8mb4) binding
         FROM (
            SELECT id,loop_item_id,
                IF(CAST(status AS BINARY)='active' AND {LIVE},metadata->>'$.a2a',NULL) binding
            FROM loop_items FORCE INDEX(idx_loop_items_project_type)
            WHERE cloud_project_id=? AND resource_type='external_agent' AND id>?
            ORDER BY id LIMIT {}
         ) c
         LEFT JOIN resource_members g FORCE INDEX(uniq_resource_members_entity)
            ON g.resource_type='Workspace' AND g.resource_id=?
            AND g.entity_type='project_agent' AND g.entity_id=c.loop_item_id COLLATE utf8mb4_unicode_ci
         LEFT JOIN loop_items a ON a.id=c.loop_item_id AND a.cloud_project_id=?
            AND a.resource_type='chat_agent' AND a.status='active' AND {live_agent}
            AND CAST(a.id AS BINARY)=CAST(c.loop_item_id AS BINARY)
            AND CAST(a.metadata->>'$.runtime' AS BINARY)='external'
            AND CAST(a.metadata->>'$.external_transport' AS BINARY)='a2a'
            AND (a.metadata->'$.wegent_team_id' IS NULL OR a.metadata->'$.wegent_team_id'=CAST('null' AS JSON))
            AND (NOT (CAST(a.metadata->>'$.visibility' AS BINARY)<=>'private') OR a.created_by_user_id=?)
            AND CAST(g.status AS BINARY)='approved'
            AND CAST(g.`role` AS BINARY) IN ('Owner','Maintainer','Developer')
         ORDER BY c.id", PAGE + 1
    )
}

#[cfg(test)]
pub(crate) async fn verify_directory(state: &crate::AppState) -> anyhow::Result<()> {
    let binding = hook::protect(
        &state.auth.jwt_key,
        "91007",
        br#"{"url":"https://agent.test/rpc"}"#,
    )
    .unwrap();
    state.mysql.execute(
        "INSERT INTO loop_items (id,resource_type,cloud_project_id,loop_item_id,name,description,status,
             metadata,created_by_user_id,created_at,updated_at) VALUES
         ('91007','chat_agent','1001',NULL,'Release','','active',
             JSON_OBJECT('runtime','external','external_transport','a2a','visibility','private'),7,NOW(),NOW()),
         ('external-config:91007','external_agent','1001','91007','','','active',
             JSON_OBJECT('a2a',?),7,NOW(),NOW())", (binding,)
    ).await?;
    state.mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,`role`,status,
              invited_by_user_id,requested_at,created_at,updated_at)
         VALUES ('Workspace',2001,'project_agent','91007','Developer','approved',7,NOW(),NOW(),NOW())", ()
    ).await?;
    let read = async |actor, origins: &str| {
        let rows = candidates(&state.mysql, actor, "1001", "").await.unwrap();
        page(&state.auth, rows, "test", origins).unwrap()
    };
    let origin = "https://agent.test";
    let empty = json!({"items":[],"nextCursor":null});
    assert_eq!(
        read(7, origin).await,
        json!({"items":[{"id":"91007","name":"Release"}],"nextCursor":null})
    );
    assert_eq!(read(7, "").await, empty);
    assert_eq!(read(8, origin).await, empty);
    state
        .mysql
        .execute(
            "UPDATE resource_members SET status='rejected' WHERE resource_type='Workspace'
             AND resource_id=2001 AND entity_type='project_agent' AND entity_id='91007'",
            (),
        )
        .await?;
    assert_eq!(read(7, origin).await, empty);
    Ok(())
}
