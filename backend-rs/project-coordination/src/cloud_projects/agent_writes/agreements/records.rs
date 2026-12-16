// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! One invitation relationship per Team/project. Each proposal gets a new Kind
//! id so an old decision can never accept revised terms. The Team lock covers both.
use super::*;

pub(super) const TERMS: &str = "c.kind='AgentProjectTerms' AND c.is_active=1
 AND c.namespace IN ('unread','read','closed')
 AND c.name=CAST(r.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci";
pub(super) const RELATION: &str =
    "r.resource_type='AgentProjectInvitation' AND r.entity_type='project'";

pub(crate) fn restricted() -> String {
    format!(
        "SELECT r.id FROM resource_members r JOIN kinds k ON k.id=r.resource_id
        JOIN kinds c ON {TERMS} AND c.user_id=k.user_id
        WHERE {RELATION} AND r.resource_id=? AND r.entity_id=? AND k.user_id<>?
        AND (r.status='pending' OR c.json->'$.review'=1) FOR SHARE"
    )
}

pub(super) async fn current(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
    owner: i32,
) -> Result<Option<(String, i32)>, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT r.status,CAST(c.json->>'$.review' AS SIGNED)
        FROM resource_members r JOIN kinds c ON {TERMS}
        WHERE {RELATION} AND r.resource_id=? AND r.entity_id=? AND c.user_id=? FOR SHARE"
        ),
        (team, project.to_string(), owner),
    )
    .await
    .map_err(internal_error)
}

pub(super) async fn start(
    tx: &mut MysqlTransactionService,
    team: i64,
    project: i64,
    owner: i32,
    actor: i32,
    terms: Value,
    left: bool,
) -> Result<i64, FastApiError> {
    let status = if left { "left" } else { "pending" };
    let folder = if left { "closed" } else { "unread" };
    let result=tx.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,invited_by_user_id,status,requested_at,created_at,updated_at)
        VALUES ('AgentProjectInvitation',?,'project',?,?,?,NOW(),NOW(),NOW())
        ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id),status=VALUES(status),invited_by_user_id=VALUES(invited_by_user_id),
        reviewed_by_user_id=0,reviewed_at='1970-01-01 00:00:00',requested_at=NOW(),updated_at=NOW()",
        (team,project.to_string(),actor,status)).await.map_err(internal_error)?;
    let name = result.last_insert_id.to_string();
    tx.execute("UPDATE kinds SET is_active=0,name=CONCAT('archived-',id,'-',name),updated_at=NOW()
        WHERE name=? AND kind='AgentProjectTerms' AND namespace IN ('unread','read','closed') AND is_active=1",
        (name.as_str(),)).await.map_err(internal_error)?;
    let row = tx
        .execute(
            "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
        VALUES (?,'AgentProjectTerms',?,?,?,1,NOW(),NOW())",
            (owner, name, folder, terms.to_string()),
        )
        .await
        .map_err(internal_error)?;
    i64::try_from(row.last_insert_id).map_err(|_| stale())
}

pub(super) async fn pending(
    tx: &mut MysqlTransactionService,
    team: i64,
    owner: i32,
    id: i64,
) -> Result<Request, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT c.id,CAST(r.entity_id AS SIGNED) project_id,r.invited_by_user_id requester_id,
        CAST(NULLIF(c.json->>'$.device','null') AS SIGNED) device_id,
        CAST(NULLIF(c.json->>'$.model','null') AS SIGNED) model_id
        FROM kinds c JOIN resource_members r ON r.id=CAST(c.name AS SIGNED)
        WHERE {RELATION} AND {TERMS} AND r.resource_id=? AND c.id=? AND c.user_id=?
        AND r.status='pending' FOR UPDATE"
        ),
        (team, id, owner),
    )
    .await
    .map_err(internal_error)?
    .ok_or_else(stale)
}

pub(super) async fn decide(
    tx: &mut MysqlTransactionService,
    id: i64,
    status: &str,
    actor: i32,
    binding: Option<&str>,
) -> Result<(), FastApiError> {
    if status == "pending" {
        tx.execute("UPDATE kinds SET namespace='read',updated_at=NOW() WHERE id=? AND kind='AgentProjectTerms'",(id,)).await.map_err(internal_error)?;
    } else {
        tx.execute(format!("UPDATE kinds c JOIN resource_members r ON r.id=CAST(c.name AS SIGNED)
            SET r.status=?,r.reviewed_by_user_id=?,r.reviewed_at=NOW(),r.updated_at=NOW(),
            c.namespace='closed',c.updated_at=NOW(),
            c.json=JSON_SET(c.json,'$.decision',?,'$.binding',?,'$.review',IF(?='approved',0,CAST(c.json->>'$.review' AS SIGNED)))
            WHERE c.id=? AND {RELATION} AND {TERMS}"),(status,actor,status,binding,status,id)).await.map_err(internal_error)?;
    }
    Ok(())
}
