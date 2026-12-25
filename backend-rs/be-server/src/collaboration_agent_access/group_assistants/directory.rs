// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! A group owner's live directory. Addresses identify a membership and an
//! assistant incarnation. They never substitute for the authorization read.
use super::super::{
    PAGE_SIZE,
    authorization::{ACTIVE_GROUP, GROUP_MEMBER, GROUP_WRITER},
    internal_error,
};
use crate::{auth::RuntimeAccount, http_compat::FastApiError, state::AppState};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryQuery {
    group_id: Option<String>,
    after: Option<String>,
}

pub(super) fn positive_id(value: &str) -> Result<i64, FastApiError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == value)
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid group directory ID",
            )
        })
}

#[brz_http_server::get("/api/v1/collaboration-agents/group-assistants", api_log = false)]
async fn directory(
    #[inject(state)] state: &AppState,
    #[auth] user: RuntimeAccount,
    query: Query<DirectoryQuery>,
) -> Result<Value, FastApiError> {
    let group = query.0.group_id.as_deref().map(positive_id).transpose()?;
    let after = query
        .0
        .after
        .as_deref()
        .map(positive_id)
        .transpose()?
        .unwrap_or(0);
    page(state, user.id, group, after).await
}

#[derive(FromMysqlRow)]
struct Candidate {
    position_id: i64,
    user_id: Option<i32>,
    name: Option<String>,
    address: Option<String>,
}

fn unavailable() -> FastApiError {
    FastApiError::not_found("Group assistant unavailable")
}

// Only the account's exact primary reference can resolve a Team. Keep the
// lookup on the member's personal namespace, where roles are capped at 101.
// Only the address leaves MySQL, even for an account with many definitions.
// As on the device, a portable settings object requires explicit enablement.
const ADDRESS: &str = "(
    SELECT /*+ INDEX(a ix_kinds_user_kind_ns_active) INDEX(t ix_kinds_user_kind_ns_active) */
        IF(COUNT(*)=1, MIN(SHA2(CONCAT_WS(':','group-assistant',n.owner_user_id,n.id,
            c.id,u.id,a.id,t.id),256)), NULL)
    FROM kinds a
    JOIN JSON_TABLE(a.json, '$.spec.identities[*]' COLUMNS(
        role_id JSON PATH '$.roleId',
        team_name JSON PATH '$.teamRef.name',
        team_namespace JSON PATH '$.teamRef.namespace',
        has_settings INT EXISTS PATH '$.settings',
        enabled JSON PATH '$.settings.enabled',
        stopped JSON PATH '$.stopped' DEFAULT 'false' ON EMPTY,
        stop_pending JSON PATH '$.stopPending' DEFAULT 'false' ON EMPTY,
        start_pending JSON PATH '$.startPending' DEFAULT 'false' ON EMPTY
    )) i ON CAST(JSON_UNQUOTE(i.role_id) AS BINARY)='@primary'
    JOIN kinds t ON t.user_id=a.user_id AND t.is_active=TRUE AND t.kind='Team'
        AND t.namespace=a.namespace AND t.name=JSON_UNQUOTE(i.team_name)
        AND CAST(t.kind AS BINARY)='Team' AND CAST(t.namespace AS BINARY)='personal-assistant'
        AND CAST(t.name AS BINARY)=CAST(JSON_UNQUOTE(i.team_name) AS BINARY)
    WHERE a.user_id=u.id AND a.is_active=TRUE AND a.kind='PersonalAssistantSettings'
        AND a.namespace='personal-assistant' AND a.name='primary'
        AND CAST(a.kind AS BINARY)='PersonalAssistantSettings'
        AND CAST(a.namespace AS BINARY)='personal-assistant' AND CAST(a.name AS BINARY)='primary'
        AND CAST(JSON_UNQUOTE(i.team_namespace) AS BINARY)='personal-assistant'
        AND JSON_TYPE(i.team_name)='STRING'
        AND (a.json->'$.spec.groupVisibility' IS NULL OR CAST(a.json->>'$.spec.groupVisibility' AS BINARY)='owners')
        AND (i.has_settings=0 OR i.enabled=CAST('true' AS JSON))
        AND i.stopped=CAST('false' AS JSON)
        AND i.stop_pending=CAST('false' AS JSON) AND i.start_pending=CAST('false' AS JSON)
)";

enum Lookup<'a> {
    Page(i64),
    Targets(&'a super::Targets<'a>),
}

