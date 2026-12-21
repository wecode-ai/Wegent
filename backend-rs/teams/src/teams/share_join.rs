// SPDX-License-Identifier: Apache-2.0

//! Join a shared Team. Reuse an existing pending or rejected membership
//! and refresh the link after commit to render its approval policy.
use super::*;
use brz_mysql::{MysqlRow, MysqlTransaction};
use wegent_access::group_queries::MEMBER_COLUMNS;

#[derive(serde::Deserialize)]
struct JoinRequest {
    share_token: String,
}

#[derive(Serialize)]
struct JoinResponse {
    message: &'static str,
    team_id: i64,
}

#[derive(FromMysqlRow)]
struct Member {
    resource_members_id: i64,
    resource_members_role: String,
    resource_members_status: String,
    resource_members_invited_by_user_id: i64,
    resource_members_share_link_id: i64,
}

#[brz_http_server::post("/api/teams/share/join", group = teams)]
async fn join_team(
    #[inject(state)] state: &TeamsState,
    #[auth] user: crate::auth::SessionUser,
    body: JoinRequest,
) -> Result<JoinResponse, FastApiError> {
    let user_id = i64::from(user.id);
    let info = team_share_info(state, &body.share_token, Some(user_id), true).await?;
    let link = find_link(&state.mysql, &body.share_token).await?;
    if link.share_links_resource_id != info.team_id
        || link.share_links_created_by_user_id != info.user_id
    {
        return Err(bad_request(INVALID_SHARE_TOKEN));
    }
    let previous = membership(&state.mysql, info.team_id, user_id).await?;
    let grant = Grant::from_link(&link);
    let now = chrono::Local::now();
    let stamp = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let member_id = state
        .mysql
        .with_transaction(async |tx| grant.save(tx, user_id, previous.as_ref(), &stamp).await)
        .await
        .map_err(unhandled)?;
    refresh(&state.mysql, member_id, link.share_links_id, info.team_id).await
}

async fn membership(
    mysql: &impl Mysql,
    team: i64,
    user: i64,
) -> Result<Option<Member>, FastApiError> {
    let query = format!(
        "SELECT {MEMBER_COLUMNS} FROM resource_members \
        WHERE resource_members.resource_type = 'Team' AND resource_members.resource_id = ? \
        AND resource_members.entity_type = 'user' AND resource_members.entity_id = ?"
    );
    let args = (team, user.to_string());
    let approved: Option<Member> = mysql
        .fetch_optional(
            format!("{query} AND resource_members.status = 'approved' LIMIT 1"),
            args.clone(),
        )
        .await
        .map_err(unhandled)?;
    if approved.is_some() {
        return Err(bad_request("User already has access to this team"));
    }
    mysql
        .fetch_optional(format!("{query} LIMIT 1"), args)
        .await
        .map_err(unhandled)
}

struct Grant<'a> {
    role: &'a str,
    status: &'static str,
    owner: i64,
    link: i64,
    team: i64,
}

impl<'a> Grant<'a> {
    fn from_link(link: &'a TeamShareLinkRow) -> Self {
        Self {
            role: match link.share_links_default_role.as_deref() {
                None | Some("" | "Owner") => "Reporter",
                Some(role) => role,
            },
            status: if link.share_links_require_approval {
                "pending"
            } else {
                "approved"
            },
            owner: link.share_links_created_by_user_id,
            link: link.share_links_id,
            team: link.share_links_resource_id,
        }
    }

    async fn save(
        &self,
        tx: &mut impl MysqlTransaction,
        user: i64,
        previous: Option<&Member>,
        stamp: &str,
    ) -> MysqlResult<i64> {
        if let Some(member) = previous {
            // The ORM only flushes attributes that actually changed.
            let mut fields = vec![];
            use crate::sql_support::{
                StatementArg::{Int, Str},
                render_source_text,
            };
            let mut values = vec![];
            if member.resource_members_role != self.role {
                fields.push("`role`=?");
                values.push(Str(self.role.to_owned()));
            }
            if member.resource_members_status != self.status {
                fields.push("status=?");
                values.push(Str(self.status.to_owned()));
            }
            if member.resource_members_invited_by_user_id != self.owner {
                fields.push("invited_by_user_id=?");
                values.push(Int(self.owner));
            }
            if member.resource_members_share_link_id != self.link {
                fields.push("share_link_id=?");
                values.push(Int(self.link));
            }
            fields.push("updated_at=?");
            values.extend([Str(stamp.to_owned()), Int(member.resource_members_id)]);
            let sql = format!(
                "UPDATE resource_members SET {} WHERE resource_members.id = ?",
                fields.join(", ")
            );
            tx.execute(render_source_text(&sql, &values)?, ()).await?;
            return Ok(member.resource_members_id);
        }
        let result = tx.execute("INSERT INTO resource_members \
            (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, \
            status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, \
            copied_resource_id, requested_at, created_at, updated_at) \
            VALUES ('Team', ?, 'user', ?, '', ?, ?, ?, ?, ?, 0, '1970-01-01 00:00:00', 0, ?, now(), now())",
            (self.team, user.to_string(), user, self.role, self.status, self.owner, self.link, stamp)).await?;
        Ok(result.last_insert_id as i64)
    }
}

