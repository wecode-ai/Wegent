// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Offer inventory is evaluated for the grantor, never the recipient.
use super::{
    FastApiError, FromMysqlRow, Query, Serialize, SessionUser, internal_error, owns_agent,
    resource_grants::BINDING,
};
use crate::loop_item_executions::agent_offer::PROJECT_SCOPE;
use crate::{
    cloud_projects::collaboration_access::access_sql_for_project_ids,
    loop_item_executions::agent_offer::resource_scope_sql,
};
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use serde::Deserialize;

#[derive(Serialize)]
struct Choice {
    id: String,
    name: String,
    namespace: String,
}

#[derive(Serialize)]
struct Options {
    devices: Vec<Choice>,
    models: Vec<Choice>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct DraftScope {
    namespace: Option<String>,
}

#[brz_http_server::get(
    "/api/v1/collaboration-agents/:team_id/resource-options",
    api_log = false
)]
async fn resource_options(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<Options, FastApiError> {
    load_options(mysql, user, Some(team_id), "default").await
}

#[brz_http_server::get("/api/v1/collaboration-agents/resource-options", api_log = false)]
async fn draft_options(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    query: Query<DraftScope>,
) -> Result<Options, FastApiError> {
    load_options(
        mysql,
        user,
        None,
        query.0.namespace.as_deref().unwrap_or("default"),
    )
    .await
}

async fn load_options(
    mysql: &MysqlService,
    user: SessionUser,
    team_id: Option<i64>,
    draft_namespace: &str,
) -> Result<Options, FastApiError> {
    mysql
        .with_transaction(async |tx| {
            let namespace = if let Some(id) = team_id {
                let Some((ns,)): Option<(String,)> = tx
                    .fetch_optional(
                        "SELECT namespace FROM kinds WHERE id=? AND user_id=? AND kind='Team'
                 AND is_active=TRUE AND namespace NOT LIKE 'projects/%' FOR SHARE",
                        (id, user.id),
                    )
                    .await?
                else {
                    return Ok(Err(FastApiError::not_found("Agent not found")));
                };
                ns
            } else {
                draft_namespace.to_owned()
            };
            let label = super::resource_grants::label_sql("k");
            let scope = resource_scope_sql("t", "k");
            let inventory: Vec<(String, String, String, String)> = tx
                .fetch_all(
                    format!(
                        "SELECT k.kind, CAST(k.id AS CHAR), k.namespace,
             {label}
             FROM (SELECT ? AS user_id, ? AS namespace) t JOIN kinds k
               ON ((k.namespace='default' AND k.user_id=t.user_id)
                   OR (k.namespace=? AND k.namespace <> 'default'))
             WHERE k.kind IN ('Device','Model') AND {scope}
             ORDER BY k.namespace,k.name,k.id"
                    ),
                    (user.id, namespace.as_str(), namespace.as_str()),
                )
                .await?;
            let mut devices = Vec::new();
            let mut models = Vec::new();
            for (kind, id, namespace, name) in inventory {
                let choice = Choice {
                    id,
                    name,
                    namespace,
                };
                match kind.as_str() {
                    "Device" => devices.push(choice),
                    "Model" => models.push(choice),
                    _ => continue,
                }
            }
            Ok(Ok(Options { devices, models }))
        })
        .await
        .map_err(internal_error)?
}

#[derive(Serialize, FromMysqlRow)]
struct Project {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct ProjectOptions {
    projects: Vec<Project>,
}

#[brz_http_server::get(
    "/api/v1/collaboration-agents/:team_id/project-options",
    api_log = false
)]
async fn project_options(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<ProjectOptions, FastApiError> {
    mysql
        .with_transaction(async |tx| {
            if !owns_agent(tx, team_id, user.id, false).await? {
                return Ok(Err(FastApiError::not_found("Agent not found")));
            }
            // Narrow by indexed caller memberships and agent bindings first. Public
            // access alone is read-only. The CP query below resolves all roles,
            // inheritance, overrides and ambiguous parents for these candidates.
            let user_key = user.id.to_string();
            let candidates: Vec<(i64,)> = tx
                .fetch_all(
                    format!(
                        "WITH spaces AS (
                             SELECT id FROM kinds
                             WHERE user_id=? AND kind='CollaborationWorkspace' AND is_active=TRUE
                             UNION
                             SELECT resource_id FROM resource_members
                             WHERE entity_type='user' AND entity_id=? AND status='approved'
                               AND resource_type='Workspace'
                         ), candidates AS (
                             SELECT resource_id FROM resource_members
                             WHERE entity_type='user' AND entity_id=? AND status='approved'
                               AND resource_type='CloudProject'
                             UNION
                             SELECT m.resource_id FROM spaces s STRAIGHT_JOIN resource_members m
                               ON m.entity_type='workspace' AND m.entity_id=CONCAT('',s.id)
                              AND m.status='approved' AND m.resource_type='CloudProject'
                         )
                         SELECT c.resource_id FROM candidates c
                         JOIN LATERAL (
                             SELECT 1 AS bound FROM loop_items a
                             WHERE a.cloud_project_id=CONCAT('',c.resource_id)
                               AND {BINDING} AND {PROJECT_SCOPE} LIMIT 1
                         ) binding ON TRUE WHERE c.resource_id>0"
                    ),
                    (user.id, user_key.as_str(), user_key.as_str(), team_id.to_string()),
                )
                .await?;
            if candidates.is_empty() {
                return Ok(Ok(ProjectOptions { projects: Vec::new() }));
            }
            let ids: Vec<_> = candidates.into_iter().map(|(id,)| id).collect();
            let access = access_sql_for_project_ids(user.id, &ids);
            let projects = tx
                .fetch_all(
                    format!(
                        "SELECT p.loop_items_id AS id, COALESCE(p.loop_items_name,p.loop_items_id) AS name
                         FROM ({access}) p WHERE p.anon_1_priority<=2
                           AND CAST(p.loop_items_id AS BINARY)=CAST(CAST(p.loop_items_id AS SIGNED) AS BINARY)
                         ORDER BY name,id"
                    ),
                    (),
                )
                .await?;
            Ok(Ok(ProjectOptions { projects }))
        })
        .await
        .map_err(internal_error)?
}
#[cfg(test)]
pub(super) async fn verify(state: &crate::AppState) -> anyhow::Result<()> {
    use super::tests::session;
    let draft = draft_options(
        &state.mysql,
        session(state, "qa-owner").await,
        Query(DraftScope::default()),
    )
    .await
    .unwrap();
    assert!(draft.devices.iter().any(|d| d.id == "4501"));
    assert!(draft.models.iter().any(|m| m.id == "4502"));
    let observer = draft_options(
        &state.mysql,
        session(state, "qa-observer").await,
        Query(DraftScope::default()),
    )
    .await
    .unwrap();
    assert!(!observer.devices.iter().any(|d| d.id == "4501"));
    assert!(!observer.models.iter().any(|m| m.id == "4502"));
    let read =
        async |name: &str| resource_options(&state.mysql, session(state, name).await, 3001).await;
    let denied = read("qa-observer").await.err().unwrap();
    assert_eq!(denied.status(), brz_http_server::StatusCode::NOT_FOUND);
    let options = read("qa-owner").await.unwrap();
    assert!(options.devices.iter().any(|d| d.id == "4501"));
    assert!(
        !options
            .devices
            .iter()
            .any(|d| matches!(d.id.as_str(), "4503" | "4504" | "4505"))
    );
    assert!(options.models.iter().any(|m| m.id == "4502"));
    let options = project_options(&state.mysql, session(state, "qa-owner").await, 3001)
        .await
        .unwrap();
    assert_eq!(options.projects.len(), 1);
    assert_eq!(options.projects[0].id, "1001");
    state
        .mysql
        .execute(
            "UPDATE loop_items SET status='disabled' WHERE id='grant-test'",
            (),
        )
        .await?;
    let inactive = project_options(&state.mysql, session(state, "qa-owner").await, 3001)
        .await
        .unwrap();
    assert!(inactive.projects.is_empty());
    state
        .mysql
        .execute(
            "UPDATE loop_items SET status='active' WHERE id='grant-test'",
            (),
        )
        .await?;
    verify_group_options(state).await?;
    Ok(())
}

