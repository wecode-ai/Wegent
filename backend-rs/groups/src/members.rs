// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read approved user memberships with the group's effective view permission.
use super::{
    EntityResolvers, FastApiError, MEMBER_COLUMNS, MysqlService, NAMESPACE_COLUMNS, RedisService,
    internal, namespace_by_name, pydantic_datetime,
};
use brz_mysql::FromMysqlRow;
use wegent_access::{group_membership::has_permission, permissions::effective_roles_for_names};
use wegent_identity::{flexible_auth::FlexibleUser, user_summary::user_by_id};

// ORM refreshes return unaliased columns, unlike the initial membership query.
#[derive(FromMysqlRow)]
pub(super) struct RefreshedMember {
    id: i64,
    user_id: i64,
    role: String,
    status: String,
    invited_by_user_id: Option<i64>,
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
}

impl RefreshedMember {
    pub(super) fn render(self, group_name: &str) -> Member {
        Member {
            user_id: self.user_id,
            role: self.role,
            id: self.id,
            group_name: group_name.to_owned(),
            user_name: None,
            invited_by_user_id: self.invited_by_user_id,
            invited_by_user_name: None,
            is_active: self.status == "approved",
            created_at: pydantic_datetime(self.created_at),
            updated_at: pydantic_datetime(self.updated_at),
        }
    }
}

#[derive(FromMysqlRow)]
pub(super) struct Group {
    pub(super) namespace_id: i64,
    namespace_name: String,
    pub(super) namespace_owner_user_id: i64,
    namespace_level: Option<String>,
}

#[derive(FromMysqlRow)]
struct Membership {
    resource_members_id: i64,
    resource_members_user_id: i64,
    resource_members_role: String,
    resource_members_invited_by_user_id: Option<i64>,
    resource_members_created_at: chrono::NaiveDateTime,
    resource_members_updated_at: chrono::NaiveDateTime,
}

#[derive(serde::Serialize)]
pub(super) struct Member {
    pub(super) user_id: i64,
    pub(super) role: String,
    pub(super) id: i64,
    pub(super) group_name: String,
    pub(super) user_name: Option<String>,
    pub(super) invited_by_user_id: Option<i64>,
    pub(super) invited_by_user_name: Option<String>,
    pub(super) is_active: bool,
    pub(super) created_at: String,
    pub(super) updated_at: String,
}

#[derive(FromMysqlRow)]
pub(super) struct Target {
    pub(super) resource_members_id: i64,
    pub(super) resource_members_role: String,
}

pub(super) async fn approved_member(
    mysql: &MysqlService,
    group_name: &str,
    user_id: i64,
) -> Result<Option<Target>, FastApiError> {
    let Some(namespace) = namespace_by_name(mysql, group_name)
        .await
        .map_err(internal)?
    else {
        return Ok(None);
    };
    approved_member_by_id(mysql, namespace.namespace_id, user_id).await
}

pub(super) async fn approved_member_by_id(
    mysql: &MysqlService,
    namespace_id: i64,
    user_id: i64,
) -> Result<Option<Target>, FastApiError> {
    let query = format!(
        "SELECT {MEMBER_COLUMNS} FROM resource_members \
         WHERE resource_members.resource_type = 'Namespace' AND resource_members.resource_id = ? \
         AND resource_members.entity_type = 'user' AND resource_members.entity_id = ? \
         AND resource_members.status = 'approved' LIMIT 1"
    );
    mysql
        .fetch_optional(query, (namespace_id, user_id.to_string()))
        .await
        .map_err(internal)
}

fn allowed(role: Option<&str>, user_role: &str, level: Option<&str>, required: &str) -> bool {
    match role {
        Some(role) => has_permission(role, required),
        None => user_role == "admin" && level == Some("organization"),
    }
}

pub(super) enum Action {
    List,
    Delete,
    CreateSubgroup,
    Add(i64),
    Remove(i64),
}

