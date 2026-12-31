// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/groups/{group_name}` — one active group for a member.
//!
//! Mirrors `app.api.endpoints.groups.get_group_endpoint` and
//! `app.services.group_service.get_group`: load the active namespace by name,
//! then resolve the caller's view role through
//! `group_permission.get_view_role_in_group` (effective membership with parent
//! inheritance, entity grants minus `namespace`-typed ones, plus the
//! organization-admin fallback). Non-members get the source 403; an unknown or
//! inactive namespace gets the source 404.
use super::{
    EntityResolvers, FastApiError, MysqlService, NAMESPACE_COLUMNS, NamespaceFullRow, RedisService,
    internal, pydantic_datetime,
};
use crate::auth::SessionUser;
use wegent_access::{group_membership::has_permission, permissions::effective_roles_for_names};
use wegent_backend_persistence::sql_support::quote_sql_literal;

/// The view threshold used by the sibling members route
/// (`check_view_group_permission` with `GroupRole.RestrictedAnalyst`): every
/// recognized role qualifies.
const VIEW_ROLE: &str = "RestrictedAnalyst";

/// `GroupResponse` (`app.schemas.namespace`) for the detail endpoint. Field
/// order follows the pydantic declaration; `member_count` defaults to `None`
/// and is serialized as `null` like the source response model.
#[derive(Debug, serde::Serialize)]
pub(super) struct GroupDetail {
    name: String,
    display_name: Option<String>,
    visibility: String,
    description: String,
    id: i64,
    owner_user_id: i64,
    level: Option<String>,
    is_active: bool,
    created_at: String,
    updated_at: String,
    my_role: Option<String>,
    member_count: Option<i64>,
}

nested_group_route!(
    get,
    "/api/groups/:level1/:level2",
    get_group_2,
    [level1, level2],
    get_group,
    SessionUser,
    [],
    [],
    GroupDetail
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3",
    get_group_3,
    [level1, level2, level3],
    get_group,
    SessionUser,
    [],
    [],
    GroupDetail
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4",
    get_group_4,
    [level1, level2, level3, level4],
    get_group,
    SessionUser,
    [],
    [],
    GroupDetail
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4/:level5",
    get_group_5,
    [level1, level2, level3, level4, level5],
    get_group,
    SessionUser,
    [],
    [],
    GroupDetail
);

#[brz_http_server::get("/api/groups/:group_name")]
async fn get_group(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
) -> Result<GroupDetail, FastApiError> {
    group_detail(
        mysql,
        redis.as_ref(),
        resolvers,
        group_name,
        i64::from(user.id),
        &user.role,
    )
    .await
}

/// Handler body for `GET /api/groups/{group_name}`.
async fn group_detail(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    resolvers: &EntityResolvers,
    group_name: &str,
    user_id: i64,
    user_role: &str,
) -> Result<GroupDetail, FastApiError> {
    // `group_service.get_group`: `db.query(Namespace).filter(name, is_active == True).first()`.
    let group: NamespaceFullRow = mysql
        .fetch_optional(
            format!(
                "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \
                 \nWHERE namespace.name = {} AND namespace.is_active = true \n LIMIT 1",
                quote_sql_literal(group_name)
            )
            .as_str(),
            (),
        )
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Group not found"))?;

    // `get_effective_role_in_group`: the requested name's highest role over
    // the direct/entity membership batch, with `namespace`-typed grants
    // excluded and parent-group inheritance.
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
    let resolved = roles
        .iter()
        .find(|(name, _)| name == group_name)
        .map(|(_, role)| role.as_str());

    let my_role = view_role(resolved, user_role, group.namespace_level.as_deref())
        .ok_or_else(|| FastApiError::forbidden("You are not a member of this group"))?;

    Ok(render(group, Some(my_role.to_owned())))
}

pub(super) fn render(group: NamespaceFullRow, my_role: Option<String>) -> GroupDetail {
    GroupDetail {
        name: group.namespace_name,
        display_name: group.namespace_display_name,
        visibility: group.namespace_visibility,
        description: group.namespace_description,
        id: group.namespace_id,
        owner_user_id: group.namespace_owner_user_id,
        level: group.namespace_level,
        is_active: group.namespace_is_active != 0,
        created_at: pydantic_datetime(group.namespace_created_at),
        updated_at: pydantic_datetime(group.namespace_updated_at),
        my_role,
        member_count: None,
    }
}

/// `get_view_role_in_group`: an effective role must be a recognized group role
/// (the source drops unknown roles while parsing `GroupRole`); otherwise the
/// organization-admin fallback applies to organization-level namespaces.
fn view_role<'a>(
    resolved: Option<&'a str>,
    user_role: &str,
    level: Option<&str>,
) -> Option<&'a str> {
    if let Some(role) = resolved.filter(|role| has_permission(role, VIEW_ROLE)) {
        return Some(role);
    }
    (user_role == "admin" && level == Some("organization")).then_some("Owner")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_role_matches_source_membership_rules() {
        assert_eq!(
            view_role(Some("RestrictedAnalyst"), "user", None),
            Some("RestrictedAnalyst")
        );
        assert_eq!(
            view_role(Some("Owner"), "user", Some("group")),
            Some("Owner")
        );
        // Unknown stored roles are dropped before the admin fallback applies.
        assert_eq!(view_role(Some("unknown"), "user", None), None);
        assert_eq!(
            view_role(Some("unknown"), "admin", Some("organization")),
            Some("Owner")
        );
        assert_eq!(
            view_role(None, "admin", Some("organization")),
            Some("Owner")
        );
        assert_eq!(view_role(None, "admin", Some("group")), None);
        assert_eq!(view_role(None, "user", Some("organization")), None);
    }

    #[test]
    fn detail_serializes_pydantic_field_order_with_null_member_count() {
        let detail = GroupDetail {
            name: "example".to_string(),
            display_name: None,
            visibility: "private".to_string(),
            description: String::new(),
            id: 1001,
            owner_user_id: 1002,
            level: Some("group".to_string()),
            is_active: true,
            created_at: "2026-05-29T16:21:14".to_string(),
            updated_at: "2026-05-29T16:21:14".to_string(),
            my_role: Some("Developer".to_string()),
            member_count: None,
        };
        let body = serde_json::to_string(&detail).unwrap();
        assert_eq!(
            body,
            "{\"name\":\"example\",\"display_name\":null,\"visibility\":\"private\",\
             \"description\":\"\",\"id\":1001,\"owner_user_id\":1002,\"level\":\"group\",\
             \"is_active\":true,\"created_at\":\"2026-05-29T16:21:14\",\
             \"updated_at\":\"2026-05-29T16:21:14\",\"my_role\":\"Developer\",\
             \"member_count\":null}"
        );
    }

    #[test]
    fn registered_group_detail_handler() {
        const PATH: &str = "/api/groups/:group_name";
        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;

        let registered =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .filter(|route| route.path == PATH && route.methods & GET != 0)
                .count();
        assert_eq!(registered, 1, "GET {PATH} must be registered exactly once");
    }
}
