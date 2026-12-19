// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resource offers are children of one collaboration grant. They never create
//! generic Device or Model memberships for its recipient.
use super::*;

use crate::loop_item_executions::agent_offer::PROJECT_SCOPE;
use crate::loop_item_executions::agent_offer::resource_scope_sql;

pub(super) const CHILDREN: &str = "r.entity_type='agent_grant'
    AND r.entity_id=CONCAT(g.id)
    AND CAST(r.entity_type AS BINARY)='agent_grant'
    AND CAST(r.entity_id AS BINARY)=CAST(g.id AS BINARY)
    AND r.resource_type IN ('CollaborationAgentDevice','CollaborationAgentModel')";

// JSON_UNQUOTE yields coercible strings, so the indexed membership columns
// determine the comparison collation. Keep the byte checks for exact identity.
pub(super) const SUBJECT_GRANT: &str = "g.resource_type='CollaborationAgent' AND g.resource_id=?
    AND g.entity_type=JSON_UNQUOTE(c.entity_type) AND g.entity_id=JSON_UNQUOTE(c.entity_id)
    AND CAST(g.resource_type AS BINARY)='CollaborationAgent'
    AND CAST(g.entity_type AS BINARY)=CAST(c.entity_type AS BINARY)
    AND CAST(g.entity_id AS BINARY)=CAST(c.entity_id AS BINARY)";

#[derive(Serialize)]
pub(super) struct Offer<'a> {
    entity_type: &'a str,
    entity_id: &'a str,
    kind: &'static str,
    id: Option<i64>,
}

pub(super) fn offers<'a>(changes: &[&'a Change]) -> Result<Vec<Offer<'a>>, FastApiError> {
    let mut offers = vec![];
    for change in changes {
        for (kind, value) in [("Device", &change.device_id), ("Model", &change.model_id)] {
            let Some(value) = value else { continue };
            let id = value
                .as_ref()
                .map(|raw| {
                    raw.parse::<i64>()
                        .ok()
                        .filter(|id| *id > 0 && id.to_string() == *raw)
                        .ok_or_else(|| {
                            FastApiError::detail(
                                StatusCode::UNPROCESSABLE_ENTITY,
                                "Invalid resource ID",
                            )
                        })
                })
                .transpose()?;
            offers.push(Offer {
                entity_type: &change.entity_type,
                entity_id: &change.entity_id,
                kind,
                id,
            });
        }
    }
    Ok(offers)
}

const OFFERS: &str = "JSON_TABLE(?, '$[*]' COLUMNS(
    entity_type VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$.entity_type',
    entity_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci PATH '$.entity_id',
    kind VARCHAR(10) PATH '$.kind', id BIGINT PATH '$.id'
)) c";

