// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared project roster under the collaboration permission contract.
//!
//! Roster discovery batches the parent, human grants and active users once.
//! The response preserves direct overrides, protected space administration,
//! restricted inheritance, permission provenance and participant-only emails.
//! Point authorization helpers below are retained for other API consumers.
use brz_json::JsonProjection;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde::Serialize;

use super::{AccessSession, CloudMetadataInput, WORKSPACE_ID_COLUMN};

/// The `resource_members` projection SQLAlchemy renders for the source
/// `db.query(ResourceMember)` lookups (`resource_members_<column>` labels).
pub const RESOURCE_MEMBER_COLUMNS: &str = "resource_members.id AS resource_members_id, \
     resource_members.resource_type AS resource_members_resource_type, \
     resource_members.resource_id AS resource_members_resource_id, \
     resource_members.entity_type AS resource_members_entity_type, \
     resource_members.entity_id AS resource_members_entity_id, \
     resource_members.entity_display_name AS resource_members_entity_display_name, \
     resource_members.user_id AS resource_members_user_id, \
     resource_members.`role` AS resource_members_role, \
     resource_members.status AS resource_members_status, \
     resource_members.invited_by_user_id AS resource_members_invited_by_user_id, \
     resource_members.share_link_id AS resource_members_share_link_id, \
     resource_members.reviewed_by_user_id AS resource_members_reviewed_by_user_id, \
     resource_members.reviewed_at AS resource_members_reviewed_at, \
     resource_members.copied_resource_id AS resource_members_copied_resource_id, \
     resource_members.requested_at AS resource_members_requested_at, \
     resource_members.created_at AS resource_members_created_at, \
     resource_members.updated_at AS resource_members_updated_at";

/// `VALID_CLOUD_PROJECT_MEMBER_ROLES` in source declaration order.
pub const MEMBER_ROLES: &str = "('Owner', 'Maintainer', 'Developer', 'Viewer', 'Reporter')";

/// `COLLABORATION_ROLE_ALIASES`: retained legacy grants resolve without
/// rewriting the shared database rows.
pub fn collaboration_role(role: &str) -> &str {
    match role {
        "Owner" => "Maintainer",
        "Reporter" => "Viewer",
        other => other,
    }
}

/// Base role hierarchy (`app.schemas.base_role`); lower is more privileged.
pub fn role_level(role: &str) -> i32 {
    match role {
        "Owner" => 0,
        "Maintainer" => 1,
        "Developer" => 2,
        "Reporter" => 3,
        "Viewer" => 4,
        "RestrictedAnalyst" => 5,
        _ => 999,
    }
}

/// `has_permission`.
pub fn has_permission(user_role: &str, required_role: &str) -> bool {
    role_level(user_role) <= role_level(required_role)
}

/// `db.get(Kind, workspace_id)`: `Session.get` renders the same labeled
/// `kinds_<column>` entity projection as `db.query(Kind)` (no `LIMIT`).
#[derive(Debug, FromMysqlRow)]
pub struct WorkspaceKindRow {
    #[mysql(rename = "kinds_id")]
    pub id: i64,
    #[mysql(rename = "kinds_user_id")]
    pub user_id: i32,
    #[mysql(rename = "kinds_kind")]
    pub kind: String,
    #[mysql(rename = "kinds_namespace")]
    pub namespace: String,
    #[mysql(rename = "kinds_is_active")]
    pub is_active: bool,
}

/// A sweep checks each execution in the same transaction as its project grant.
/// Other callers must resolve the parent at the point of use.
#[derive(Clone, Copy)]
pub(crate) enum WorkspaceRef {
    Lookup(Option<i64>),
    Joined {
        id: i64,
        owner: i32,
        valid_kind: bool,
    },
}

impl From<Option<i64>> for WorkspaceRef {
    fn from(id: Option<i64>) -> Self {
        Self::Lookup(id)
    }
}

impl WorkspaceRef {
    pub(crate) fn id(self) -> Option<i64> {
        match self {
            Self::Lookup(id) => id,
            Self::Joined { id, .. } => Some(id),
        }
    }

