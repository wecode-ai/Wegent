// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The literal search endpoint must take precedence over the group-name route.

use super::*;

#[brz_http_server::get("/api/groups/search")]
async fn search_groups(
    #[inject(state)] state: &AppState,
    #[auth] current_user: SessionUser,
    q: Option<String>,
    page: Option<String>,
    limit: Option<String>,
    include_organization: Option<String>,
) -> Result<GroupListResponse, FastApiError> {
    let (page, limit) = parse_paging(page.as_deref(), limit.as_deref().or(Some("20")))?;
    let q = q.unwrap_or_default();
    if q.chars().count() > 100 {
        return Err(validation_error(
            "q",
            "string_too_long",
            "String should have at most 100 characters",
            q,
        ));
    }
    let organizations = include_organizations(include_organization.as_deref())?;
    let roles = user_group_roles(
        state,
        i64::from(current_user.id),
        organizations && current_user.role == "admin",
    )
    .await?;
    search_page(
        &state.mysql,
        roles,
        &q,
        organizations,
        (page - 1).saturating_mul(limit),
        limit,
    )
    .await
    .map_err(internal)
}

fn include_organizations(raw: Option<&str>) -> Result<bool, FastApiError> {
    let Some(value) = raw else { return Ok(false) };
    match value.to_ascii_lowercase().as_str() {
        "1" | "true" | "t" | "yes" | "y" | "on" => Ok(true),
        "0" | "false" | "f" | "no" | "n" | "off" => Ok(false),
        _ => Err(validation_error(
            "include_organization",
            "bool_parsing",
            "Input should be a valid boolean, unable to interpret input",
            value,
        )),
    }
}

async fn search_page(
    mysql: &impl Mysql,
    roles: Vec<(String, String)>,
    q: &str,
    organizations: bool,
    skip: i64,
    limit: i64,
) -> MysqlResult<GroupListResponse> {
    if roles.is_empty() {
        return Ok(GroupListResponse {
            total: 0,
            items: vec![],
        });
    }
    let levels = if organizations {
        "'group', 'organization'"
    } else {
        "'group'"
    };
    let mut filter = format!(
        "namespace.is_active IS true AND namespace.level IN ({levels}) AND namespace.name IN ({})",
        placeholders(roles.len())
    );
    let mut args = roles
        .iter()
        .map(|(name, _)| name.clone())
        .collect::<Vec<_>>();
    if !q.is_empty() {
        filter.push_str(" AND (lower(namespace.name) LIKE lower(?) OR lower(namespace.display_name) LIKE lower(?))");
        args.extend([format!("%{q}%"), format!("%{q}%")]);
    }
    let total: CountRow = mysql
        .fetch_one(
            format!("SELECT count(*) AS count_1 FROM namespace WHERE {filter}"),
            args.clone(),
        )
        .await?;
    let total = total.count_1;
    if skip >= total {
        return Ok(GroupListResponse {
            total,
            items: vec![],
        });
    }
    let sql = format!(
        "SELECT {NAMESPACE_COLUMNS} FROM namespace WHERE {filter} ORDER BY namespace.created_at DESC LIMIT {skip}, {limit}"
    );
    let rows: Vec<NamespaceFullRow> = mysql.fetch_all(sql, args).await?;
    let counts = approved_counts(mysql, &rows).await?;
    let roles: HashMap<_, _> = roles.into_iter().collect();
    let items = rows
        .into_iter()
        .map(|row| {
            let count = counts.get(&row.namespace_id).copied().unwrap_or_default();
            let role = roles.get(&row.namespace_name).cloned();
            row.into_item(role, count)
        })
        .collect();
    Ok(GroupListResponse { total, items })
}

async fn approved_counts(
    mysql: &impl Mysql,
    rows: &[NamespaceFullRow],
) -> MysqlResult<HashMap<i64, i64>> {
    if rows.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = rows.iter().map(|row| row.namespace_id).collect::<Vec<_>>();
    let sql = format!(
        "SELECT resource_id, count(*) FROM resource_members \
         WHERE resource_type = 'Namespace' AND status = 'approved' \
         AND resource_id IN ({}) GROUP BY resource_id",
        placeholders(ids.len())
    );
    let counts: Vec<(i64, i64)> = mysql.fetch_all(sql, ids).await?;
    Ok(counts.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};

    #[test]
    fn search_is_registered_as_a_literal_get() {
        let mut routes =
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)());
        assert!(
            routes.any(|route| route.path == "/api/groups/search" && route.methods & (1 << 1) != 0)
        );
        assert!(!include_organizations(None).unwrap());
        assert!(include_organizations(Some("TRUE")).unwrap());
        assert!(include_organizations(Some("other")).is_err());
    }

    #[tokio::test]
    async fn search_filters_accessible_namespaces_and_counts_only_approved_members() {
        let db = MysqlRows::start(|sql| {
            if sql.contains("FROM resource_members") {
                assert!(sql.contains("status = 'approved'"));
                return vec![("resource_id", I64(7)), ("count", I64(3))];
            }
            assert!(sql.contains("namespace.level IN ('group') AND namespace.name IN (?)"));
            assert!(sql.contains("lower(namespace.display_name) LIKE lower(?)"));
            if sql.starts_with("SELECT count(*)") {
                return vec![("count_1", I64(1))];
            }
            vec![
                ("namespace_id", I64(7)),
                ("namespace_name", Text("a".into())),
                ("namespace_display_name", Text("Example".into())),
                ("namespace_owner_user_id", I64(8)),
                ("namespace_visibility", Text("internal".into())),
                ("namespace_description", Text(String::new())),
                ("namespace_level", Text("group".into())),
                ("namespace_is_active", I8(1)),
                ("namespace_created_at", DateTime),
                ("namespace_updated_at", DateTime),
            ]
        })
        .await;
        let empty = search_page(&db.mysql, vec![], "", true, 0, 20)
            .await
            .unwrap();
        assert_eq!(empty.total, 0);
        assert!(db.queries().is_empty());
        let groups = search_page(
            &db.mysql,
            vec![("a".into(), "Owner".into())],
            "Ex",
            false,
            0,
            20,
        )
        .await
        .unwrap();
        assert_eq!(groups.total, 1);
        assert_eq!(groups.items[0].member_count, 3);
        assert_eq!(groups.items[0].my_role.as_deref(), Some("Owner"));
        assert_eq!(db.queries().len(), 3);
    }
}
