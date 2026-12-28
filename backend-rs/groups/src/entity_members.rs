// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Approved non-user group members with batched inviter names.
use super::{
    EntityResolvers, FastApiError, MEMBER_COLUMNS, MysqlService, RedisService, SessionUser,
    internal,
    members::{Action, require_group},
    namespace_by_name, placeholders, pydantic_datetime,
};
use brz_collections::BrzHashSet;
use brz_mysql::FromMysqlRow;
use std::collections::HashMap;

#[derive(FromMysqlRow)]
struct EntityRow {
    resource_members_entity_type: String,
    resource_members_entity_id: String,
    resource_members_entity_display_name: Option<String>,
    resource_members_role: String,
    resource_members_invited_by_user_id: Option<i64>,
    resource_members_created_at: chrono::NaiveDateTime,
}

#[derive(FromMysqlRow)]
struct Inviter {
    users_id: i64,
    users_user_name: String,
}

#[derive(serde::Serialize)]
struct EntityMember {
    entity_type: String,
    entity_id: String,
    entity_display_name: Option<String>,
    role: String,
    invited_by_user_id: Option<i64>,
    invited_by_user_name: Option<String>,
    created_at: String,
}
impl EntityRow {
    fn render(self, names: &HashMap<i64, String>) -> EntityMember {
        EntityMember {
            entity_type: self.resource_members_entity_type,
            entity_id: self.resource_members_entity_id,
            entity_display_name: self
                .resource_members_entity_display_name
                .filter(|s| !s.is_empty()),
            role: self.resource_members_role,
            invited_by_user_id: self.resource_members_invited_by_user_id,
            invited_by_user_name: self
                .resource_members_invited_by_user_id
                .and_then(|id| names.get(&id).cloned()),
            created_at: pydantic_datetime(self.resource_members_created_at),
        }
    }
}

nested_group_route!(
    get,
    "/api/groups/:level1/:level2/entity-members",
    entity_members_2,
    [level1, level2],
    entity_members,
    SessionUser,
    [],
    [],
    Vec<EntityMember>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/entity-members",
    entity_members_3,
    [level1, level2, level3],
    entity_members,
    SessionUser,
    [],
    [],
    Vec<EntityMember>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4/entity-members",
    entity_members_4,
    [level1, level2, level3, level4],
    entity_members,
    SessionUser,
    [],
    [],
    Vec<EntityMember>
);
nested_group_route!(
    get,
    "/api/groups/:level1/:level2/:level3/:level4/:level5/entity-members",
    entity_members_5,
    [level1, level2, level3, level4, level5],
    entity_members,
    SessionUser,
    [],
    [],
    Vec<EntityMember>
);

#[brz_http_server::get("/api/groups/:group_name/entity-members")]
async fn entity_members(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
) -> Result<Vec<EntityMember>, FastApiError> {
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
    let Some(namespace) = namespace_by_name(mysql, group_name)
        .await
        .map_err(internal)?
    else {
        return Ok(vec![]);
    };
    let query = format!(
        "SELECT {MEMBER_COLUMNS} FROM resource_members \
         WHERE resource_members.resource_type = 'Namespace' AND resource_members.resource_id = ? \
         AND resource_members.entity_type != 'user' AND resource_members.status = 'approved'"
    );
    let rows: Vec<EntityRow> = mysql
        .fetch_all(query, (namespace.namespace_id,))
        .await
        .map_err(internal)?;
    let ids = rows
        .iter()
        .filter_map(|row| row.resource_members_invited_by_user_id)
        .filter(|id| *id != 0)
        .collect::<BrzHashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let inviters: Vec<Inviter> = if ids.is_empty() {
        vec![]
    } else {
        let lookup = format!(
            "SELECT users.id AS users_id, users.user_name AS users_user_name \
             FROM users WHERE users.id IN ({})",
            placeholders(ids.len())
        );
        mysql.fetch_all(lookup, ids).await.map_err(internal)?
    };
    let names = inviters
        .into_iter()
        .map(|i| (i.users_id, i.users_user_name))
        .collect();
    Ok(rows.into_iter().map(|row| row.render(&names)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_name_is_null_and_inviter_is_resolved() {
        let row = EntityRow {
            resource_members_entity_type: "department".into(),
            resource_members_entity_id: "abc".into(),
            resource_members_entity_display_name: Some(String::new()),
            resource_members_role: "Reporter".into(),
            resource_members_invited_by_user_id: Some(3),
            resource_members_created_at: "2026-03-01T11:22:33".parse().unwrap(),
        };
        let member = row.render(&[(3, "alice".to_string())].into_iter().collect());
        assert!(member.entity_display_name.is_none());
        assert_eq!(member.invited_by_user_name.as_deref(), Some("alice"));
        assert_eq!(member.created_at, "2026-03-01T11:22:33");
    }
}