async fn members(
    state: &AppState,
    actor: i32,
    group: i64,
    lookup: Lookup<'_>,
) -> Result<Vec<Candidate>, FastApiError> {
    // Seek by the membership index's implicit id suffix, or the unique
    // resource/entity key for delivery. Bound the window before filtering
    // ineligible entries, including deleted users and malformed entity IDs.
    use crate::sql_support::{
        StatementArg::{Int, Str},
        placeholders,
    };
    let mut args = vec![Int(group)];
    let (index, seek) = match lookup {
        Lookup::Page(after) => {
            args.push(Int(after));
            ("idx_resource_members_resource_status", "m.id>?".to_owned())
        }
        Lookup::Targets(targets) => {
            args.extend(targets.keys().map(|id| Str(id.to_string())));
            (
                "uniq_resource_members_entity",
                format!(
                    "m.entity_type='user' AND m.entity_id IN ({})",
                    placeholders(targets.len())
                ),
            )
        }
    };
    args.extend([Int(group), Int(i64::from(actor))]);
    let limit = PAGE_SIZE + 1;
    let sql = format!(
        "SELECT COALESCE(c.id,0) AS position_id,u.id AS user_id,u.user_name AS name,
                {ADDRESS} AS address
         FROM namespace n
         LEFT JOIN (
            SELECT /*+ INDEX(m {index}) */ m.id,m.entity_id,({GROUP_MEMBER} AND ({GROUP_WRITER}
                OR CAST(m.`role` AS BINARY) IN ('Reporter','Viewer','RestrictedAnalyst'))) AS eligible
            FROM resource_members m WHERE m.resource_type='Namespace' AND m.resource_id=?
                AND m.status='approved' AND {seek} ORDER BY m.id LIMIT {limit}
         ) c ON TRUE
         LEFT JOIN users u ON c.eligible AND u.id=CAST(c.entity_id AS SIGNED)
            AND CAST(u.id AS BINARY)=CAST(c.entity_id AS BINARY)
            AND u.id>0 AND u.id<>n.owner_user_id AND u.is_active=TRUE
         WHERE n.id=? AND n.owner_user_id=? AND {ACTIVE_GROUP}
         ORDER BY c.id"
    );
    // Read the writer so revocation and opt-out take effect immediately.
    let rows: Vec<Candidate> = state
        .mysql
        .with_transaction(async |tx| tx.fetch_all(sql, args).await)
        .await
        .map_err(internal_error)?;
    // An owned group always contributes a row, even when the window is empty.
    if rows.is_empty() {
        return Err(unavailable());
    }
    Ok(rows)
}

pub(super) async fn require_targets(
    state: &AppState,
    actor: i32,
    group: i64,
    targets: &super::Targets<'_>,
) -> Result<(), FastApiError> {
    let rows = members(state, actor, group, Lookup::Targets(targets)).await?;
    if rows.len() != targets.len()
        || rows.iter().any(|row| {
            row.user_id
                .and_then(|id| targets.get(&id))
                .is_none_or(|address| row.address.as_deref() != Some(*address))
        })
    {
        return Err(unavailable());
    }
    Ok(())
}

pub(super) async fn page(
    state: &AppState,
    actor: i32,
    group: Option<i64>,
    after: i64,
) -> Result<Value, FastApiError> {
    let rows = match group {
        Some(id) => members(state, actor, id, Lookup::Page(after)).await?,
        None => state.mysql.with_transaction(async |tx| {
            tx.fetch_all(
                format!(
                    "SELECT /*+ INDEX(n ix_namespace_owner_user_id) */ n.id AS position_id,NULL AS user_id,NULL AS address,
                        IF({ACTIVE_GROUP},COALESCE(NULLIF(TRIM(n.display_name),''),n.name),NULL) AS name
                     FROM namespace n WHERE n.owner_user_id=? AND n.id>?
                     ORDER BY n.id LIMIT {}", PAGE_SIZE + 1
                ),
                (actor, after),
            ).await
        }).await.map_err(internal_error)?,
    };
    let next = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].position_id.to_string());
    let items: Vec<_> = rows
        .into_iter()
        .take(PAGE_SIZE)
        .filter_map(|row| {
            let name = row.name?;
            Some(match row.user_id {
                Some(user) => json!({"userId":user.to_string(),"name":name,"address":row.address}),
                None => json!({"groupId":row.position_id.to_string(),"name":name}),
            })
        })
        .collect();
    Ok(json!({"items":items,"nextCursor":next}))
}
