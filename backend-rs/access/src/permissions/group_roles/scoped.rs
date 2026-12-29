// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Effective group membership reads scoped to one request transaction.

use std::collections::HashSet;

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction, MysqlTransactionService};
use wegent_backend_persistence::sql_support::quote_sql_literal;

use super::{
    EntityMemberRow, EntityResolvers, GroupRoleEntry, NAMESPACE_COLUMNS, ResolutionPurpose,
    distinct_entity_ids, entity_members_statement, keep_matched_entity_members,
};

/// Resolve group roles for every active namespace on the caller's transaction.
pub async fn group_roles_on<R: brz_redis::Redis>(
    transaction: &mut MysqlTransactionService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
) -> MysqlResult<(Vec<String>, Vec<GroupRoleEntry>)> {
    #[derive(FromMysqlRow)]
    struct Row {
        namespace_name: String,
    }

    let rows: Vec<Row> = transaction
        .fetch_all(
            "SELECT namespace.name AS namespace_name FROM namespace WHERE namespace.is_active IS true",
            (),
        )
        .await?;
    let active: Vec<_> = rows.into_iter().map(|row| row.namespace_name).collect();
    if active.is_empty() {
        return Ok((active, Vec::new()));
    }

    let roles = roles_for_names(transaction, resolvers, redis, user_id, &active).await?;
    Ok((active, roles))
}

/// Check publication permissions on the same snapshot as the binding writes.
pub async fn check_group_permission_on<R: brz_redis::Redis>(
    transaction: &mut MysqlTransactionService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    group: &str,
    permission: &str,
) -> MysqlResult<bool> {
    let names = [group.to_owned()];
    let mut entries = roles_for_names(transaction, resolvers, redis, user_id, &names).await?;
    entries.retain(|e| e.source_entity_type.as_deref() != Some("namespace"));
    let roles = super::effective_roles_in_groups(&super::dedupe_group_roles(entries), &names);
    Ok(roles
        .iter()
        .any(|(_, role)| crate::group_membership::has_permission(role, permission)))
}

async fn roles_for_names<R: brz_redis::Redis>(
    transaction: &mut MysqlTransactionService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    active: &[String],
) -> MysqlResult<Vec<GroupRoleEntry>> {
    let scoped_names = super::group_chain(active)
        .into_iter()
        .map(quote_sql_literal)
        .collect::<Vec<_>>()
        .join(", ");
    let namespace_scope = format!(
        " AND resource_members.resource_id IN \
         (SELECT namespace.id FROM namespace \
         WHERE namespace.is_active IS true AND namespace.name IN ({scoped_names}))"
    );

    let mut roles = Vec::new();
    let direct_scope = format!(" AND resource_members.entity_id = '{}'", user_id);
    let direct = scoped_members(transaction, "user", &direct_scope, &namespace_scope).await?;
    append_roles(transaction, &mut roles, "user", direct).await?;

    for entity_type in resolvers.types() {
        let members = scoped_members(transaction, entity_type, "", &namespace_scope).await?;
        if members.is_empty() {
            continue;
        }
        let matched: HashSet<_> = resolvers
            .match_bindings_on(
                &mut &mut *transaction,
                redis,
                user_id,
                entity_type,
                &distinct_entity_ids(&members),
                ResolutionPurpose::ResourceAccess,
            )
            .await?
            .into_iter()
            .collect();
        let members = keep_matched_entity_members(members, &matched);
        append_roles(transaction, &mut roles, entity_type, members).await?;
    }
    Ok(roles)
}

async fn scoped_members(
    transaction: &mut MysqlTransactionService,
    entity_type: &str,
    user_filter: &str,
    namespace_scope: &str,
) -> MysqlResult<Vec<EntityMemberRow>> {
    let sql = entity_members_statement().replacen(
        " = ?",
        &format!(" = {}{user_filter}", quote_sql_literal(entity_type)),
        1,
    );
    transaction
        .fetch_all(format!("{sql}{namespace_scope}"), ())
        .await
}

async fn append_roles(
    transaction: &mut MysqlTransactionService,
    roles: &mut Vec<GroupRoleEntry>,
    entity_type: &str,
    members: Vec<EntityMemberRow>,
) -> MysqlResult<()> {
    if members.is_empty() {
        return Ok(());
    }
    let ids = members
        .iter()
        .map(|member| member.resource_id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {NAMESPACE_COLUMNS} FROM namespace \
         WHERE namespace.id IN ({ids}) AND namespace.is_active = 1"
    );
    let namespaces: Vec<super::NamespaceRow> = transaction.fetch_all(sql, ()).await?;
    super::append_member_roles(roles, members, namespaces, entity_type, None);
    Ok(())
}
