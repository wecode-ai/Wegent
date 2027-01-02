// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `LoopItemService._require_item_access`: the project-role and per-item
//! visibility and native Issue invitation guard shared by the loop-item reads.
//!
//! The guard resolves the caller's effective project role, re-reads the
//! project entity, and applies `can_view_item` (maintainers see every item;
//! everyone else needs an `open` item or a related-item relationship).
use crate::board_snapshot::repository::{BoardSnapshotRepository, ProjectAccess};
use crate::cloud_projects::cloud_project_not_found;
use crate::http_compat::FastApiError;
use brz_http_server::StatusCode;
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Mysql, MysqlRow, MysqlTransaction};
use std::collections::{BTreeMap, BTreeSet};

use super::http_error::HttpError;
use super::loop_repository::{TaskItemFullRow, has_permission, is_related_item_on};
use crate::cloud_projects::members;
use crate::cloud_projects::{
    AccessSession, CloudMetadataInput, project_access_details, project_access_point_statement,
    role_for_priority,
};

pub struct ItemReadAccess {
    pub project: members::ProjectEntityRow,
    /// The caller's effective project role, resolved by the access check. The
    /// detail projection reuses it instead of reading access a second time
    /// (`None` only when an Issue invitation granted the read).
    pub role: Option<String>,
    pub invited_only: bool,
    can_edit: bool,
}

/// Current role and security defaults for batch reads spanning native projects.
#[derive(FromMysqlRow)]
pub struct NativeIssueProject {
    id: String,
    pub(crate) name: Option<String>,
    priority: i64,
    default_security: Option<String>,
}

impl NativeIssueProject {
    pub(crate) fn can_edit(&self) -> bool {
        role_for_priority(self.priority).is_some_and(|role| has_permission(role, "Developer"))
    }

    pub fn can_read(&self, security_level: Option<&str>, related: bool) -> bool {
        let level = security_level
            .filter(|level| matches!(*level, "open" | "related"))
            .or(self.default_security.as_deref());
        self.priority <= 1 || level != Some("related") || related
    }
}

pub async fn native_issue_projects_on(
    tx: &mut impl MysqlExecutor,
    user: i32,
    ids: &BTreeSet<String>,
) -> brz_mysql::MysqlResult<BTreeMap<String, NativeIssueProject>> {
    use wegent_backend_persistence::sql_support::StatementArg;
    let numeric = ids
        .iter()
        .filter_map(|id| id.parse::<i64>().ok())
        .collect::<Vec<_>>();
    if numeric.is_empty() {
        return Ok(BTreeMap::new());
    }
    let visible =
        crate::cloud_projects::collaboration_access::access_sql_for_project_ids(user, &numeric);
    let rows: Vec<NativeIssueProject> = tx.fetch_all(
        format!("SELECT loop_items_id AS id, loop_items_name AS name, anon_1_priority AS priority,
            CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(loop_items_metadata,'$.default_issue_security')),'null')
                AS CHAR CHARACTER SET utf8mb4) AS default_security
            FROM ({visible}) AS visible WHERE loop_items_id IN ({})
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(loop_items_metadata,'$.task_provider')),'local') NOT IN ('github','gitlab','dingtalk_aitable')
            AND (loop_items_deleted_at IS NULL OR loop_items_deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
            vec!["?"; ids.len()].join(",")),
        ids.iter().cloned().map(StatementArg::Str).collect::<Vec<_>>(),
    ).await?;
    Ok(rows.into_iter().map(|row| (row.id.clone(), row)).collect())
}

#[derive(Debug, FromMysqlRow)]
pub struct IssueReadScope {
    pub project_id: Option<String>,
    creator_id: Option<i32>,
    invited_user_id: Option<i32>,
    security_level: Option<String>,
}

impl IssueReadScope {
    pub fn security_level(&self) -> Option<&str> {
        self.security_level.as_deref()
    }

    pub async fn load(
        mysql: &impl Mysql,
        issue_id: &str,
        user_id: i32,
    ) -> brz_mysql::MysqlResult<Option<Self>> {
        // Scope changes and invitation revocation take effect on the primary immediately.
        // Select only the caller’s invitation and retain its identity for require().
        mysql.with_transaction(async |tx| tx.fetch_optional(
            "SELECT NULLIF(cloud_project_id,'') AS project_id, created_by_user_id AS creator_id,
                    CASE WHEN cloud_project_id IS NULL OR cloud_project_id='' THEN
                      (SELECT invitation.user_id FROM loop_items invitation
                       WHERE invitation.resource_type='collaborator' AND invitation.loop_item_id=issue.id
                         AND invitation.user_id=? AND invitation.user_id>0 LIMIT 1)
                    END AS invited_user_id,
                    CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.security_level'))
                      AS CHAR CHARACTER SET utf8mb4) AS security_level
             FROM loop_items issue WHERE id=? AND resource_type='task'
               AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
            (user_id, issue_id),
        ).await).await
    }

    pub async fn require(
        &self,
        mysql: &brz_mysql::MysqlService,
        issue_id: &str,
        user_id: i32,
    ) -> Result<(), HttpError> {
        if let Some(project_id) = &self.project_id {
            require_project_item_access(
                mysql,
                issue_id,
                project_id,
                self.security_level(),
                user_id,
            )
            .await?;
        } else if !can_read_issue_without_project(
            self.creator_id,
            self.invited_user_id.as_slice(),
            user_id,
        ) {
            return Err(HttpError::new(StatusCode::NOT_FOUND, "Issue not found"));
        }
        Ok(())
    }
}

