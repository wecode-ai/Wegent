// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};

pub const TEAM_INVITATION_SOURCE: &str = "team_invitation";

pub fn collaborator_exists(issue_sql: &str, user_sql: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM loop_items invitation WHERE invitation.resource_type='collaborator'
         AND invitation.loop_item_id={issue_sql} AND invitation.user_id={user_sql})"
    )
}

pub fn collaborator_people(issue_sql: &str, direct_only: bool) -> String {
    let source = if direct_only {
        format!("AND COALESCE(invitation.source,'')<>'{TEAM_INVITATION_SOURCE}'")
    } else {
        String::new()
    };
    format!(
        "(SELECT JSON_ARRAYAGG(invitation.user_id) FROM loop_items invitation
          WHERE invitation.resource_type='collaborator' AND invitation.loop_item_id={issue_sql}
            AND invitation.user_id>0 {source})"
    )
}

/// Current explicit invitations grant only individual Issue reads, never project access.
pub async fn permits_read<M: Mysql>(mysql: &M, item_id: &str, user_id: i32) -> MysqlResult<bool> {
    permits_read_on(&mut &*mysql, item_id, user_id).await
}

pub async fn permits_read_on(
    query: &mut impl wegent_backend_persistence::mysql_query::MysqlQuery,
    item_id: &str,
    user_id: i32,
) -> MysqlResult<bool> {
    let row: Option<Invitation> = query
        .fetch_optional(INVITATION_SQL, (user_id, item_id, user_id, user_id))
        .await?;
    Ok(row.is_some())
}

#[derive(FromMysqlRow)]
pub struct Invitation {
    #[allow(dead_code)]
    pub id: String,
}

// The Issue, project, workspace parent and active recipient predicates
// are identical for point reads, batch reads and participant discovery.
macro_rules! invitation_scope {
    ($select:literal, $from:literal, $recipient:literal, $identity:literal, $grant:literal, $suffix:literal) => {
        concat!(
            $select, " FROM ", $from,
            " JOIN loop_items project ON project.id = issue.cloud_project_id \
         JOIN (SELECT resource_id, CAST(MIN(entity_id) AS SIGNED) workspace_id FROM resource_members \
         WHERE resource_type = 'CloudProject' AND entity_type = 'workspace' AND status = 'approved' \
         GROUP BY resource_id HAVING COUNT(DISTINCT entity_id) = 1) parent ON parent.resource_id = CAST(project.id AS SIGNED) \
         JOIN kinds workspace ON workspace.id = parent.workspace_id AND workspace.kind = 'CollaborationWorkspace' AND workspace.is_active = 1 \
         JOIN users recipient ON recipient.id = ", $recipient, " AND recipient.is_active = 1 \
         WHERE ", $identity, " AND issue.resource_type = 'task' \
         AND (issue.deleted_at IS NULL OR issue.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND project.resource_type = 'project' AND project.status = 'active' \
         AND (project.deleted_at IS NULL OR project.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND ",
            $grant, $suffix,
        )
    };
}

pub const INVITATION_SQL: &str = invitation_scope!(
    "SELECT issue.id",
    "loop_items issue",
    "?",
    "issue.id = ?",
    "((issue.assignee_user_id = ? AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(project.metadata, '$.task_provider')), 'local') = 'local') OR EXISTS (SELECT 1 FROM loop_items invitation \
         WHERE invitation.resource_type = 'collaborator' AND invitation.loop_item_id = issue.id \
         AND invitation.user_id = ? AND (invitation.source='manual' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(project.metadata, '$.task_provider')), 'local') = 'local')))",
    " LIMIT 1"
);

pub const PARTICIPATING_ISSUES_SQL: &str = invitation_scope!(
    "SELECT DISTINCT issue.id, issue.cloud_project_id AS project_id, NULL AS status_history, TRUE AS participant",
    "loop_items invitation JOIN loop_items issue ON issue.id=invitation.loop_item_id",
    "?",
    "invitation.user_id=? AND invitation.resource_type='collaborator' AND invitation.loop_item_id>?",
    "(invitation.source='manual' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(project.metadata, '$.task_provider')), 'local') = 'local')",
    " ORDER BY issue.id LIMIT ?"
);

/// Active assignments may be discovered without scanning old conversation
/// links. An assignee has the same native Issue read grant as in INVITATION_SQL.
pub const ACTIVE_ASSIGNED_ISSUES_SQL: &str = invitation_scope!(
    "SELECT issue.id, issue.cloud_project_id AS project_id, JSON_EXTRACT(issue.metadata,'$.status_history') AS status_history, EXISTS (SELECT 1 FROM loop_items invitation WHERE invitation.resource_type='collaborator' AND invitation.loop_item_id=issue.id AND invitation.user_id=recipient.id) AS participant",
    "loop_items issue",
    "?",
    "issue.assignee_user_id=? AND issue.id>?",
    "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(project.metadata, '$.task_provider')), 'local') = 'local' AND COALESCE(issue.status,'') NOT IN ('completed','cancelled')",
    " ORDER BY issue.id LIMIT ?"
);

/** Batch the existing native Issue invitation guard for a comment-feed page. */
pub async fn invited_issue_ids_on(
    query: &mut impl wegent_backend_persistence::mysql_query::MysqlQuery,
    user_id: i32,
    ids: &[String],
) -> MysqlResult<std::collections::BTreeSet<String>> {
    use wegent_backend_persistence::sql_support::StatementArg;
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    // Retain all predicates of the point authorization, changing only its
    // selected Issue identities and limiting the set by the bounded batch.
    let sql = INVITATION_SQL
        .replace("issue.id = ?", &format!("issue.id IN ({placeholders})"))
        .trim_end_matches(" LIMIT 1")
        .to_owned();
    let mut args = vec![StatementArg::Int(i64::from(user_id))];
    args.extend(ids.iter().cloned().map(StatementArg::Str));
    args.extend([
        StatementArg::Int(i64::from(user_id)),
        StatementArg::Int(i64::from(user_id)),
    ]);
    let rows: Vec<Invitation> = query.fetch_all(sql, args).await?;
    Ok(rows.into_iter().map(|row| row.id).collect())
}

/// Recheck external discussion invitations for the captured sockets in one query.
pub async fn invited_recipients<M: Mysql>(
    mysql: &M,
    item_id: &str,
    project_id: &str,
    users: &std::collections::HashSet<i64>,
) -> MysqlResult<std::collections::HashSet<i64>> {
    use wegent_backend_persistence::mysql_query::MysqlQuery;
    use wegent_backend_persistence::sql_support::StatementArg;
    if users.is_empty() {
        return Ok(Default::default());
    }
    #[derive(FromMysqlRow)]
    struct Recipient {
        user_id: i64,
    }
    let sql = invitation_scope!(
        "SELECT CAST(recipient.id AS SIGNED) AS user_id",
        "loop_items invitation JOIN loop_items issue ON issue.id=invitation.loop_item_id",
        "invitation.user_id",
        "invitation.resource_type='collaborator' AND invitation.loop_item_id=? AND project.id=?",
        "invitation.source='manual'",
        " AND invitation.user_id IN ("
    );
    let sql = format!("{sql}{})", vec!["?"; users.len()].join(","));
    let mut args = vec![
        StatementArg::Str(item_id.into()),
        StatementArg::Str(project_id.into()),
    ];
    args.extend(users.iter().copied().map(StatementArg::Int));
    let rows: Vec<Recipient> = MysqlQuery::fetch_all(&mut &*mysql, sql, args).await?;
    Ok(rows.into_iter().map(|row| row.user_id).collect())
}