async fn refresh(
    mysql: &impl Mysql,
    member: i64,
    link: i64,
    team_id: i64,
) -> Result<JoinResponse, FastApiError> {
    let columns = MEMBER_COLUMNS
        .split(", ")
        .map(|column| column.split(" AS ").next().unwrap_or(column))
        .collect::<Vec<_>>()
        .join(", ");
    let _: MysqlRow = mysql
        .fetch_optional(
            format!("SELECT {columns} FROM resource_members WHERE resource_members.id = ?"),
            (member,),
        )
        .await
        .map_err(unhandled)?
        .ok_or_else(FastApiError::unhandled)?;
    let link: TeamShareLinkRow = mysql
        .fetch_optional(
            format!("SELECT {LINK_COLUMNS} FROM share_links WHERE share_links.id = ?"),
            (link,),
        )
        .await
        .map_err(unhandled)?
        .ok_or_else(FastApiError::unhandled)?;
    Ok(JoinResponse {
        message: if link.share_links_require_approval {
            "Request submitted for approval"
        } else {
            "Successfully joined shared team"
        },
        team_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};

    fn link_row(approval: bool) -> Row {
        vec![
            ("share_links_id", Cell::I64(8)),
            ("share_links_resource_id", Cell::I64(42)),
            ("share_links_created_by_user_id", Cell::I64(7)),
            ("share_links_token_version", Cell::I32(2)),
            ("share_links_expires_at", Cell::DateTime),
            ("share_links_default_role", Cell::Text("Owner".into())),
            ("share_links_require_approval", Cell::I8(approval.into())),
        ]
    }

    #[tokio::test]
    async fn join_restricts_owner_and_refreshes_the_approval_policy_after_commit() {
        let db = MysqlRows::start_results(|sql| {
            if sql.contains("FROM share_links") {
                let row = link_row(sql.contains("WHERE share_links.id ="));
                return (row.clone(), vec![row]);
            }
            if sql.contains("FROM resource_members") {
                let row = vec![("id", Cell::I64(1))];
                let rows = if sql.contains("WHERE resource_members.id =") {
                    vec![row.clone()]
                } else {
                    vec![]
                };
                return (row, rows);
            }
            (vec![], vec![])
        })
        .await;
        let link = find_link(&db.mysql, "example").await.unwrap();
        let grant = Grant::from_link(&link);
        assert_eq!((grant.role, grant.status), ("Reporter", "approved"));
        assert!(membership(&db.mysql, 42, 9).await.unwrap().is_none());
        let id = db
            .mysql
            .with_transaction(async |tx| {
                grant.save(tx, 9, None, "2026-01-01 10:11:12.123456").await
            })
            .await
            .unwrap();
        assert_eq!(id, 1);
        let response = refresh(&db.mysql, id, 8, 42).await.unwrap();
        assert_eq!(response.message, "Request submitted for approval");
        let reads = db.queries();
        assert!(reads[1].contains("resource_members.status = 'approved'"));
        assert!(reads[2].ends_with("resource_members.entity_id = ? LIMIT 1"));
        assert!(reads[3].starts_with("INSERT INTO resource_members"));
        assert!(reads[4].starts_with("SELECT resource_members.id, resource_members.resource_type"));
        assert!(reads[5].ends_with("WHERE share_links.id = ?"));
    }

    #[tokio::test]
    async fn reactivation_only_writes_changed_fields() {
        let db = MysqlRows::start_results_with_text_updates(|_| (vec![], vec![])).await;
        let previous = Member {
            resource_members_id: 22,
            resource_members_role: "Maintainer".into(),
            resource_members_status: "rejected".into(),
            resource_members_invited_by_user_id: 7,
            resource_members_share_link_id: 8,
        };
        let grant = Grant {
            role: "Maintainer",
            status: "pending",
            owner: 7,
            link: 8,
            team: 42,
        };
        let id = db
            .mysql
            .with_transaction(async |tx| {
                grant
                    .save(tx, 9, Some(&previous), "2026-01-01 10:11:12.123456")
                    .await
            })
            .await
            .unwrap();
        assert_eq!(id, 22);
        assert_eq!(
            db.queries(),
            [
                "UPDATE resource_members SET status='pending', updated_at='2026-01-01 10:11:12.123456' WHERE resource_members.id = 22"
            ]
        );
    }
}
