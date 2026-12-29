// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Creation needs to select the namespace before writing shellRef.
use super::{FastApiError, TeamsState, bad, db};
use wegent_access::permissions::effective_roles_for_names;
use wegent_resource_store::{
    kind_rows::{named_kind_rows, named_kind_rows_statement},
    shell_resolution::{group_shell, personal_shell, public_shell, referenced_shell},
};

async fn group_scope(
    state: &TeamsState,
    user: i64,
    name: &str,
) -> Result<Option<String>, FastApiError> {
    let sql = named_kind_rows_statement(&[name.into()], "kinds.kind = 'Shell'");
    let rows = named_kind_rows(&state.mysql, &sql, vec![])
        .await
        .map_err(db)?;
    let sources: brz_collections::BrzHashSet<_> = rows
        .iter()
        .filter(|r| r.kind.user_id != 0)
        .map(|r| r.kind.id)
        .collect();
    let mut scopes: Vec<_> = rows
        .iter()
        .filter(|r| r.kind.namespace != "default")
        .map(|r| r.kind.namespace.clone())
        .collect();
    if !sources.is_empty() {
        let query = format!(
            "SELECT resource_members.resource_id AS resource_members_resource_id, namespace.name AS namespace_name \
             FROM resource_members INNER JOIN namespace ON resource_members.entity_id = CAST(namespace.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             WHERE resource_members.resource_type = 'Shell' AND resource_members.resource_id IN ({}) \
             AND resource_members.entity_type = 'namespace' AND resource_members.status = 'approved' AND namespace.is_active IS true",
            sources
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        );
        let grants: Vec<(i64, String)> = state.mysql.fetch_all(query, ()).await.map_err(db)?;
        scopes.extend(
            grants
                .into_iter()
                .filter(|(id, _)| rows.iter().any(|r| r.kind.id == *id && r.kind.name == name))
                .map(|(_, ns)| ns),
        );
    }
    if scopes.is_empty() {
        return Ok(None);
    }
    scopes.sort();
    scopes.dedup();
    let query = format!(
        "SELECT namespace.name AS namespace_name FROM namespace \
         WHERE namespace.name IN ({}) AND namespace.is_active IS true",
        crate::sql_support::placeholders(scopes.len())
    );
    let active: Vec<(String,)> = state.mysql.fetch_all(query, scopes).await.map_err(db)?;
    let mut names: Vec<_> = active.into_iter().map(|(name,)| name).collect();
    names.sort();
    let roles = effective_roles_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user,
        &names,
        true,
    )
    .await
    .map_err(db)?;
    Ok(names.into_iter().find(|ns| {
        roles.iter().any(|(n, role)| {
            n == ns && wegent_access::group_membership::has_permission(role, "RestrictedAnalyst")
        })
    }))
}

pub(in crate::bots) async fn shell_scope(
    state: &TeamsState,
    user: i64,
    name: &str,
) -> Result<String, FastApiError> {
    let mysql = &state.mysql;
    if personal_shell(mysql, name, user, "default")
        .await
        .map_err(db)?
        .is_some()
        || referenced_shell(mysql, name, user, "default")
            .await
            .map_err(db)?
            .is_some()
    {
        return Ok("default".into());
    }
    if let Some(scope) = group_scope(state, user, name).await?
        && (group_shell(mysql, name, &scope)
            .await
            .map_err(db)?
            .is_some()
            || referenced_shell(mysql, name, user, &scope)
                .await
                .map_err(db)?
                .is_some())
    {
        return Ok(scope);
    }
    if public_shell(mysql, name).await.map_err(db)?.is_some() {
        return Ok("default".into());
    }
    Err(bad(format!(
        "Shell '{name}' not found in user shells, group shells, or public shells"
    )))
}
