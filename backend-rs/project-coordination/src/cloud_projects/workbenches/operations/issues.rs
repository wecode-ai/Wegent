// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Keyset paging over a bounded window of native Issue candidates.

use super::super::{Member, db};
use super::cursor::{self, open, seal};
use super::{
    FastApiError, Gateway, ProjectState, ResultValue, SessionUser, StatusCode, Value, field, json,
    page_query, unavailable,
};
use crate::board_snapshot::repository::has_permission;
use crate::cloud_projects::LOOP_ITEMS_COLUMNS;
use crate::loop_tasks::http_error::HttpError;
use crate::loop_tasks::item_response::{ProjectFacts, response_values_many_with_role};
use crate::loop_tasks::loop_repository::{TaskItemFullRow, visible_item_filter_sql};
use brz_mysql::FromMysqlRow;
use wegent_backend_persistence::sql_support::quote_sql_literal;

const WINDOW: usize = 100;

#[derive(FromMysqlRow)]
struct Candidate {
    id: String,
}

pub(super) async fn list(
    state: &ProjectState,
    user: &SessionUser,
    member: &Member,
    authorization: Option<&str>,
    params: &Value,
) -> ResultValue {
    // This snapshot was resolved from live direct/inherited grants for this request.
    if member.user != user.0.id || !has_permission(member.role, "Viewer") {
        return Err(unavailable());
    }
    let metadata = member
        .row
        .metadata
        .as_ref()
        .and_then(|m| m.0.value.as_ref());
    match metadata.and_then(|m| m.task_provider.as_deref()) {
        Some("github" | "gitlab") => {
            field(params, "status", 128)?;
            let path = format!(
                "/api/v1/cloud-projects/{}/loop-item-pages?{}",
                member.project,
                page_query(params)?
            );
            let mut page = Gateway::user(authorization)?.get(&path).await?;
            Ok(json!({"items":page["items"].take(),"nextCursor":page["next_cursor"].take()}))
        }
        Some("dingtalk_aitable") => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Unsupported Issue provider",
        )),
        _ => {
            let default = metadata.and_then(|m| m.default_issue_security.as_deref());
            let facts = ProjectFacts {
                number: member.project,
                visibility: metadata
                    .and_then(|m| m.visibility.as_deref())
                    .unwrap_or("private"),
                provider_is_local: true,
                created_by_user_id: member.row.created_by_user_id,
                default_issue_security: if default == Some("related") {
                    "related"
                } else {
                    "open"
                },
            };
            native_page(state, user, member, &facts, params).await
        }
    }
}

fn optional<'a>(p: &'a Value, key: &str, max: usize) -> Result<&'a str, FastApiError> {
    if p[key].is_null() {
        Ok("")
    } else {
        field(p, key, max)
    }
}

const ISSUE_PAGE: &[u8] = b"project-workbench-issue-page/";
async fn native_page(
    state: &ProjectState,
    user: &SessionUser,
    member: &Member,
    facts: &ProjectFacts<'_>,
    params: &Value,
) -> ResultValue {
    let limit = params["limit"].as_u64().unwrap_or(30).clamp(1, 100) as usize;
    let key = cursor::cipher(ISSUE_PAGE, &state.jwt_key, member.project, member.user)?;
    let cursor = open(&key, optional(params, "cursor", 512)?)?;
    // InnoDB appends the primary key to this secondary index. The window
    // deliberately includes archived and hidden IDs; no sparse predicates here.
    let candidates: Vec<Candidate> = state
        .mysql
        .fetch_all(
            "SELECT id FROM loop_items FORCE INDEX (idx_loop_items_project_type)
         WHERE cloud_project_id=? AND resource_type='task' AND id>?
         ORDER BY id LIMIT ?",
            (member.row.id.as_str(), cursor, (WINDOW + 1) as i64),
        )
        .await
        .map_err(db)?;
    if candidates.is_empty() {
        return Ok(json!({"items":[],"nextCursor":null}));
    }
    let mut rows = visible_page(state, member, facts, &candidates, params, limit).await?;
    let next = page_cursor(&mut rows, limit, |row| row.id.clone(), &candidates)
        .map(|id| seal(&key, &id))
        .transpose()?;
    let items = response_values_many_with_role(
        &state.loop_item_reads(),
        &rows,
        &user.0,
        facts,
        member.role,
    )
    .await
    .map_err(HttpError::into_fastapi)?;
    Ok(json!({"items":items,"nextCursor":next}))
}

async fn visible_page(
    state: &ProjectState,
    member: &Member,
    facts: &ProjectFacts<'_>,
    candidates: &[Candidate],
    params: &Value,
    limit: usize,
) -> Result<Vec<TaskItemFullRow>, FastApiError> {
    let parent = optional(params, "parentId", 64)?;
    let status = optional(params, "status", 128)?;
    let visibility = if member.manage() {
        String::new()
    } else {
        visible_item_filter_sql(member.user, facts.default_issue_security)
    };
    let ids = candidates
        .iter()
        .take(WINDOW)
        .map(|c| quote_sql_literal(&c.id))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items FORCE INDEX (PRIMARY)
         WHERE cloud_project_id=? AND resource_type='task' AND id IN ({ids})
         AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
         AND (?='' OR status=?) AND (?='' OR parent_id=?) {visibility}
         ORDER BY id LIMIT ?"
    );
    state
        .mysql
        .fetch_all(
            sql,
            (
                member.row.id.as_str(),
                status,
                status,
                parent,
                parent,
                (limit + 1) as i64,
            ),
        )
        .await
        .map_err(db)
}

fn page_cursor<T>(
    rows: &mut Vec<T>,
    limit: usize,
    id: impl FnOnce(&T) -> String,
    candidates: &[Candidate],
) -> Option<String> {
    if rows.len() > limit {
        rows.truncate(limit);
        return rows.last().map(id);
    }
    // No eligible row left in this window. Advance past it even for an empty page.
    (candidates.len() > WINDOW).then(|| candidates[WINDOW - 1].id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_windows_make_progress_without_skipping_eligible_items() {
        assert_eq!(optional(&json!({}), "status", 128).unwrap(), "");
        let candidates = (1..=WINDOW + 1)
            .map(|i| Candidate { id: i.to_string() })
            .collect::<Vec<_>>();
        let mut ids = vec!["1", "7", "99"];
        let next = |rows: &mut Vec<&str>, window: &[Candidate]| {
            page_cursor(rows, 2, |id| id.to_string(), window)
        };
        assert_eq!(next(&mut ids, &candidates).as_deref(), Some("7"));
        assert_eq!(ids, ["1", "7"]);
        assert_eq!(next(&mut ids, &candidates).as_deref(), Some("100"));
        assert_eq!(next(&mut vec![], &candidates).as_deref(), Some("100"));
        assert!(next(&mut ids, &candidates[..WINDOW]).is_none());
    }

    #[test]
    fn a_cursor_never_reveals_a_private_boundary_to_another_member() {
        let key = cursor::cipher(ISSUE_PAGE, "secret", 7, 12).unwrap();
        let token = seal(&key, "private-id").unwrap();
        assert_eq!(open(&key, &token).unwrap(), "private-id");
        assert!(
            open(
                &cursor::cipher(ISSUE_PAGE, "secret", 7, 13).unwrap(),
                &token
            )
            .is_err()
        );
        assert!(
            open(
                &cursor::cipher(ISSUE_PAGE, "secret", 8, 12).unwrap(),
                &token
            )
            .is_err()
        );
        assert!(open(&key, "short").is_err());
    }
}