impl ItemReadAccess {
    /// The Source's Issue permission grants explicit invitees the same content
    /// and assignment permissions as Developers, without runner execution.
    pub fn can_assign(&self) -> bool {
        self.can_edit
    }

    pub fn can_comment(&self) -> bool {
        self.can_edit
    }

    pub fn can_execute(&self) -> bool {
        self.can_edit && !self.invited_only
    }

    pub fn project_facts<'a>(
        &'a self,
        number: i64,
        visibility: &'a str,
    ) -> super::item_response::ProjectFacts<'a> {
        super::item_response::ProjectFacts {
            number,
            visibility,
            provider_is_local: self.provider() == "local",
            default_issue_security: default_issue_security(&self.project),
        }
    }

    pub fn provider(&self) -> String {
        project_task_provider(&self.project)
    }
}

pub fn can_read_issue_without_project(
    creator: Option<i32>,
    participants: &[i32],
    user: i32,
) -> bool {
    creator == Some(user) || participants.contains(&user)
}

/// Resolve project access or a current invitation for this Issue.
pub async fn require_item_access(
    mysql: &brz_mysql::MysqlService,
    item: &TaskItemFullRow,
    user_id: i32,
) -> Result<ItemReadAccess, HttpError> {
    let level = item
        .metadata()
        .and_then(|metadata| metadata.security_level.as_ref())
        .and_then(serde_json::Value::as_str);
    require_project_item_access(mysql, &item.id, &item.cloud_project_id, level, user_id).await
}

async fn require_project_item_access(
    mysql: &brz_mysql::MysqlService,
    issue_id: &str,
    project_id: &str,
    security_level: Option<&str>,
    user_id: i32,
) -> Result<ItemReadAccess, HttpError> {
    // `collaboration_permission_service.check` rejects a non-decimal
    // `cloud_project_id` before any statement runs (404, not 422).
    let project_number: i64 = project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;

    // The access point statement plus the caller's permission-source reads.
    let access = project_access_details(mysql, project_number, user_id, AccessSession::Request)
        .await
        .map_err(HttpError::internal)?;
    let role = access
        .as_ref()
        .map(|access| role_for_priority(access.priority).ok_or_else(HttpError::internal_detail))
        .transpose()?;
    // With no project role, only a live local project can grant Issue access.
    // Reuse this project for the response if the invitation check succeeds.
    let project = match access {
        Some(access) => access.into_entity(),
        None => mysql
            .fetch_optional(
                super::issue_invitation::invitation_project_statement(project_id),
                (),
            )
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(HttpError::cloud_project_not_found)?,
    };
    require_project_item_access_on(
        &mut &*mysql,
        issue_id,
        project_number,
        security_level,
        user_id,
        role,
        Some(&project),
    )
    .await
}

pub async fn require_project_collaborator_edit(
    query: &mut impl MysqlExecutor,
    issue_id: &str,
    project_id: &str,
    security_level: Option<&str>,
    user_id: i32,
) -> Result<(), HttpError> {
    let project_number = project_id
        .parse()
        .map_err(|_| HttpError::cloud_project_not_found())?;
    let row: Option<MysqlRow> = query
        .fetch_optional(project_access_point_statement(user_id, project_number), ())
        .await
        .map_err(HttpError::internal)?;
    let role = row
        .map(|row| row.get_required("anon_3_priority"))
        .transpose()
        .map_err(HttpError::internal)?
        .map(|priority| role_for_priority(priority).ok_or_else(HttpError::internal_detail))
        .transpose()?;
    let access = require_project_item_access_on(
        query,
        issue_id,
        project_number,
        security_level,
        user_id,
        role,
        None,
    )
    .await?;
    if !access.can_edit {
        return Err(HttpError::insufficient_permission());
    }
    Ok(())
}

