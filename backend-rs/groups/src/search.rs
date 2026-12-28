// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The literal search endpoint must take precedence over the group-name route.

use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
enum SearchScope {
    Groups,
    Memberships,
    AdminOrganizations,
}

impl SearchScope {
    fn new(include_organization: bool, role: &str) -> Self {
        match (include_organization, role) {
            (false, _) => Self::Groups,
            (true, "admin") => Self::AdminOrganizations,
            (true, _) => Self::Memberships,
        }
    }
}

#[brz_http_server::get("/api/groups/search")]
#[allow(clippy::too_many_arguments)]
async fn search_groups(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[auth] current_user: SessionUser,
    q: Option<String>,
    page: Option<String>,
    limit: Option<String>,
    include_organization: Option<String>,
    include_member_counts: Option<String>,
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
    let organizations = search_flag(
        "include_organization",
        include_organization.as_deref(),
        false,
    )?;
    let counts = search_flag(
        "include_member_counts",
        include_member_counts.as_deref(),
        true,
    )?;
    // Apply admin organization visibility in the paged query, without loading all names.
    let roles = user_group_roles(
        mysql,
        redis.as_ref(),
        resolvers,
        erp.as_ref(),
        i64::from(current_user.id),
        false,
    )
    .await?;
    search_page(
        mysql,
        roles,
        &q,
        SearchScope::new(organizations, &current_user.role),
        counts,
        (page - 1).saturating_mul(limit),
        limit,
    )
    .await
    .map_err(internal)
}

fn search_flag(field: &str, raw: Option<&str>, default: bool) -> Result<bool, FastApiError> {
    let Some(value) = raw else { return Ok(default) };
    match value.to_ascii_lowercase().as_str() {
        "1" | "true" | "t" | "yes" | "y" | "on" => Ok(true),
        "0" | "false" | "f" | "no" | "n" | "off" => Ok(false),
        _ => Err(validation_error(
            field,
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
    scope: SearchScope,
    include_member_counts: bool,
    skip: i64,
    limit: i64,
) -> MysqlResult<GroupListResponse> {
    let admin_orgs = scope == SearchScope::AdminOrganizations;
    if roles.is_empty() && !admin_orgs {
        return Ok(GroupListResponse {
            total: 0,
            items: vec![],
        });
    }
    let levels = if scope == SearchScope::Groups {
        "'group'"
    } else {
        "'group', 'organization'"
    };
    let visibility = match (admin_orgs, roles.len()) {
        (true, 0) => "namespace.level = 'organization'".to_owned(),
        (true, n) => format!(
            "(namespace.level = 'organization' OR namespace.name IN ({}))",
            placeholders(n)
        ),
        (false, n) => format!("namespace.name IN ({})", placeholders(n)),
    };
    let mut filter =
        format!("namespace.is_active IS true AND namespace.level IN ({levels}) AND {visibility}");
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
    let counts = if include_member_counts {
        approved_counts(mysql, &rows).await?
    } else {
        HashMap::new()
    };
    let roles: HashMap<_, _> = roles.into_iter().collect();
    let items = rows
        .into_iter()
        .map(|row| {
            let count = counts.get(&row.namespace_id).copied().unwrap_or_default();
            let role = if admin_orgs && row.namespace_level.as_deref() == Some("organization") {
                Some("Owner".to_owned())
            } else {
                roles.get(&row.namespace_name).cloned()
            };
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
        assert!(!search_flag("include_organization", None, false).unwrap());
        assert!(search_flag("include_organization", Some("TRUE"), false).unwrap());
        assert!(search_flag("include_organization", Some("other"), false).is_err());
        assert!(search_flag("include_member_counts", None, true).unwrap());
        assert!(!search_flag("include_member_counts", Some("false"), true).unwrap());
    }

    #[tokio::test]
    async fn search_filters_accessible_namespaces_and_counts_only_approved_members() {
        let db = MysqlRows::start(|sql| {
            if sql.contains("FROM resource_members") {
                assert!(sql.contains("status = 'approved'"));
                return vec![("resource_id", I64(7)), ("count", I64(3))];
            }
            let admin = sql.contains("namespace.level = 'organization'");
            let has_groups = sql.contains("namespace.name IN");
            if admin && has_groups {
                assert!(sql.contains(
                    "AND (namespace.level = 'organization' OR namespace.name IN (?)) AND (lower("
                ));
            } else if admin {
                assert!(sql.contains("AND namespace.level = 'organization' AND (lower("));
            } else {
                assert!(sql.contains("namespace.level IN ('group') AND namespace.name IN (?)"));
            }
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
                (
                    "namespace_level",
                    Text(
                        if admin && !has_groups {
                            "organization"
                        } else {
                            "group"
                        }
                        .into(),
                    ),
                ),
                ("namespace_is_active", I8(1)),
                ("namespace_created_at", DateTime),
                ("namespace_updated_at", DateTime),
            ]
        })
        .await;
        let empty = search_page(
            &db.mysql,
            vec![],
            "",
            SearchScope::new(true, "user"),
            true,
            0,
            20,
        )
        .await
        .unwrap();
        assert_eq!(empty.total, 0);
        assert!(db.queries().is_empty());
        let groups = search_page(
            &db.mysql,
            vec![("a".into(), "Owner".into())],
            "Ex",
            SearchScope::new(false, "admin"),
            true,
            0,
            20,
        )
        .await
        .unwrap();
        assert_eq!(groups.total, 1);
        assert_eq!(groups.items[0].member_count, 3);
        assert_eq!(groups.items[0].my_role.as_deref(), Some("Owner"));
        assert_eq!(db.queries().len(), 3);
        let uncounted = search_page(
            &db.mysql,
            vec![],
            "Ex",
            SearchScope::new(true, "admin"),
            false,
            0,
            20,
        )
        .await
        .unwrap();
        assert_eq!(uncounted.items[0].member_count, 0);
        assert_eq!(uncounted.items[0].my_role.as_deref(), Some("Owner"));
        assert_eq!(db.queries().len(), 5);
        let mixed = search_page(
            &db.mysql,
            vec![("a".into(), "Reporter".into())],
            "Ex",
            SearchScope::new(true, "admin"),
            false,
            0,
            20,
        )
        .await
        .unwrap();
        assert_eq!(mixed.items[0].my_role.as_deref(), Some("Reporter"));
        assert_eq!(db.queries().len(), 7);
    }
}
