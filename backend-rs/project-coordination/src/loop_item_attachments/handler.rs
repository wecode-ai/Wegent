// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/loop-items/{item_id}/attachments` — list task attachments.
//!
//! Mirrors `app.api.endpoints.deliveries.list_loop_item_attachments`:
//! `loop_item_attachment_provider_router.list(db, item_id, current_user.id)`
//! serialized as `LoopItemAttachmentResponse` rows.
use super::content::Reader;
use crate::ProjectState;
use crate::board_snapshot::repository::BoardSnapshotRepository;
use crate::loop_tasks::http_error::HttpError;
use crate::loop_tasks::loop_repository::{LoopItemRepository, has_permission};

use super::external;
use super::repository::{AttachmentTaskRow, get_task_item, list_attachments};
use super::response::AttachmentResponse;

/// GET /api/v1/loop-items/{item_id}/attachments: the loop-items free
/// function, injecting the process-lifetime application state.
#[brz_http_server::get("/api/v1/loop-items/:item_id/attachments", group = project_coordination)]
async fn list_loop_item_attachments(
    #[inject(state)] state: &ProjectState,
    item_id: &str,
    #[auth] reader: Reader,
    #[inject(mysql)] mysql: brz_mysql::RequestMysql<'_>,
) -> Result<Vec<AttachmentResponse>, HttpError> {
    let current_user = &reader.user;
    let repository = LoopItemRepository::new(&mysql);

    // `loop_item_attachment_provider_router.list`:
    // `external_loop_item_provider.is_external_item(db, item_id)`.
    let external_project = repository
        .find_external_project(item_id)
        .await
        .map_err(HttpError::internal)?;
    if external_project.is_some() {
        // The access check reads ORM entities (the grant provenance rows and
        // the caller's role), so replay must see their full projections.
        return external::list_external_attachments(state, item_id, current_user).await;
    }

    // `loop_item_service.list_attachments`: `self.get` (the task row plus the
    // view gate) then the attachment rows.
    let item = get_task_item(&mysql, item_id)
        .await
        .map_err(HttpError::internal)?
        .ok_or_else(HttpError::todo_not_found)?;
    authorize_read(&mysql, &item, &reader).await?;
    let rows = list_attachments(&mysql, item_id)
        .await
        .map_err(HttpError::internal)?;
    Ok(rows.iter().map(AttachmentResponse::from_row).collect())
}

/// `LoopItemService._require_item_access` (view path):
/// `require_cloud_project_role(db, item.cloud_project_id, user_id, Viewer)`
/// then `_item_permissions` -> `can_view_item`.
///
/// `can_view_item` passes maintainers unconditionally; every other resolved
/// role passes when the item's effective security is `open`, or when the
/// caller is related to the item.
pub async fn require_item_view_access(
    mysql: &impl brz_mysql::Mysql,
    item: &AttachmentTaskRow,
    user_id: i32,
) -> Result<(), HttpError> {
    item_role(mysql, item, user_id).await.map(|_| ())
}

pub(super) async fn item_role(
    mysql: &impl brz_mysql::Mysql,
    item: &AttachmentTaskRow,
    user_id: i32,
) -> Result<String, HttpError> {
    Ok(visible_project(mysql, item, user_id)
        .await?
        .map(|a| a.role)
        .unwrap_or_else(|| "Developer".into()))
}