#[cfg(test)]
async fn verify_group_options(state: &crate::AppState) -> anyhow::Result<()> {
    use super::{AccessPatch, tests::session, update_access};
    use serde_json::json;
    state
        .mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json) VALUES
        (4510,7,'Team','Group reviewer','qa-group',TRUE,JSON_OBJECT()),
        (4511,8,'Device','Group laptop','qa-group',TRUE,JSON_OBJECT()),
        (4512,8,'Model','Team model','qa-group',TRUE,JSON_OBJECT('metadata',JSON_OBJECT('displayName',NULL))),
        (4513,7,'Model','Other model','other-group',TRUE,JSON_OBJECT())",
            (),
        )
        .await?;
    let options = async |group: &str| {
        draft_options(
            &state.mysql,
            session(state, "qa-owner").await,
            Query(DraftScope {
                namespace: Some(group.into()),
            }),
        )
        .await
        .unwrap()
    };
    let own = options("qa-group").await;
    assert!(own.devices.iter().any(|d| d.id == "4501"));
    assert!(
        own.devices
            .iter()
            .any(|d| d.id == "4511" && d.namespace == "qa-group")
    );
    assert!(
        own.models
            .iter()
            .any(|m| m.id == "4512" && m.name == "Team model")
    );
    assert!(!own.models.iter().any(|m| m.id == "4513"));
    assert!(
        !options("other-group")
            .await
            .models
            .iter()
            .any(|m| m.id == "4513")
    );
    let give = async |team, model: &str| {
        let patch:AccessPatch=serde_json::from_value(json!({"changes":[
            {"entity_type":"user","entity_id":"8","role":"Developer","device_id":"4501","model_id":model}
        ]})).unwrap();
        update_access(&state.mysql, session(state, "qa-owner").await, team, patch).await
    };
    assert!(give(3001, "4512").await.is_err());
    assert!(give(4510, "4513").await.is_err());
    give(4510, "4512").await.unwrap();
    let read = async || super::tests::grants(state, "qa-owner", 4510).await.unwrap();
    assert_eq!(read().await["items"][0]["model_id"], "4512");
    state
        .mysql
        .execute("UPDATE namespace SET owner_user_id=8 WHERE id=2001", ())
        .await?;
    assert!(give(4510, "4512").await.is_err());
    let after = read().await;
    assert!(after["items"][0].get("model_id").is_none());
    assert_eq!(after["items"][0]["device_id"], "4501");
    state
        .mysql
        .execute("UPDATE namespace SET owner_user_id=7 WHERE id=2001", ())
        .await?;
    super::tests::patch(state, "qa-owner", 4510, "user", "8", None).await;
    Ok(())
}
