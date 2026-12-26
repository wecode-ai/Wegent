// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Group-membership resolution for the knowledge-base ACL
//! (`app.services.group_permission.get_effective_roles_in_groups` /
//! `get_effective_role_in_group` and
//! `app.services.group_member_helper.iter_user_groups_with_roles`),
//! including the entity resolvers (`NamespaceEntityResolver`,
//! registered external entity resolvers)
//! and parent-group inheritance.
use brz_mysql::{Mysql, MysqlResult};

use super::access::{
    EntityRoleRow, MEMBER_COLUMNS, MemberRow, NAMESPACE_COLUMNS, NamespaceRow, highest_role,
    quote_literal, resolve_entity_roles,
};

pub(super) enum AnalystMembershipScope {
    /// Preserve the recorded membership batch for existing compatibility routes.
    AllGroups,
    /// Resolve the requested namespace and its ancestors, including entity grants.
    KnowledgeBase,
}

pub(super) async fn is_restricted_analyst<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    group_name: &str,
    scope: AnalystMembershipScope,
) -> MysqlResult<bool>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    let names = [group_name.to_owned()];
    let roles = match scope {
        AnalystMembershipScope::AllGroups => {
            let entries =
                crate::permissions::iter_user_groups_with_roles(mysql, resolvers, redis, user_id)
                    .await?;
            crate::permissions::effective_roles_in_groups(&entries, &names)
        }
        AnalystMembershipScope::KnowledgeBase => {
            crate::permissions::effective_roles_for_names(
                mysql, resolvers, redis, user_id, &names, true,
            )
            .await?
        }
    };
    Ok(roles
        .iter()
        .any(|(name, role)| name == group_name && role == "RestrictedAnalyst"))
}

/// `get_effective_role_in_group(db, user_id, group_name)` (the ACL group
/// source): direct role, entity-derived roles, then parent inheritance.
pub async fn effective_role_in_group<M, R>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    group_name: &str,
) -> MysqlResult<Option<String>>
where
    M: Mysql,
    R: brz_redis::Redis,
{
    let mut candidates: Vec<String> = Vec::new();

    // 1) Direct user membership
    // (`get_user_role_in_group` -> `get_group_member`).
    let namespace = active_namespace_by_name_exact(mysql, group_name).await?;
    if let Some(namespace) = &namespace {
        let member: Option<MemberRow> = mysql
            .fetch_optional(
                &format!(
                    "SELECT {MEMBER_COLUMNS} \nFROM resource_members \n\
                     WHERE resource_members.resource_type = 'Namespace' \
                     AND resource_members.resource_id = {} \
                     AND resource_members.entity_type = 'user' \
                     AND resource_members.entity_id = '{}' \
                     AND resource_members.status = 'approved' \n LIMIT 1",
                    namespace.namespace_id, user_id
                ),
                (),
            )
            .await?;
        if let Some(member) = member
            && !member.resource_members_role.is_empty()
        {
            candidates.push(member.resource_members_role);
        }
    }

    // 2) Entity-derived roles in the namespace
    // (`_resolve_entity_roles_in_namespace` -> `resolve_entity_roles_for_resource`).
    // The source resolves the namespace id a second time here
    // (`get_effective_role_in_group` re-reads it after
    // `get_user_role_in_group`'s own lookup), so the exact-name query
    // repeats before the entity scan.
    let namespace = match namespace {
        Some(namespace) => {
            let recheck = active_namespace_by_name_exact(mysql, group_name).await?;
            if recheck.is_none() {
                None
            } else {
                Some(namespace)
            }
        }
        None => None,
    };
    if let Some(namespace) = &namespace {
        let rows: Vec<EntityRoleRow> = mysql
            .fetch_all(
                &format!(
                    "SELECT resource_members.entity_type AS resource_members_entity_type, \
                     resource_members.entity_id AS resource_members_entity_id, \
                     resource_members.`role` AS resource_members_role \nFROM resource_members \n\
                     WHERE resource_members.resource_type IN ('Namespace') \
                     AND resource_members.resource_id = {} \
                     AND (resource_members.entity_type NOT IN ('', 'namespace', 'user')) \
                     AND resource_members.entity_id IS NOT NULL \
                     AND resource_members.status IN ('approved')",
                    namespace.namespace_id
                ),
                (),
            )
            .await?;
        candidates.extend(resolve_entity_roles(mysql, redis, resolvers, user_id, &rows).await?);
    }

    // 3) Parent-group inheritance (only without a direct/entity hit): walk
    // from the nearest parent upward; the first parent with its own
    // direct/entity role contributes its highest role.
    if candidates.is_empty() && group_name.contains('/') {
        let parts: Vec<&str> = group_name.split('/').collect();
        for index in (1..parts.len()).rev() {
            let parent = parts[..index].join("/");
            let parent_namespace = active_namespace_by_name_exact(mysql, &parent).await?;
            let Some(parent_namespace) = parent_namespace else {
                continue;
            };
            let mut parent_candidates: Vec<String> = Vec::new();
            let member: Option<MemberRow> = mysql
                .fetch_optional(
                    &format!(
                        "SELECT {MEMBER_COLUMNS} \nFROM resource_members \n\
                         WHERE resource_members.resource_type = 'Namespace' \
                         AND resource_members.resource_id = {} \
                         AND resource_members.entity_type = 'user' \
                         AND resource_members.entity_id = '{}' \
                         AND resource_members.status = 'approved' \n LIMIT 1",
                        parent_namespace.namespace_id, user_id
                    ),
                    (),
                )
                .await?;
            if let Some(member) = member
                && !member.resource_members_role.is_empty()
            {
                parent_candidates.push(member.resource_members_role);
            }
            let rows: Vec<EntityRoleRow> = mysql
                .fetch_all(
                    &format!(
                        "SELECT resource_members.entity_type AS resource_members_entity_type, \
                         resource_members.entity_id AS resource_members_entity_id, \
                         resource_members.`role` AS resource_members_role \nFROM resource_members \n\
                         WHERE resource_members.resource_type IN ('Namespace') \
                         AND resource_members.resource_id = {} \
                         AND (resource_members.entity_type NOT IN ('', 'namespace', 'user')) \
                         AND resource_members.entity_id IS NOT NULL \
                         AND resource_members.status IN ('approved')",
                        parent_namespace.namespace_id
                    ),
                    (),
                )
                .await?;
            parent_candidates
                .extend(resolve_entity_roles(mysql, redis, resolvers, user_id, &rows).await?);
            if let Some(role) = highest_role(&parent_candidates) {
                candidates.push(role);
                break;
            }
        }
    }

    Ok(highest_role(&candidates))
}

/// `get_namespace_id_by_name`: the exact-name active namespace lookup
/// (`name = ? AND is_active = 1 LIMIT 1`).
async fn active_namespace_by_name_exact<M>(
    mysql: &M,
    name: &str,
) -> MysqlResult<Option<NamespaceRow>>
where
    M: Mysql,
{
    mysql
        .fetch_optional(
            &format!(
                "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \n\
                 WHERE namespace.name = {} AND namespace.is_active = 1 \n LIMIT 1",
                quote_literal(name)
            ),
            (),
        )
        .await
}
