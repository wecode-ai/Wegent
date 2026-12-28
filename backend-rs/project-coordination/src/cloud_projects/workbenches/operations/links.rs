// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::{ACTIVE, Record, db, fresh_id, member, parse_project_id};
use super::{
    FastApiError, ProjectState, ResultValue, SessionUser, Value, field, invalid, issue_id, json,
    require_issue, unavailable,
};
use crate::cloud_projects::authorized_project;
use crate::loop_tasks::loop_repository::{has_permission, visible_item_filter_sql};
use brz_mysql::Json;
use sha2::{Digest, Sha256};

// The unique reverse key prevents duplicate associations. The path index
// pages one installation's links, the Issue FK pages all native references.
pub(super) const INSERT_LINK: &str = "INSERT INTO loop_items
    (id,resource_type,description,created_at,updated_at,parent_id,loop_item_id,metadata,path,storage_prefix)
    VALUES (?,'wb_link','',NOW(),NOW(),?,?,CAST(? AS JSON),CONCAT('wb:l:',parent_id,':',HEX(loop_item_id),':',id),?)";

fn reverse_prefix(installation: &str, kind: &str, id: &str) -> String {
    super::super::storage::prefix("ref", [installation, kind, id])
}

pub(super) fn link_key(installation: &str, issue: &str, kind: &str, id: &str) -> String {
    format!(
        "{}{:x}",
        reverse_prefix(installation, kind, id),
        Sha256::digest(issue)
    )
}

#[derive(serde::Deserialize)]
struct LinkQuery {
    cursor: Option<String>,
}