/// An invitation permits item access but does not confer a project role.
pub async fn visible_project(
    mysql: &impl brz_mysql::Mysql,
    item: &AttachmentTaskRow,
    user_id: i32,
) -> Result<Option<crate::board_snapshot::repository::ProjectAccess>, HttpError> {
    let project_number: i64 = item
        .project()
        .ok_or_else(HttpError::todo_not_found)?
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let repository = BoardSnapshotRepository::new(mysql);
    let access = repository
        .require_cloud_project_role(project_number, user_id)
        .await
        .map_err(HttpError::internal)?;
    let Some(access) = access else {
        if crate::loop_tasks::issue_invitation::permits_read(mysql, &item.id, user_id)
            .await
            .map_err(HttpError::internal)?
        {
            return Ok(None);
        }
        return Err(HttpError::cloud_project_not_found());
    };
    // The role query already loads the project entity in the same session.
    let role = access.role.as_str();

    // `require_cloud_project_role(..., BaseRole.Viewer)`: a caller below
    // `Viewer` (RestrictedAnalyst) is `403 "Insufficient permission"`.
    if !has_permission(role, "Viewer") {
        return Err(HttpError::insufficient_permission());
    }

    if has_permission(role, "Maintainer") {
        return Ok(Some(access));
    }

    // `item_security(item, project)`: the item's explicit level when it is a
    // known value, otherwise the project default (`default_issue_security`).
    let default_security = access.project.default_issue_security();
    let security = match item.security_level() {
        Some(level) if level == "open" || level == "related" => level,
        _ => default_security,
    };
    if security == "open" {
        return Ok(Some(access));
    }
    if LoopItemRepository::new(mysql)
        .is_related_item(&item.id, user_id)
        .await
        .map_err(HttpError::internal)?
    {
        return Ok(Some(access));
    }
    Err(HttpError::todo_not_found())
}

pub(super) async fn authorize_read(
    mysql: &impl brz_mysql::Mysql,
    item: &AttachmentTaskRow,
    reader: &Reader,
) -> Result<(), HttpError> {
    if item.project().is_none() {
        return authorize_personal(mysql, item, reader.user.id, reader.session).await;
    }
    require_item_view_access(mysql, item, reader.user.id).await
}

// Recheck the active, still-unlinked issue under the row lock. The personal
// path requires a matching browser session even for the creator.
pub(super) async fn authorize_personal(
    mysql: &impl brz_mysql::Mysql,
    item: &AttachmentTaskRow,
    user: i32,
    session: bool,
) -> Result<(), HttpError> {
    if !session {
        return Err(HttpError::todo_not_found());
    }
    let row:Option<brz_mysql::MysqlRow>=mysql.fetch_optional(
       "SELECT issue.id FROM loop_items issue WHERE issue.id = ? AND issue.resource_type = 'task' \
        AND (issue.cloud_project_id IS NULL OR issue.cloud_project_id = '') \
        AND (issue.deleted_at IS NULL OR issue.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) \
        AND (issue.created_by_user_id = ? OR EXISTS (SELECT 1 FROM loop_items participant \
        WHERE participant.resource_type = 'collaborator' AND participant.loop_item_id = issue.id \
        AND participant.user_id = ?)) LIMIT 1 FOR UPDATE", (item.id.as_str(), user,user)).await.map_err(HttpError::internal)?;
    row.map(|_| ()).ok_or_else(HttpError::todo_not_found)
}

#[tokio::test]
async fn personal_attachments_need_a_session_and_current_issue_participation() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    // The fixture receives prepared SQL, not interpolated parameter values.
    // Return an empty result for a non-participant and one row for a participant.
    let db =
        MysqlRows::start_results(|_| (vec![("id", Value::Text("issue".into()))], vec![])).await;
    let item = AttachmentTaskRow {
        id: "issue".into(),
        cloud_project_id: String::new(),
        metadata: None,
    };
    assert!(item.project().is_none());
    assert!(
        authorize_personal(&db.mysql, &item, 7, false)
            .await
            .is_err()
    );
    assert!(db.queries().is_empty());
    assert!(authorize_personal(&db.mysql, &item, 8, true).await.is_err());
    let allowed = MysqlRows::start_results(|_| {
        let row = vec![("id", Value::Text("issue".into()))];
        (row.clone(), vec![row])
    })
    .await;
    authorize_personal(&allowed.mysql, &item, 7, true)
        .await
        .unwrap();
    for fixture in [&db, &allowed] {
        let queries = fixture.queries();
        assert_eq!(queries.len(), 1);
        let query = &queries[0];
        assert!(query.contains("issue.cloud_project_id IS NULL"));
        assert!(query.contains("issue.created_by_user_id = ? OR EXISTS"));
        assert!(query.contains("participant.resource_type = 'collaborator'"));
        assert!(query.contains("participant.loop_item_id = issue.id"));
        assert!(query.contains("participant.user_id = ?"));
        assert!(query.contains("FOR UPDATE"));
        assert!(
            fixture
                .requests()
                .iter()
                .any(|request| request.sql == *query && request.args == 3)
        );
    }
}
