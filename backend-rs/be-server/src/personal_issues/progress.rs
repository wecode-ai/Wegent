// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read one bounded set of original assignments. A later sibling, revision
//! or nested delegation must never change the set being checked.
use super::*;
use brz_mysql::MysqlService;
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    pub(super) issue_ids: Vec<String>,
}

#[brz_http_server::post("/api/v1/personal-issues/:issue_id/progress", api_log = false)]
pub(super) async fn progress(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    issue_id: &str,
    body: Batch,
) -> Result<Value, FastApiError> {
    if !(1..=50).contains(&body.issue_ids.len())
        || body
            .issue_ids
            .iter()
            .any(|id| id.trim().is_empty() || id.len() > 64)
    {
        return Err(invalid("Provide 1 to 50 child Issue IDs"));
    }
    let mut seen = HashSet::new();
    let ids: Vec<_> = body
        .issue_ids
        .iter()
        .map(String::as_str)
        .filter(|id| seen.insert(*id))
        .collect();
    let rows = read_progress(mysql, user.id, issue_id, &ids).await?;
    // With a visible parent the left join produces one row per requested ID,
    // even when none of those children are currently readable.
    if rows.is_empty() {
        return Err(missing());
    }
    let mut items = Vec::with_capacity(ids.len());
    let mut completed = 0;
    for (Json(row),) in rows {
        if row["issue_id"].is_string() {
            completed += usize::from(row["status"] == "completed");
            items.push(row);
        }
    }
    Ok(
        json!({"parent_id":issue_id,"requested":ids.len(),"completed":completed,
        "unavailable":ids.len()-items.len(),"items":items}),
    )
}

// Check the parent and each child independently in the same statement.
// Missing, unrelated and revoked references produce the same empty result.
async fn read_progress(
    mysql: &MysqlService,
    actor: i32,
    parent: &str,
    ids: &[&str],
) -> Result<Vec<(Json<Value>,)>, FastApiError> {
    let invited = collaborator_exists("loop_items.id", "?");
    let visible = format!("{LIVE} AND (created_by_user_id=? OR {invited})");
    let due_at = effective_due_at();
    mysql.fetch_all(
        format!("SELECT JSON_OBJECT('issue_id',id,'assignee_id',NULLIF(assignee_user_id,0),
            'status',status,'version',version,'due_at',{due_at},
            'archived',COALESCE(JSON_EXTRACT(metadata,'$.archived'),CAST('false' AS JSON)))
         FROM JSON_TABLE(?, '$[*]' COLUMNS(ord FOR ORDINALITY, child_id VARCHAR(64) PATH '$')) requested
         LEFT JOIN loop_items ON id=JSON_UNQUOTE(requested.child_id)
            AND CAST(id AS BINARY)=CAST(requested.child_id AS BINARY)
            AND CAST(parent_id AS BINARY)=CAST(? AS BINARY) AND {visible}
         WHERE EXISTS (SELECT 1 FROM loop_items WHERE id=? AND CAST(id AS BINARY)=CAST(? AS BINARY)
            AND {visible})
         ORDER BY requested.ord"),
        (Json(ids),parent,actor,actor,parent,parent,actor,actor),
    ).await.map_err(internal)
}

#[test]
fn reads_progress_by_post_only() {
    let methods =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == "/api/v1/personal-issues/:issue_id/progress")
            .fold(0, |methods, route| methods | route.methods);
    assert_eq!(methods, 1 << 5);
}