// Only expose a random reference and the installation label to native Issue UI.
// The target app must resolve the reference in its own authorized session.
#[brz_http_server::get("/api/v1/cloud-projects/:project_id/workbench-links/:issue_id", group = project_coordination)]
async fn workbench_links(
    #[inject(state)] state: &ProjectState,
    #[auth] user: SessionUser,
    project_id: &str,
    issue_id: &str,
    query: brz_http_server::Query<LinkQuery>,
) -> Result<Value, FastApiError> {
    let project = parse_project_id(project_id)?;
    member(state, project, user.0.id).await?;
    require_issue(state, &user, project, issue_id, false).await?;
    let cursor = query.cursor.as_deref().unwrap_or("");
    if !cursor.is_empty() && !valid_link(cursor) {
        return Err(invalid());
    }
    let rows:Vec<Record>=state.mysql.fetch_all(
        format!("SELECT JSON_OBJECT('cursor',l.id,'linkId',l.id,'installationId',i.id,'name',i.metadata->>'$.config.name') AS entry
        {ACTIVE}
        JOIN loop_items l FORCE INDEX(idx_loop_items_user_type_item) ON i.id=l.parent_id
        WHERE i.parent_id=CONCAT(?) AND l.user_id <=> DEFAULT(l.user_id)
        AND l.resource_type='wb_link' AND l.loop_item_id=? AND l.id>?
        AND JSON_CONTAINS(i.metadata->'$.config.approved',JSON_QUOTE('resources.link'))
        ORDER BY l.id LIMIT 21"),
        (project,issue_id,cursor)
    ).await.map_err(db)?;
    Ok(result_page(rows, 20))
}

fn valid_link(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(super) fn resource_ref(input: &Value) -> ResultValue {
    let mut out = json!({"id":field(input,"id",255)?,"type":field(input,"type",64)?});
    for k in ["version", "locator"] {
        if !input[k].is_null() {
            out[k] = json!(field(input, k, 1024)?);
        }
    }
    Ok(out)
}

pub(super) async fn dispatch(
    state: &ProjectState,
    user: &SessionUser,
    project: i64,
    installation: &str,
    method: &str,
    p: &Value,
) -> ResultValue {
    if method == "resources.listIssues" {
        let resource = resource_ref(p.get("resource").unwrap_or(p))?;
        return list_issues(state, user, project, installation, &resource, p).await;
    }
    let issue = issue_id(p)?;
    let canonical_id = require_issue(
        state,
        user,
        project,
        issue,
        method != "resources.listByIssue",
    )
    .await?;
    let issue = canonical_id.as_str();
    if method == "resources.listByIssue" {
        if let Some(link_id) = p.get("linkId") {
            let link = link_id
                .as_str()
                .filter(|s| valid_link(s))
                .ok_or_else(invalid)?;
            let rows: Vec<Record> = state
                .mysql
                .fetch_all(
                    "SELECT JSON_OBJECT('resource', metadata) AS entry FROM loop_items
                 WHERE resource_type='wb_link' AND id=? AND parent_id=? AND loop_item_id=?",
                    (link, installation, issue),
                )
                .await
                .map_err(db)?;
            return Ok(result_page(rows, 1));
        }
        let (cursor, limit) = page(p)?;
        let rows: Vec<Record> = state.mysql.fetch_all(
            "SELECT JSON_OBJECT('cursor',id,'resource',metadata) AS entry FROM loop_items FORCE INDEX(idx_loop_items_project_path)
             WHERE resource_type='wb_link' AND cloud_project_id <=> DEFAULT(cloud_project_id)
               AND path>CONCAT('wb:l:',?,':',HEX(?),':',?) AND path<CONCAT('wb:l:',?,':',HEX(?),':Z')
             ORDER BY path LIMIT ?",
            (installation,issue,cursor,installation,issue,limit+1)
        ).await.map_err(db)?;
        return Ok(result_page(rows, limit));
    }
    let resource = resource_ref(&p["resource"])?;
    let kind = field(&resource, "type", 64)?;
    let id = field(&resource, "id", 255)?;
    let key = link_key(installation, issue, kind, id);
    match method {
        "resources.link" => state.mysql.execute(
            format!("{INSERT_LINK} ON DUPLICATE KEY UPDATE metadata=VALUES(metadata),updated_at=NOW()"),
            (fresh_id(),installation,issue,resource.to_string(),key)
        ).await.map_err(db)?,
        "resources.unlink" => state.mysql.execute(
            "DELETE FROM loop_items WHERE resource_type='wb_link' AND storage_prefix=?",
            (key,)
        ).await.map_err(db)?,
        _=>return Err(invalid()),
    };
    Ok(json!({"issueId":issue,"resource":resource,"linked":method=="resources.link"}))
}

fn page(p: &Value) -> Result<(&str, i64), FastApiError> {
    let cursor = if p["cursor"].is_null() {
        ""
    } else {
        field(p, "cursor", 64)?
    };
    Ok((cursor, p["limit"].as_i64().unwrap_or(30).clamp(1, 100)))
}

fn result_page(rows: Vec<Record>, limit: i64) -> Value {
    let more = rows.len() > limit as usize;
    let mut cursor = Value::Null;
    let items: Vec<Value> = rows
        .into_iter()
        .take(limit as usize)
        .map(
            |Record {
                 entry: Json(mut row),
             }| {
                cursor = row
                    .as_object_mut()
                    .and_then(|obj| obj.remove("cursor"))
                    .unwrap_or_default();
                row
            },
        )
        .collect();
    json!({"items":items,"nextCursor":if more {cursor} else {Value::Null}})
}

async fn list_issues(
    state: &ProjectState,
    user: &SessionUser,
    project: i64,
    installation: &str,
    resource: &Value,
    p: &Value,
) -> ResultValue {
    let (cursor, limit) = page(p)?;
    let (row, role) = authorized_project(&state.mysql, project, user.0.id)
        .await
        .map_err(db)?
        .ok_or_else(unavailable)?;
    let default = row
        .metadata
        .as_ref()
        .and_then(|m| m.0.value.as_ref())
        .and_then(|m| m.default_issue_security.as_deref());
    let scope = if has_permission(role, "Maintainer") {
        String::new()
    } else {
        visible_item_filter_sql(
            user.0.id,
            if default == Some("related") {
                "related"
            } else {
                "open"
            },
        )
    };
    let prefix = reverse_prefix(
        installation,
        field(resource, "type", 64)?,
        field(resource, "id", 255)?,
    );
    let sql=format!("SELECT JSON_OBJECT('issueId',l.loop_item_id,'resource',l.metadata,'cursor',RIGHT(l.storage_prefix,64)) AS entry
        FROM loop_items l FORCE INDEX(storage_prefix) JOIN loop_items ON loop_items.id=l.loop_item_id AND loop_items.cloud_project_id=CONCAT(?)
        WHERE l.resource_type='wb_link' AND l.storage_prefix>CONCAT(?,?) AND l.storage_prefix<CONCAT(?,'Z')
        AND loop_items.resource_type='task' AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
        {scope} ORDER BY l.storage_prefix LIMIT ?");
    let rows = state
        .mysql
        .fetch_all(
            sql,
            (project, prefix.as_str(), cursor, prefix.as_str(), limit + 1),
        )
        .await
        .map_err(db)?;
    Ok(result_page(rows, limit))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_tokens_use_fixed_width_opaque_ids() {
        assert!(valid_link(&fresh_id()));
        assert!(!valid_link("ticket:123"));
        assert!(!valid_link(&"x".repeat(64)));
    }

    #[test]
    fn association_identity_belongs_to_session() {
        let input = json!({"id":"a","type":"sheet","version":"3","installationId":"elsewhere","projectId":17,"url":"https://external.invalid"});
        assert_eq!(
            resource_ref(&input).unwrap(),
            json!({"id":"a","type":"sheet","version":"3"})
        );
        assert!(resource_ref(&json!({"id":"a","type":"  "})).is_err());
    }
}
