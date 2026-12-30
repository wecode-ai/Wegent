// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Group chat membership, including the implicit owner.
mod group;
mod invite;
mod mutations;
mod self_service;

use crate::{
    TaskViewsState, task_detail_api::assembly::iso_timestamp, task_share_api::handler::is_member,
};
use brz_mysql::{FromMysqlRow, MysqlError};
use chrono::NaiveDateTime;
use serde::Serialize;
use wegent_access::group_queries::MEMBER_COLUMNS;
use wegent_http_compat::FastApiError;
use wegent_identity::auth::SessionUser;

#[derive(FromMysqlRow)]
struct Membership {
    resource_members_id: i64,
    resource_members_user_id: i64,
    resource_members_invited_by_user_id: i64,
    resource_members_requested_at: NaiveDateTime,
}

impl Membership {
    fn render(
        self,
        task_id: i64,
        username: Option<String>,
        inviter: Option<String>,
    ) -> Option<Member> {
        Some(Member {
            id: self.resource_members_id,
            task_id,
            user_id: self.resource_members_user_id,
            username: username?,
            avatar: None,
            invited_by: self.resource_members_invited_by_user_id,
            inviter_name: inviter.unwrap_or_else(|| "Unknown".into()),
            status: "ACTIVE",
            joined_at: iso_timestamp(self.resource_members_requested_at),
            is_owner: false,
        })
    }
}

#[derive(Serialize)]
struct Member {
    id: i64,
    task_id: i64,
    user_id: i64,
    username: String,
    avatar: Option<String>,
    invited_by: i64,
    inviter_name: String,
    status: &'static str,
    joined_at: String,
    is_owner: bool,
}

#[derive(Serialize)]
struct MemberList {
    members: Vec<Member>,
    total: usize,
    task_owner_id: i64,
}

fn internal(error: MysqlError) -> FastApiError {
    tracing::error!(%error,"task member lookup failed");
    FastApiError::internal()
}

const ACTIVE_NAME: &str = "SELECT user_name FROM users WHERE id=? AND is_active=1";

async fn active_name(state: &TaskViewsState, id: i64) -> Result<Option<String>, FastApiError> {
    state
        .mysql
        .fetch_optional(ACTIVE_NAME, (id,))
        .await
        .map_err(internal)
}

fn owner(task_id: i64, user_id: i64, username: String, created_at: NaiveDateTime) -> Member {
    Member {
        id: 0,
        task_id,
        user_id,
        inviter_name: username.clone(),
        username,
        avatar: None,
        invited_by: user_id,
        status: "ACTIVE",
        joined_at: iso_timestamp(created_at),
        is_owner: true,
    }
}

#[brz_http_server::get("/api/tasks/:task_id/members")]
async fn task_members(
    #[inject(state)] state: &TaskViewsState,
    #[auth] user: SessionUser,
    task_id: i64,
) -> Result<MemberList, FastApiError> {
    if !is_member(
        &state.mysql,
        state.task_store.as_ref(),
        task_id,
        i64::from(user.id),
    )
    .await?
    {
        return Err(FastApiError::forbidden(
            "You are not a member of this group chat",
        ));
    }
    let task = state
        .task_store
        .get_active_task_any_owner(task_id)
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Task not found"))?;
    // The deployment's task store supplies labels prefixed by the physical table.
    let task_owner_id = task
        .get_required(
            task.columns()
                .find(|n| n.ends_with("_user_id"))
                .unwrap_or("user_id"),
        )
        .map_err(internal)?;
    let created_at = task
        .get_required(
            task.columns()
                .find(|n| n.ends_with("_created_at"))
                .unwrap_or("created_at"),
        )
        .map_err(internal)?;
    let name = active_name(state, task_owner_id)
        .await?
        .ok_or_else(|| FastApiError::not_found("Task owner not found"))?;
    let mut members = vec![owner(task_id, task_owner_id, name, created_at)];
    let query = format!(
        "SELECT {MEMBER_COLUMNS} FROM resource_members \
         WHERE resource_members.resource_type = 'Task' AND resource_members.resource_id = ? \
         AND resource_members.status = 'approved' AND resource_members.copied_resource_id = 0"
    );
    let rows: Vec<Membership> = state
        .mysql
        .fetch_all(query, (task_id,))
        .await
        .map_err(internal)?;
    for row in rows {
        let user_id = row.resource_members_user_id;
        if user_id == task_owner_id {
            continue;
        }
        let username = active_name(state, user_id).await?;
        let invited_by = row.resource_members_invited_by_user_id;
        let inviter = if invited_by > 0 {
            active_name(state, invited_by).await?
        } else {
            None
        };
        if let Some(member) = row.render(task_id, username, inviter) {
            members.push(member);
        }
    }
    Ok(MemberList {
        total: members.len(),
        members,
        task_owner_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_member_routes_are_registered_once_per_method() {
        let routes = crate::registered_routes();
        for (path, mask) in [
            ("/api/tasks/:task_id/members", 2 | 32),
            ("/api/tasks/:task_id/members/:user_id", 1),
            ("/api/tasks/:task_id/convert-to-group-chat", 32),
            ("/api/tasks/invite/info", 2),
            ("/api/tasks/:task_id/invite-link", 32),
            ("/api/tasks/:task_id/leave", 32),
            ("/api/tasks/invite/join", 32),
        ] {
            let registered =
                routes
                    .iter()
                    .filter(|(p, _)| *p == path)
                    .fold(0, |seen, (_, method)| {
                        assert_eq!(seen & method, 0, "duplicate route for {path}");
                        seen | method
                    });
            assert_eq!(registered, mask, "{path}");
        }
    }

    #[test]
    fn inactive_users_are_omitted_and_missing_inviters_have_a_fallback() {
        let row = || Membership {
            resource_members_id: 12,
            resource_members_user_id: 4,
            resource_members_invited_by_user_id: 2,
            resource_members_requested_at: "2026-03-04T12:34:56".parse().unwrap(),
        };
        assert!(row().render(88, None, Some("alice".into())).is_none());
        let item = row().render(88, Some("bob".into()), None).unwrap();
        assert_eq!(item.inviter_name, "Unknown");
        assert_eq!(item.joined_at, "2026-03-04T12:34:56");
        assert!(!item.is_owner);
    }

    #[test]
    fn owner_is_a_member_without_a_membership_row() {
        let item = owner(
            88,
            7,
            "alice".into(),
            "2026-01-02T01:02:03".parse().unwrap(),
        );
        let list = MemberList {
            members: vec![item],
            total: 1,
            task_owner_id: 7,
        };
        assert_eq!(
            serde_json::to_value(list).unwrap(),
            serde_json::json!({"members":[{"id":0,"task_id":88,"user_id":7,"username":"alice","avatar":null,"invited_by":7,"inviter_name":"alice","status":"ACTIVE","joined_at":"2026-01-02T01:02:03","is_owner":true}],"total":1,"task_owner_id":7})
        );
    }
}