pub(super) async fn available(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    requested: &[Offer<'_>],
) -> MysqlResult<bool> {
    let scope = resource_scope_sql("t", "k");
    let expected = requested.iter().filter(|o| o.id.is_some()).count();
    if expected == 0 {
        return Ok(true);
    }
    let rows: Vec<(i64,)> = tx
        .fetch_all(
            format!(
                "SELECT k.id FROM {OFFERS} STRAIGHT_JOIN kinds k ON k.id=c.id
         AND CAST(k.kind AS BINARY)=CAST(c.kind AS BINARY)
         JOIN kinds t ON t.id=? AND t.user_id=? WHERE {scope} FOR SHARE OF k"
            ),
            (Json(requested), team_id, owner),
        )
        .await?;
    Ok(rows.len() == expected)
}

// Remove stale offers before re-approving a rejected or transferred grant.
// Omission preserves existing offers only on a currently valid parent.
pub(super) async fn clear_stale(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    grants: &[&Change],
) -> MysqlResult<()> {
    tx.execute(
        format!(
            "DELETE r FROM {SUBJECTS} STRAIGHT_JOIN resource_members g ON {SUBJECT_GRANT}
        STRAIGHT_JOIN resource_members r ON {CHILDREN}
        WHERE g.invited_by_user_id<>? OR CAST(g.status AS BINARY)<>'approved'
           OR CAST(g.`role` AS BINARY) NOT IN ('Developer','Maintainer')
           OR (g.entity_type IN ('project','everyone') AND CAST(g.`role` AS BINARY)<>'Developer')
           OR r.invited_by_user_id<>?"
        ),
        (Json(grants), team_id, owner, owner),
    )
    .await?;
    Ok(())
}

pub(super) async fn replace(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    requested: &[Offer<'_>],
) -> MysqlResult<()> {
    if requested.is_empty() {
        return Ok(());
    }
    tx.execute(
        format!(
            "DELETE r FROM {OFFERS} STRAIGHT_JOIN resource_members g ON {SUBJECT_GRANT}
        STRAIGHT_JOIN resource_members r ON {CHILDREN}
        WHERE CAST(r.resource_type AS BINARY)=CAST(CONCAT('CollaborationAgent',c.kind) AS BINARY)"
        ),
        (Json(requested), team_id),
    )
    .await?;
    if requested.iter().any(|o| o.id.is_some()) {
        tx.execute(
            format!(
                "INSERT INTO resource_members
            (resource_type,resource_id,entity_type,entity_id,entity_display_name,user_id,
             `role`,status,invited_by_user_id,requested_at,created_at,updated_at)
            SELECT CONCAT('CollaborationAgent',c.kind),c.id,'agent_grant',CAST(g.id AS CHAR),'',0,
                 'Developer','approved',?,NOW(),NOW(),NOW()
            FROM {OFFERS} STRAIGHT_JOIN resource_members g ON {SUBJECT_GRANT}
            WHERE c.id IS NOT NULL AND g.invited_by_user_id=?"
            ),
            (owner, Json(requested), team_id, owner),
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn attach(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    owner: i32,
    items: &mut [Grant],
) -> MysqlResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let scope = resource_scope_sql("t", "k");
    let rows:Vec<(String,String,String,i64)>=tx.fetch_all(format!(
        "SELECT g.entity_type,g.entity_id,k.kind,k.id FROM {SUBJECTS}
         STRAIGHT_JOIN resource_members g ON {SUBJECT_GRANT}
         STRAIGHT_JOIN resource_members r ON {CHILDREN}
         STRAIGHT_JOIN kinds k ON k.id=r.resource_id
         JOIN kinds t ON t.id=g.resource_id AND t.user_id=?
         WHERE {scope} AND r.invited_by_user_id=t.user_id AND g.invited_by_user_id=t.user_id
         AND CAST(r.resource_type AS BINARY)=CAST(CONCAT('CollaborationAgent',k.kind) AS BINARY)
         AND r.status='approved' AND CAST(r.status AS BINARY)='approved' AND CAST(r.`role` AS BINARY)='Developer'"
    ),(Json(&*items),team_id,owner)).await?;
    let mut index = items
        .iter_mut()
        .map(|item| (item.cursor(), item))
        .collect::<BTreeMap<_, _>>();
    for (kind, id, resource, value) in rows {
        if let Some(item) = index.get_mut(&format!("{kind}:{id}")) {
            if resource == "Device" {
                item.device_id = Some(value.to_string())
            } else {
                item.model_id = Some(value.to_string())
            }
        }
    }
    Ok(())
}

pub(super) const BINDING: &str = "a.resource_type='chat_agent'
        AND a.status='active' AND (a.deleted_at IS NULL OR a.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.visibility')),'public') <> 'private'
        AND JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.wegent_team_id'))=?";

pub(super) async fn projects(
    tx: &mut impl MysqlTransaction,
    owner: i32,
    team: i64,
    grants: &[&Change],
) -> MysqlResult<Vec<Grant>> {
    let ids = grants
        .iter()
        .filter(|c| c.entity_type == "project")
        .filter_map(|c| c.entity_id.parse::<i64>().ok())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let access =
        crate::cloud_projects::collaboration_access::access_sql_for_project_ids(owner, &ids);
    tx.fetch_all(format!("SELECT 'project' AS entity_type,p.loop_items_id AS entity_id,
        LEFT(COALESCE(p.loop_items_name,p.loop_items_id),100) AS display_name,'Developer' AS `role`, NULL AS device_id,NULL AS model_id
        FROM ({access}) p WHERE p.anon_1_priority <= 2 AND EXISTS (SELECT 1 FROM loop_items a WHERE a.cloud_project_id=p.loop_items_id AND {BINDING} AND {PROJECT_SCOPE} FOR SHARE)"),(team.to_string(),)).await
}

/// JSON_VALUE maps a missing or JSON-null display name to SQL NULL.
pub(super) fn label_sql(alias: &str) -> String {
    format!(
        "COALESCE(NULLIF(JSON_VALUE({alias}.json,'$.spec.displayName'),''),
                      NULLIF(JSON_VALUE({alias}.json,'$.metadata.displayName'),''), {alias}.name)"
    )
}