    pub(crate) async fn active(
        self,
        query: &mut impl brz_mysql::MysqlExecutor,
    ) -> MysqlResult<Option<(i64, i32)>> {
        match self {
            Self::Joined {
                id,
                owner,
                valid_kind,
            } => Ok(valid_kind.then_some((id, owner))),
            Self::Lookup(id) => Ok(workspace_kind_on(query, id)
                .await?
                .filter(|row| row.kind == "CollaborationWorkspace" && row.is_active)
                .map(|row| (row.id, row.user_id))),
        }
    }
}

pub(crate) const MEMBERSHIP_COLUMNS: &str = "resource_members.status AS resource_members_status, \
    resource_members.`role` AS resource_members_role";

/// One approved `resource_members` grant; only `role` feeds the source's
/// permission sources.
#[derive(Debug, FromMysqlRow)]
pub struct MembershipRow {
    #[mysql(rename = "resource_members_role")]
    pub role: String,
    #[mysql(rename = "resource_members_status")]
    pub status: String,
}

/// `db.get(Kind, workspace_id)` (`CloudProject.workspace_id`). The source
/// skips the lookup when the project has no unique parent workspace.
pub async fn workspace_kind<M: Mysql>(
    mut mysql: &M,
    workspace_id: Option<i64>,
) -> MysqlResult<Option<WorkspaceKindRow>> {
    workspace_kind_on(&mut mysql, workspace_id).await
}

pub async fn workspace_kind_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    workspace_id: Option<i64>,
) -> MysqlResult<Option<WorkspaceKindRow>> {
    let Some(workspace_id) = workspace_id else {
        return Ok(None);
    };
    let columns = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
         kinds.kind AS kinds_kind, kinds.namespace AS kinds_namespace, kinds.is_active AS kinds_is_active";
    let sql = format!("SELECT {columns} \nFROM kinds \nWHERE kinds.id = {workspace_id}");
    query.fetch_optional(sql, ()).await
}

/// `_membership(db, kind, resource_id, user_id)`: the approved grant with a
/// collaboration role; the source renders `LIMIT 1`.
pub async fn approved_membership<M: Mysql>(
    mysql: &M,
    resource_type: &str,
    resource_id: i64,
    user_id: i32,
) -> MysqlResult<Option<MembershipRow>> {
    approved_membership_on(&mut &*mysql, resource_type, resource_id, user_id).await
}

/// `_membership` on a caller-supplied query handle (the request transaction).
pub async fn approved_membership_on<Q>(
    query: &mut Q,
    resource_type: &str,
    resource_id: i64,
    user_id: i32,
) -> MysqlResult<Option<MembershipRow>>
where
    Q: brz_mysql::MysqlExecutor,
{
    let columns = MEMBERSHIP_COLUMNS;
    let sql = format!(
        "SELECT {columns} \n\
         FROM resource_members \n\
         WHERE resource_members.resource_type = '{resource_type}' AND resource_members.resource_id = {resource_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{user_id}' AND resource_members.status = 'approved' AND resource_members.`role` IN {MEMBER_ROLES} \n LIMIT 1"
    );
    query.fetch_optional(sql, ()).await
}

/// `db.get(CloudProject, str(project_id))` entity row (the labeled
/// `loop_items_<column>` projection plus the `workspace_id` column property
/// and the project metadata).
#[derive(Clone, Debug, FromMysqlRow)]
pub struct ProjectEntityRow {
    #[mysql(rename = "loop_items_id")]
    #[allow(dead_code, reason = "presence-only lookup")]
    pub id: String,
    #[mysql(rename = "loop_items_name")]
    pub name: Option<String>,
    #[mysql(rename = "anon_1")]
    pub workspace_id: Option<i64>,
    #[mysql(rename = "loop_items_metadata")]
    pub metadata: Option<Json<JsonProjection<CloudMetadataInput>>>,
}

/// `db.get(User, user_id)`'s activity outcome: `None` when the row is
/// missing, otherwise `users.is_active != 0`.
pub async fn user_entity_is_active<M: Mysql>(mysql: &M, user_id: i32) -> MysqlResult<Option<bool>> {
    let sql = {
        format!("SELECT users.is_active AS users_is_active FROM users WHERE users.id = {user_id}")
    };
    let row: Option<brz_mysql::MysqlRow> = mysql.fetch_optional(sql, ()).await?;
    row.map(|row| {
        row.get_required::<i8>("users_is_active")
            .map(|active| active != 0)
    })
    .transpose()
}