pub(super) async fn require_group(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    group_name: &str,
    user_id: i64,
    user_role: &str,
    action: Action,
) -> Result<Group, FastApiError> {
    let group: Group = mysql.fetch_optional(
        format!("SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = ? AND namespace.is_active = true \n LIMIT 1"),
        (group_name,),
    ).await.map_err(internal)?.ok_or_else(|| match action {
        Action::CreateSubgroup => FastApiError::detail(brz_http_server::StatusCode::BAD_REQUEST, format!("Parent group '{group_name}' does not exist")),
        _ => FastApiError::not_found("Group not found"),
    })?;
    let (required, denied) = match action {
        Action::Delete => ("Owner", "Only group Owner can delete the group"),
        Action::CreateSubgroup => ("Maintainer", "Insufficient permissions to create subgroup"),
        Action::List => ("RestrictedAnalyst", "You are not a member of this group"),
        Action::Add(target_id) => {
            let query = format!(
                "SELECT {} FROM users WHERE users.id = {target_id} AND users.is_active = true LIMIT 1",
                wegent_identity::user_reader::users_projection()
            );
            let _: brz_mysql::MysqlRow =
                mysql
                    .fetch_optional(query, ())
                    .await
                    .map_err(internal)?
                    .ok_or_else(|| FastApiError::not_found("User not found"))?;
            ("Owner", "Only Owners can add members")
        }
        Action::Remove(id) if id == user_id => return Ok(group),
        Action::Remove(_) => ("Owner", "Only Owners can remove other members"),
    };
    let group_name = match action {
        Action::CreateSubgroup | Action::Delete | Action::Add(_) => &group.namespace_name[..],
        _ => group_name,
    };
    let roles = effective_roles_for_names(
        mysql,
        resolvers,
        redis,
        user_id,
        &[group_name.to_owned()],
        false,
    )
    .await
    .map_err(internal)?;
    if !allowed(
        roles.first().map(|(_, role)| role.as_str()),
        user_role,
        group.namespace_level.as_deref(),
        required,
    ) {
        return Err(FastApiError::forbidden(match action {
            Action::CreateSubgroup => format!("{denied} under '{group_name}'"),
            _ => denied.to_owned(),
        }));
    }
    Ok(group)
}

nested_group_route!(
    get,
    "/api/groups/:level1/:level2/members",
    list_members_2,
    [level1, level2],
    list_members,
    FlexibleUser,
    [],
    [],
    Vec<Member>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/members",
    list_members_3,
    [level1, level2, level3],
    list_members,
    FlexibleUser,
    [],
    [],
    Vec<Member>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4/members",
    list_members_4,
    [level1, level2, level3, level4],
    list_members,
    FlexibleUser,
    [],
    [],
    Vec<Member>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4/:level5/members",
    list_members_5,
    [level1, level2, level3, level4, level5],
    list_members,
    FlexibleUser,
    [],
    [],
    Vec<Member>
);

#[brz_http_server::get("/api/groups/:group_name/members")]
async fn list_members(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: FlexibleUser,
    group_name: &str,
) -> Result<Vec<Member>, FastApiError> {
    require_group(
        mysql,
        redis.as_ref(),
        resolvers,
        group_name,
        i64::from(user.id),
        &user.role,
        Action::List,
    )
    .await?;
    let rows: Vec<Membership> = mysql.fetch_all(
        format!("SELECT {MEMBER_COLUMNS} \nFROM resource_members INNER JOIN namespace ON namespace.id = resource_members.resource_id \
        \nWHERE resource_members.resource_type = 'Namespace' AND namespace.name = ? \
        AND resource_members.entity_type = 'user' AND resource_members.status = 'approved' ORDER BY resource_members.id ASC"),
        (group_name,),
    ).await.map_err(internal)?;
    let mut members = Vec::with_capacity(rows.len());
    for row in rows {
        let user_id = row.resource_members_user_id;
        let invited_by_user_id = row.resource_members_invited_by_user_id;
        let user_name = user_by_id(mysql, user_id)
            .await
            .map_err(internal)?
            .map(|u| u.users_user_name);
        let invited_by_user_name = match invited_by_user_id {
            Some(id) if id != 0 => user_by_id(mysql, id)
                .await
                .map_err(internal)?
                .map(|u| u.users_user_name),
            _ => None,
        };
        members.push(Member {
            user_id,
            role: row.resource_members_role,
            id: row.resource_members_id,
            group_name: group_name.to_string(),
            user_name,
            invited_by_user_id,
            invited_by_user_name,
            is_active: true,
            created_at: pydantic_datetime(row.resource_members_created_at),
            updated_at: pydantic_datetime(row.resource_members_updated_at),
        });
    }
    Ok(members)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_members_and_organization_admins_can_list_users() {
        let can_view =
            |role, user_role, level| allowed(role, user_role, level, "RestrictedAnalyst");
        assert!(can_view(Some("RestrictedAnalyst"), "user", None));
        assert!(can_view(Some("Owner"), "user", Some("group")));
        assert!(can_view(None, "admin", Some("organization")));
        assert!(!can_view(None, "admin", Some("group")));
        assert!(!can_view(None, "user", Some("organization")));
        assert!(!can_view(Some("unknown"), "admin", Some("organization")));
    }

    #[test]
    fn removal_requires_owner_or_an_organization_admin_without_a_group_role() {
        assert!(allowed(Some("Owner"), "user", None, "Owner"));
        assert!(!allowed(Some("Maintainer"), "user", None, "Owner"));
        assert!(allowed(None, "admin", Some("organization"), "Owner"));
        assert!(!allowed(
            Some("Reporter"),
            "admin",
            Some("organization"),
            "Owner"
        ));
    }

    #[test]
    fn registered_member_list_handler() {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == "/api/groups/:group_name/members"
                    && route.methods & (1 << 1) != 0)
        );
    }
}
