// SPDX-License-Identifier: Apache-2.0

//! Queue discovery checks only namespaces with an actual model candidate.
//! An active public model still passes through the separate whitelist check.
use super::{
    EntityResolvers, KindRow, ModelResolutionError, Mysql, MysqlResult, MysqlService, Redis,
    Visibility, find_visible_model, model_binding::follow_model_bindings, named_kind_rows,
    named_kind_rows_statement, quote_sql_literal,
};
use brz_collections::BrzHashSet;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub async fn resolve_scan_model<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    name: &str,
) -> Result<Option<KindRow>, ModelResolutionError> {
    follow_model_bindings(name, |name| async move {
        find_visible_model(
            mysql,
            resolvers,
            redis,
            user_id,
            &name,
            Visibility::Queue,
            None,
        )
        .await
    })
    .await
}

pub(super) async fn user_name(mysql: &impl Mysql, user: i64) -> MysqlResult<Option<String>> {
    let sql =
        wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY.replacen('?', &user.to_string(), 1);
    let row: Option<wegent_identity::auth::UserRow> = mysql.fetch_optional(sql, ()).await?;
    Ok(row.map(|u| u.user_name))
}

async fn candidates(
    mysql: &impl Mysql,
    name: &str,
    pending: &[String],
) -> MysqlResult<Vec<(Arc<KindRow>, String)>> {
    let sql = named_kind_rows_statement(pending, "kinds.kind = 'Model'");
    let rows = named_kind_rows(mysql, &sql, Vec::new()).await?;
    let ids = rows
        .iter()
        .filter(|r| r.kind.user_id != 0)
        .map(|r| r.kind.id)
        .collect::<BrzHashSet<_>>();
    let references: Vec<(i64, String)> = if ids.is_empty() {
        Vec::new()
    } else {
        let ids = ids
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        mysql.fetch_all(format!(
            "SELECT resource_members.resource_id AS resource_members_resource_id, namespace.name AS namespace_name \
             FROM resource_members INNER JOIN namespace ON resource_members.entity_id = CAST(namespace.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             WHERE resource_members.resource_type = 'Model' AND resource_members.resource_id IN ({ids}) \
             AND resource_members.entity_type = 'namespace' AND resource_members.status = 'approved' \
             AND namespace.is_active IS true"
        ), ()).await?
    };
    let mut grants: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    for (id, ns) in references {
        grants.entry(id).or_default().push(ns);
    }
    let mut native = Vec::new();
    let mut shared = Vec::new();
    for row in rows.into_iter().filter(|row| row.requested_name == name) {
        let kind = Arc::new(row.kind);
        for ns in grants.remove(&kind.id).into_iter().flatten() {
            shared.push((kind.clone(), ns));
        }
        if kind.namespace != "default" {
            let ns = kind.namespace.clone();
            native.push((kind, ns));
        }
    }
    shared.sort_by(|(a, x), (b, y)| (x, a.id).cmp(&(y, b.id)));
    native.extend(shared);
    Ok(native)
}

/// Select a native or shared Model after authorizing only matching namespaces.
pub async fn group_model<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user: i64,
    name: &str,
    pending: &[String],
) -> MysqlResult<Option<KindRow>> {
    let rows = candidates(mysql, name, pending).await?;
    if rows.is_empty() {
        return Ok(None);
    }
    let names = rows
        .iter()
        .map(|(_, ns)| ns)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(|ns| quote_sql_literal(ns))
        .collect::<Vec<_>>()
        .join(", ");
    let active: Vec<(String,)> = mysql.fetch_all(format!(
        "SELECT namespace.name AS namespace_name FROM namespace WHERE namespace.name IN ({names}) AND namespace.is_active IS true"
    ), ()).await?;
    let mut active = active.into_iter().map(|(n,)| n).collect::<Vec<_>>();
    active.sort();
    let allowed = authorized_model_namespaces(mysql, resolvers, redis, user, &active).await?;
    Ok(rows
        .into_iter()
        .find(|(_, ns)| allowed.contains(ns))
        .map(|(row, _)| Arc::unwrap_or_clone(row)))
}

pub(super) async fn authorized_model_namespaces<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user: i64,
    active: &[String],
) -> MysqlResult<BTreeSet<String>> {
    let roles = wegent_access::permissions::effective_roles_for_names(
        mysql,
        &resolvers.for_execution(),
        redis,
        user,
        active,
        true,
    )
    .await?;
    Ok(roles
        .into_iter()
        .filter(|(_, role)| {
            wegent_access::group_membership::has_permission(role, "RestrictedAnalyst")
        })
        .map(|(n, _)| n)
        .collect())
}

/// Resolve a model with the authenticated User already loaded in this session.
pub async fn resolve_session_model<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    user_name: &str,
    name: &str,
) -> MysqlResult<Option<KindRow>> {
    find_visible_model(
        mysql,
        resolvers,
        redis,
        user_id,
        name,
        Visibility::Session(user_name),
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn no_candidates_skip_group_reads_and_whitelist_uses_labeled_user() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        assert!(
            candidates(&mysql, "demo", &["demo".into()])
                .await
                .unwrap()
                .is_empty()
        );
        assert!(user_name(&mysql, 7).await.unwrap().is_none());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 2);
        assert!(
            queries[0]
                .sql
                .contains("kinds.kind = 'Model' ORDER BY kinds.id")
        );
        assert!(
            queries[1]
                .sql
                .contains("users.user_name AS users_user_name")
        );
        assert!(queries[1].sql.ends_with("WHERE users.id = 7"));
    }
}