/// `db.get(CloudProject, str(project_id))` inside
/// `require_cloud_project_role`: the entity projection with the
/// `workspace_id` column property, one request-owned read per ORM session.
///
/// `db.get` loads through a `Session.query(CloudProject)` entity SELECT, which
/// SQLAlchemy renders with the labeled `loop_items.<column> AS
/// loop_items_<column>` projection (unlike `db.refresh`, which re-selects with
/// bare column names). The recorded statement is the labeled form.
pub async fn project_entity<M: Mysql>(
    mysql: &M,
    project_id: i64,
) -> MysqlResult<Option<ProjectEntityRow>> {
    project_entity_on(&mut &*mysql, project_id).await
}

pub async fn project_entity_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    project_id: i64,
) -> MysqlResult<Option<ProjectEntityRow>> {
    let columns = {
        "loop_items.id AS loop_items_id, loop_items.name AS loop_items_name, loop_items.metadata AS loop_items_metadata"
    };
    let sql = format!(
        "SELECT {WORKSPACE_ID_COLUMN}, {columns} \nFROM loop_items \n\
         WHERE loop_items.id = '{project_id}' \n\
         AND loop_items.resource_type IN ('project')"
    );
    query.fetch_optional(sql, ()).await
}

/// `collaboration_permission_service.check`'s `project_sources` reads. The
/// source computes provenance on every `require_cloud_project_role` call even
/// when the caller ignores it, so the parent workspace role and the approved
/// direct grant remain request-owned reads.
pub async fn record_project_sources<M: Mysql>(
    mysql: &M,
    project_id: i64,
    user_id: i32,
    workspace_id: Option<i64>,
    authenticated_user_id: i32,
    session: AccessSession,
) -> MysqlResult<()> {
    // `workspace_role` starts with `db.get(User, user_id)`. In the request's
    // own session the authenticated caller is already in the ORM identity
    // map, so the lookup emits no statement; a fresh reauthorization session
    // (the transcript path) does not hold it, so the labeled entity read is
    // issued. Every other subject always issues the read. A missing/inactive
    // subject skips the workspace branch entirely.
    let active = if user_id == authenticated_user_id && session == AccessSession::Request {
        true
    } else {
        user_entity_is_active(mysql, user_id)
            .await?
            .unwrap_or(false)
    };
    if active
        && let Some(workspace) = workspace_kind(mysql, workspace_id).await?
        && workspace.kind == "CollaborationWorkspace"
        && workspace.is_active
        && workspace.user_id != user_id
    {
        let _ = approved_membership(mysql, "Workspace", workspace.id, user_id).await?;
    }
    let _ = approved_membership(mysql, "CloudProject", project_id, user_id).await?;
    Ok(())
}

/// One `permission_sources` entry (`project_sources`).
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PermissionSource {
    Workspace { workspace_id: String, role: String },
    Direct { role: String },
}

/// `cloud_project_visibility.effective_project_role`: CP05 and CP08 preserve
/// space administration while permitting direct project promotion or demotion.
fn effective_project_role<'a>(
    direct_role: Option<&'a str>,
    inherited_role: Option<&'a str>,
) -> Option<&'a str> {
    if inherited_role == Some("Maintainer") {
        inherited_role
    } else {
        direct_role.or(inherited_role)
    }
}

/// One `CloudProjectMemberResponse` row.
#[derive(Debug, Serialize)]
pub struct MemberResponse {
    pub id: i32,
    pub user_id: i32,
    pub user_name: String,
    pub email: Option<String>,
    pub role: String,
    pub direct_role: Option<String>,
    pub inherited_role: Option<String>,
    pub permission_sources: Vec<PermissionSource>,
    pub inherited_from_workspace_id: Option<String>,
    pub can_be_assignee: bool,
    pub capability_description: String,
}

