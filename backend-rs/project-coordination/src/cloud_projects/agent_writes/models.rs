// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve execution Models on the same session as the Team definition.
//! Group access is checked only for matching native or referenced candidates.
use super::*;
use std::collections::BTreeSet;
use wegent_execution_preparation::resolution::{
    model_named_personal_statement, model_named_public_statement,
};
use wegent_resource_store::kind_rows::{
    first_requested_row, named_kind_rows, named_kind_rows_statement,
    named_reference_match_statement, referenced_listing, referenced_user_listing_statement,
};

async fn group_model(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    names: &[String],
) -> MysqlResult<Option<KindRow>> {
    let statement = named_kind_rows_statement(names, "kinds.kind = 'Model'");
    let rows = named_kind_rows(mysql, &statement, vec![]).await?;
    let sources = rows
        .iter()
        .filter(|row| row.kind.user_id != 0)
        .map(|row| row.kind.id.to_string())
        .collect::<Vec<_>>();
    let mut references: Vec<(i64, String)> = if sources.is_empty() {
        Vec::new()
    } else {
        mysql.fetch_all(format!(
            "SELECT resource_members.resource_id AS resource_members_resource_id, namespace.name AS namespace_name \
             FROM resource_members INNER JOIN namespace ON resource_members.entity_id = CAST(namespace.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             WHERE resource_members.resource_type = 'Model' AND resource_members.resource_id IN ({}) \
             AND resource_members.entity_type = 'namespace' AND resource_members.status = 'approved' \
             AND namespace.is_active IS true",sources.join(", ")
        ),()).await?
    };
    references.sort_by(|(a_id, a), (b_id, b)| a.cmp(b).then(a_id.cmp(b_id)));
    let direct = rows
        .iter()
        .filter(|r| r.kind.namespace != "default")
        .map(|r| (r.kind.id, r.kind.namespace.as_str()));
    for (id, ns) in direct.chain(references.iter().map(|(id, ns)| (*id, ns.as_str()))) {
        if scope
            .state
            .team_group_roles
            .effective_role(i64::from(scope.user.id), ns)
            .await?
            .is_some()
        {
            return Ok(rows.into_iter().find(|r| r.kind.id == id).map(|r| r.kind));
        }
    }
    Ok(None)
}

async fn visible(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    name: &str,
) -> MysqlResult<Option<KindRow>> {
    let user = i64::from(scope.user.id);
    let names = &[name.to_owned()];
    let personal = model_named_personal_statement(names, user);
    if let Some(row) = first_requested_row(named_kind_rows(mysql, &personal, vec![]).await?, name) {
        return Ok(Some(row));
    }
    let listing = referenced_user_listing_statement("Model", user);
    let grants = referenced_listing(mysql, &listing, vec![]).await?;
    if !grants.is_empty() {
        let sources = grants.into_iter().map(|r| r.kind.id).collect::<Vec<_>>();
        let shared = named_reference_match_statement(names, &sources);
        if let Some(row) = first_requested_row(named_kind_rows(mysql, &shared, vec![]).await?, name)
        {
            return Ok(Some(row));
        }
    }
    if let Some(row) = group_model(mysql, scope, names).await? {
        return Ok(Some(row));
    }
    let public = model_named_public_statement(names);
    let row = first_requested_row(named_kind_rows(mysql, &public, vec![]).await?, name);
    Ok(row.filter(|m| {
        wegent_access::public_models::allowed_for_user_name(
            &brz_json::OpaqueJson::from(m.json.0.clone()),
            Some(&scope.user.user_name),
        )
    }))
}

pub(super) async fn resolve(
    mysql: &impl Mysql,
    scope: &Scope<'_>,
    model: &str,
) -> MysqlResult<Option<KindRow>> {
    let mut name = model.to_owned();
    let mut seen = BTreeSet::new();
    while seen.insert(name.clone()) {
        let Some(row) = visible(mysql, scope, &name).await? else {
            return Ok(None);
        };
        let Some(next) = wegent_resource_store::kind_rows::bind_model_pointer(&row) else {
            return Ok(Some(row));
        };
        name = next.to_owned();
    }
    Ok(None)
}
