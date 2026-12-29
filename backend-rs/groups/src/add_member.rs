// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Add an approved user membership by username.
use super::{
    EntityResolvers, FastApiError, MEMBER_COLUMNS, MysqlService, RedisService, SessionUser,
    internal,
    members::{Action, Member, RefreshedMember, approved_member, require_group},
    namespace_by_name,
};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use serde::Serialize;
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_identity::user_reader::users_projection;

#[derive(FromMysqlRow)]
struct ActiveUser {
    users_id: i64,
}

#[derive(Serialize)]
struct AddMemberResult {
    success: bool,
    message: String,
    data: Option<Member>,
}

impl AddMemberResult {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            success: false,
            message: message.into(),
            data: None,
        }
    }
}

fn validate_query<'a>(
    username: Option<&'a str>,
    role: Option<&'a str>,
) -> Result<(&'a str, &'a str), FastApiError> {
    let role = role.unwrap_or("Reporter");
    let mut errors = Vec::new();
    if username.is_none() {
        errors.push(serde_json::json!({
            "type":"missing", "loc":["query","username"], "msg":"Field required", "input":null
        }));
    }
    if !matches!(
        role,
        "Owner" | "Maintainer" | "Developer" | "Reporter" | "Viewer" | "RestrictedAnalyst"
    ) {
        let expected =
            "'Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer' or 'RestrictedAnalyst'";
        errors.push(serde_json::json!({
            "type":"enum", "loc":["query","role"], "msg":format!("Input should be {expected}"),
            "input":role, "ctx":{"expected":expected}
        }));
    }
    match username {
        Some(name) if errors.is_empty() => Ok((name, role)),
        _ => Err(FastApiError::request_validation(errors)),
    }
}

nested_group_route!(post, "/api/groups/:level1/:level2/members/by-username", add_member_by_username_2, [level1, level2], add_member_by_username, SessionUser, [username: Option<String>, role: Option<String>], [username,role], AddMemberResult);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/members/by-username", add_member_by_username_3, [level1, level2, level3], add_member_by_username, SessionUser, [username: Option<String>, role: Option<String>], [username,role], AddMemberResult);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/:level4/members/by-username", add_member_by_username_4, [level1, level2, level3, level4], add_member_by_username, SessionUser, [username: Option<String>, role: Option<String>], [username,role], AddMemberResult);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/:level4/:level5/members/by-username", add_member_by_username_5, [level1, level2, level3, level4, level5], add_member_by_username, SessionUser, [username: Option<String>, role: Option<String>], [username,role], AddMemberResult);

#[brz_http_server::post("/api/groups/:group_name/members/by-username")]
async fn add_member_by_username(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
    username: Option<String>,
    role: Option<String>,
) -> Result<AddMemberResult, FastApiError> {
    let (username, role) = validate_query(username.as_deref(), role.as_deref())?;
    let sql = format!(
        "SELECT {} FROM users WHERE users.user_name = {} AND users.is_active = true LIMIT 1",
        users_projection(),
        quote_sql_literal(username)
    );
    let Some(target): Option<ActiveUser> = mysql.fetch_optional(sql, ()).await.map_err(internal)?
    else {
        return Ok(AddMemberResult::failed(format!(
            "User '{username}' not found"
        )));
    };
    Ok(
        match add_member(
            mysql,
            redis.as_ref(),
            resolvers,
            &user,
            group_name,
            target.users_id,
            role,
        )
        .await
        {
            Ok(data) => AddMemberResult {
                success: true,
                message: "Member added successfully".to_owned(),
                data: Some(data),
            },
            Err(error) => AddMemberResult::failed(
                error
                    .detail_message()
                    .unwrap_or("Failed to add member: Internal Server Error"),
            ),
        },
    )
}

async fn add_member(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    user: &SessionUser,
    group_name: &str,
    user_id: i64,
    role: &str,
) -> Result<Member, FastApiError> {
    let inviter = i64::from(user.id);
    require_group(
        mysql,
        redis,
        resolvers,
        group_name,
        inviter,
        &user.role,
        Action::Add(user_id),
    )
    .await?;
    if approved_member(mysql, group_name, user_id).await?.is_some() {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "User is already a member of this group",
        ));
    }
    let namespace = namespace_by_name(mysql, group_name)
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Group not found"))?;
    let now = chrono::Local::now();
    let sql = insert_sql(
        namespace.namespace_id,
        user_id,
        role,
        inviter,
        now.naive_local(),
    );
    let result = mysql
        .with_transaction(async |tx| tx.execute(sql, ()).await)
        .await
        .map_err(internal)?;
    let columns = MEMBER_COLUMNS
        .split(", ")
        .map(|column| column.split(" AS ").next().unwrap_or(column))
        .collect::<Vec<_>>()
        .join(", ");
    let refresh = format!(
        "SELECT {columns} FROM resource_members WHERE resource_members.id = {}",
        result.last_insert_id
    );
    let row: RefreshedMember = mysql.fetch_one(refresh, ()).await.map_err(internal)?;
    Ok(row.render(group_name))
}

fn insert_sql(
    namespace: i64,
    user: i64,
    role: &str,
    inviter: i64,
    requested: chrono::NaiveDateTime,
) -> String {
    let stamp = if requested.and_utc().timestamp_subsec_micros() == 0 {
        requested.format("%Y-%m-%d %H:%M:%S")
    } else {
        requested.format("%Y-%m-%d %H:%M:%S%.6f")
    };
    let role = quote_sql_literal(role);
    format!(
        "INSERT INTO resource_members \
        (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, \
        status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, \
        copied_resource_id, requested_at, created_at, updated_at) \
        VALUES ('Namespace', {namespace}, 'user', '{user}', '', {user}, {role}, 'approved', \
        {inviter}, 0, 0, '1970-01-01 00:00:00', 0, '{stamp}', now(), now())"
    )
}

#[cfg(test)]
#[path = "add_member_tests.rs"]
mod tests;