#[path = "members/roster.rs"]
mod roster;
pub use roster::{
    DispatchMember, active_project_participant_ids_on, dispatch_members_on, mention_members_on,
};
pub(crate) use roster::{active_participants_on, active_project_participant_ids};
pub use roster::{edit_member, invite_member};
pub use roster::{list_project_members, list_project_members_on};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_projects::AccessSession;
    use crate::sql_test_support::KindQueryCapture;

    /// Whitespace-insensitive SQL comparison: Replay matches the statement
    /// structure, not the source's line breaks.
    fn normalize(sql: &str) -> String {
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn collaboration_aliases_are_retained() {
        assert_eq!(collaboration_role("Owner"), "Maintainer");
        assert_eq!(collaboration_role("Reporter"), "Viewer");
        assert_eq!(collaboration_role("Developer"), "Developer");
        assert_eq!(
            collaboration_role("Viewer"),
            "Viewer",
            "unaliased roles pass through"
        );
    }

    #[test]
    fn role_hierarchy_allows_equal_and_higher() {
        assert!(has_permission("Owner", "Developer"));
        assert!(has_permission("Developer", "Developer"));
        assert!(!has_permission("Viewer", "Developer"));
        assert!(!has_permission("Unknown", "Viewer"));
    }

    #[test]
    fn effective_member_role_honors_project_overrides_and_space_administration() {
        for (direct, inherited, expected, can_be_assignee) in [
            (Some("Viewer"), Some("Developer"), "Viewer", false),
            (Some("Viewer"), Some("Maintainer"), "Maintainer", true),
            (Some("Maintainer"), Some("Viewer"), "Maintainer", true),
            (None, Some("Developer"), "Developer", true),
            (Some("Viewer"), None, "Viewer", false),
        ] {
            let role = effective_project_role(direct, inherited).unwrap();
            assert_eq!(role, expected, "direct={direct:?}, inherited={inherited:?}");
            assert_eq!(has_permission(role, "Developer"), can_be_assignee);
        }
        assert_eq!(effective_project_role(None, None), None);
    }

    #[tokio::test]
    async fn workspace_kind_matches_the_entity_lookup() {
        let mysql = KindQueryCapture::default();
        let kind = workspace_kind(&mysql, Some(353932))
            .await
            .expect("kind query is captured");
        assert!(kind.is_none());

        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(
            queries[0].sql,
            normalize(
                "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
                 kinds.kind AS kinds_kind, kinds.namespace AS kinds_namespace, kinds.is_active AS kinds_is_active \n\
                 FROM kinds \n\
                 WHERE kinds.id = 353932",
            )
        );
    }

    #[tokio::test]
    async fn approved_membership_matches_the_recorded_query() {
        let mysql = KindQueryCapture::default();
        let member = approved_membership(&mysql, "CloudProject", 4712514671486395195, 2)
            .await
            .expect("membership query is captured");
        assert!(member.is_none());

        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        let sql = normalize(&queries[0].sql);
        assert!(sql.starts_with(
            "SELECT resource_members.status AS resource_members_status, \
             resource_members.`role` AS resource_members_role FROM resource_members "
        ));
        assert!(sql.contains(
            "WHERE resource_members.resource_type = 'CloudProject' \
             AND resource_members.resource_id = 4712514671486395195 \
             AND resource_members.entity_type = 'user' \
             AND resource_members.entity_id = '2' \
             AND resource_members.status = 'approved' \
             AND resource_members.`role` IN ('Owner', 'Maintainer', 'Developer', 'Viewer', 'Reporter')"
        ));
        assert!(sql.ends_with("LIMIT 1"));
    }

    #[tokio::test]
    async fn project_projection_requires_replay_even_inside_entity_scope() {
        let mysql = KindQueryCapture::default();
        project_entity(&mysql, 42).await.unwrap();
        let sql = normalize(&mysql.queries()[0].sql);
        let (_, projection) = sql.split_once(" AS anon_1, ").unwrap();
        let (fields, _) = projection.split_once(" FROM loop_items").unwrap();
        {
            assert_eq!(
                fields,
                "loop_items.id AS loop_items_id, loop_items.name AS loop_items_name, loop_items.metadata AS loop_items_metadata"
            );
        }
    }

    #[tokio::test]
    async fn project_entity_matches_the_recorded_query() {
        let mysql = KindQueryCapture::default();
        let entity = project_entity(&mysql, 4712514671486395195)
            .await
            .expect("project entity is captured");
        assert!(entity.is_none());

        let sql = normalize(&mysql.queries()[0].sql);
        assert!(sql.starts_with(
            "SELECT (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1)"
        ));
        assert!(sql.contains(
            "WHERE loop_items.id = '4712514671486395195' AND loop_items.resource_type IN ('project')"
        ));
        // The statement must return the labeled keys `ProjectEntityRow` reads.
        // `db.get` renders the `loop_items_<column>` labels, so a decoder keyed
        // on the bare names would fail every access check with
        // `column "id" was not found`.
        assert!(sql.contains("loop_items.id AS loop_items_id"));
        assert!(sql.contains("loop_items.metadata AS loop_items_metadata"));
        assert!(!sql.ends_with("LIMIT 1"));
    }

    #[tokio::test]
    async fn caller_sources_read_the_workspace_and_direct_grant() {
        let mysql = KindQueryCapture::default();
        record_project_sources(
            &mysql,
            4712514671486395195,
            86,
            Some(353932),
            86,
            AccessSession::Request,
        )
        .await
        .expect("caller source reads are captured");

        let queries = mysql.queries();
        assert_eq!(queries.len(), 2);
        assert!(
            normalize(&queries[0].sql)
                .starts_with("SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id")
        );
        assert!(
            normalize(&queries[1].sql).contains("resource_members.resource_type = 'CloudProject'")
        );
    }

    #[tokio::test]
    async fn missing_identity_map_entries_read_only_user_activity() {
        for (session, authenticated_user_id) in
            [(AccessSession::Fresh, 86), (AccessSession::Request, 87)]
        {
            let mysql = KindQueryCapture::default();
            record_project_sources(
                &mysql,
                4712514671486395195,
                86,
                Some(353932),
                authenticated_user_id,
                session,
            )
            .await
            .expect("permission source reads are captured");

            let queries = mysql.queries();
            assert_eq!(queries.len(), 2);
            let users = normalize(&queries[0].sql);
            assert_eq!(
                users,
                "SELECT users.is_active AS users_is_active FROM users WHERE users.id = 86"
            );
            assert_eq!(
                queries[0].args, 0,
                "the id is inlined for the text protocol"
            );
            assert!(
                normalize(&queries[1].sql)
                    .contains("resource_members.resource_type = 'CloudProject'")
            );
        }
    }

    #[test]
    fn member_response_serializes_the_source_shape() {
        let member = MemberResponse {
            id: 13245,
            user_id: 86,
            user_name: "example-user".to_string(),
            email: Some("example-user@example.org".to_string()),
            role: "Maintainer".to_string(),
            direct_role: Some("Maintainer".to_string()),
            inherited_role: Some("Maintainer".to_string()),
            permission_sources: vec![
                PermissionSource::Workspace {
                    workspace_id: "353932".to_string(),
                    role: "Maintainer".to_string(),
                },
                PermissionSource::Direct {
                    role: "Maintainer".to_string(),
                },
            ],
            inherited_from_workspace_id: Some("353932".to_string()),
            can_be_assignee: true,
            capability_description: String::new(),
        };
        let value = serde_json::to_value(&member).unwrap();
        assert_eq!(value["id"], 13245);
        assert_eq!(value["user_id"], 86);
        assert_eq!(value["role"], "Maintainer");
        assert_eq!(value["direct_role"], "Maintainer");
        assert_eq!(value["inherited_role"], "Maintainer");
        assert_eq!(value["inherited_from_workspace_id"], "353932");
        assert_eq!(value["can_be_assignee"], true);
        assert_eq!(value["capability_description"], "");
        assert_eq!(value["permission_sources"][0]["type"], "workspace");
        assert_eq!(value["permission_sources"][0]["workspace_id"], "353932");
        assert_eq!(value["permission_sources"][1]["type"], "direct");
    }
}

#[cfg(test)]
#[path = "members/roster_mysql_tests.rs"]
mod roster_mysql_tests;