pub async fn require_project_item_access_on(
    query: &mut impl MysqlExecutor,
    issue_id: &str,
    project_number: i64,
    security_level: Option<&str>,
    user_id: i32,
    role: Option<&str>,
    project_snapshot: Option<&members::ProjectEntityRow>,
) -> Result<ItemReadAccess, HttpError> {
    if role.is_some_and(|role| !has_permission(role, "Viewer")) {
        return Err(HttpError::insufficient_permission());
    }

    let invited_only = !role.is_some_and(|role| has_permission(role, "Developer"))
        && super::issue_invitation::permits_read_on(query, issue_id, user_id)
            .await
            .map_err(HttpError::internal)?;
    if !invited_only && role.is_none() {
        return Err(HttpError::cloud_project_not_found());
    }

    // The project metadata feeds `item_security` and the response projection.
    let project = match project_snapshot {
        Some(project) => project.clone(),
        None => members::project_entity_on(query, project_number)
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(HttpError::internal_detail)?,
    };

    // `can_view_item`: Maintainer+ sees any item; everyone else needs an
    // invitation, an `open` item or a related-item relationship.
    if !invited_only
        && !role.is_some_and(|role| has_permission(role, "Maintainer"))
        && item_security(security_level, &project) != "open"
        && !is_related_item_on(query, issue_id, user_id)
            .await
            .map_err(HttpError::internal)?
    {
        return Err(HttpError::todo_not_found());
    }
    Ok(ItemReadAccess {
        project,
        role: role.map(str::to_owned),
        invited_only,
        can_edit: invited_only || role.is_some_and(|role| has_permission(role, "Developer")),
    })
}

/// `item_security(item, project)`: the item's stored `security_level` when it
/// is one of the known levels, otherwise the project's default.
pub fn item_security(level: Option<&str>, project: &members::ProjectEntityRow) -> &'static str {
    match level {
        Some("open") => "open",
        Some("related") => "related",
        _ if default_issue_security(project) == "related" => "related",
        _ => "open",
    }
}

/// `default_issue_security(project)`: `related` only when the project
/// metadata sets it, otherwise `open`.
pub(crate) fn default_issue_security(project: &members::ProjectEntityRow) -> &'static str {
    let value = project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata: &CloudMetadataInput| metadata.default_issue_security.as_deref());
    if value == Some("related") {
        "related"
    } else {
        "open"
    }
}

/// `project.visibility`: the metadata value, defaulting to `private`.
pub fn project_visibility(project: &members::ProjectEntityRow) -> String {
    project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata: &CloudMetadataInput| metadata.visibility.clone())
        .unwrap_or_else(|| "private".to_string())
}

/// `project.task_provider`: the metadata value when it is one of the known
/// providers, otherwise `local`.
pub(crate) fn project_task_provider(project: &members::ProjectEntityRow) -> String {
    const KNOWN: [&str; 4] = ["local", "github", "gitlab", "dingtalk_aitable"];
    project
        .metadata
        .as_ref()
        .and_then(|json| json.0.value.as_ref())
        .and_then(|metadata: &CloudMetadataInput| metadata.task_provider.as_deref())
        .filter(|provider| KNOWN.contains(provider))
        .unwrap_or("local")
        .to_string()
}

/// `require_cloud_project_role(db, project_id, user_id, Viewer)`.
pub async fn require_cloud_project_role(
    mysql: &brz_mysql::MysqlService,
    project_id: &str,
    user_id: i32,
) -> Result<ProjectAccess, FastApiError> {
    let number: i64 = project_id.parse().map_err(|_| cloud_project_not_found())?;
    BoardSnapshotRepository::new(mysql)
        .require_cloud_project_role(number, user_id)
        .await
        .map_err(assignment_error)?
        .ok_or_else(cloud_project_not_found)
}

/// `_item_number`: the numeric suffix of a `KEY-number` id.
pub fn item_number(item_id: &str) -> Option<i64> {
    let (_, number) = item_id.rsplit_once('-')?;
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    number.parse().ok()
}

pub fn todo_not_found() -> FastApiError {
    FastApiError::not_found("TODO not found")
}

pub fn assignment_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "loop-items assignments dependency failure");
    FastApiError::internal_server_error("Internal server error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};

    #[tokio::test]
    async fn absent_project_role_requires_live_native_project_before_invitation() {
        let server =
            MysqlRows::start_results(|_| (vec![("loop_items_id", Value::I64(0))], vec![])).await;
        let error = require_project_item_access(&server.mysql, "TEST-2", "17", None, 5)
            .await
            .err()
            .expect("an inactive project cannot grant Issue access")
            .into_fastapi();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.validation_detail(), r#""Cloud project not found""#);
        let statements = server.queries();
        assert_eq!(statements.len(), 2);
        assert!(
            statements[1].contains("resource_members.resource_id = CAST('17' AS SIGNED INTEGER)")
        );
        assert!(statements[1].contains("loop_items.id = '17' AND loop_items.status = 'active'"));
        assert!(
            statements[1]
                .contains("kinds.kind = 'CollaborationWorkspace' AND kinds.is_active IS true")
        );
        assert!(statements[1].contains("END, 'local') = 'local'"));
    }
}
