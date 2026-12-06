// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The group-member reads behind `group_permission.get_effective_role_in_group`
//! (`get_namespace_id_by_name` and `get_group_member`), on the pooled service
//! and on a caller-owned request handle.

use std::collections::{HashMap, HashSet};

use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use wegent_access::group_membership::{DirectoryMembership, ErpContext};

use super::{highest_role, quote_literal, reporter_or_above};

#[derive(FromMysqlRow)]
struct GroupRoleCandidate {
    group_name: String,
    entity_id: String,
    direct: i64,
    role: String,
}

/// Resolve Reporter grants for candidate groups through the same sources as
/// the single-group skill check, reading the groups and their ancestors together.
pub(super) async fn has_reporter_in_groups<M: Mysql, R: brz_redis::Redis>(
    mysql: &M,
    erp: &ErpContext<'_, R>,
    user_id: i32,
    groups: &HashSet<String>,
) -> MysqlResult<bool> {
    if groups.is_empty() {
        return Ok(false);
    }
    let mut scope = HashSet::new();
    for group in groups {
        for name in group_and_ancestors(group) {
            if !scope.insert(name) {
                break;
            }
        }
    }
    let scope: Vec<_> = scope.into_iter().collect();
    let mut members = Vec::new();
    let entity_type = erp.erp.entity_type().unwrap_or("");
    // Keep each prepared statement below MySQL's placeholder limit even when
    // a Skill has many group bindings and ancestors.
    for batch in scope.chunks(500) {
        let mut arguments: Vec<_> = batch.iter().flat_map(|&name| [name, name]).collect();
        let user_id = user_id.to_string();
        arguments.extend([user_id.as_str(), entity_type]);
        let rows: Vec<GroupRoleCandidate> = mysql
            .fetch_all(group_role_candidates_statement(batch.len()), arguments)
            .await?;
        members.extend(rows);
    }
    if has_reporter_without_directory(groups, &members) {
        return Ok(true);
    }
    let matched = matched_group_departments(erp, user_id, &members).await?;
    let mut candidates: HashMap<String, Vec<String>> = HashMap::new();
    for member in members {
        if member.direct != 0 || matched.contains(&member.entity_id) {
            candidates
                .entry(member.group_name)
                .or_default()
                .push(member.role);
        }
    }
    let roles: HashMap<_, _> = candidates
        .into_iter()
        .filter_map(|(name, roles)| highest_role(&roles).map(|role| (name, role)))
        .collect();
    Ok(groups.iter().any(|group| {
        group_and_ancestors(group)
            .find_map(|name| roles.get(name))
            .is_some_and(|role| reporter_or_above(role))
    }))
}

fn group_role_candidates_statement(count: usize) -> String {
    // Bind each comparison against the indexed column so MySQL uses its
    // collation. Return the input spelling for the Rust ancestor lookup.
    let lookups =
        vec!["SELECT ? AS group_name, id FROM namespace WHERE name = ? AND is_active = 1"; count]
            .join(" UNION ALL ");
    format!(
        "SELECT requested.group_name, rm.entity_id, rm.`role` AS role, \
         CAST(rm.entity_type = 'user' AS SIGNED) AS direct \
         FROM ({lookups}) AS requested \
         JOIN resource_members rm ON rm.resource_id = requested.id \
         WHERE rm.resource_type = 'Namespace' AND rm.status = 'approved' \
         AND ((rm.entity_type = 'user' AND rm.entity_id = ?) \
              OR (rm.entity_type NOT IN ('', 'user', 'namespace') \
                  AND BINARY rm.entity_type = BINARY ? AND LENGTH(rm.entity_id) > 0 \
                  AND LENGTH(rm.`role`) > 0))"
    )
}

fn has_reporter_without_directory(
    groups: &HashSet<String>,
    members: &[GroupRoleCandidate],
) -> bool {
    let mut direct_roles = HashMap::new();
    let mut directory_groups = HashSet::new();
    for member in members {
        if member.direct != 0 {
            direct_roles.insert(member.group_name.as_str(), member.role.as_str());
        } else {
            directory_groups.insert(member.group_name.as_str());
        }
    }
    groups.iter().any(|group| {
        group_and_ancestors(group)
            .find_map(|name| {
                let direct_role = direct_roles.get(name).copied();
                // A qualifying direct role cannot be lowered. An unresolved
                // department role could override inheritance at this level.
                if direct_role.is_some_and(reporter_or_above) {
                    Some(true)
                } else if direct_role.is_some() || directory_groups.contains(name) {
                    Some(false)
                } else {
                    None
                }
            })
            .unwrap_or(false)
    })
}

fn group_and_ancestors(group: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(group), |name| {
        name.rsplit_once('/').map(|(parent, _)| parent)
    })
}

async fn matched_group_departments<R: brz_redis::Redis>(
    erp: &ErpContext<'_, R>,
    user_id: i32,
    members: &[GroupRoleCandidate],
) -> MysqlResult<HashSet<String>> {
    let departments: HashSet<_> = members
        .iter()
        .filter(|member| member.direct == 0)
        .map(|member| member.entity_id.clone())
        .collect();
    if departments.is_empty() {
        return Ok(HashSet::new());
    }
    let Some(ssn) = erp.erp.resolve_employee_id(erp.redis, user_id).await? else {
        return Ok(HashSet::new());
    };
    let departments = departments.into_iter().collect::<Vec<_>>();
    Ok(
        DirectoryMembership::matched_departments(erp, i64::from(user_id), &ssn, &departments)
            .await
            .into_iter()
            .collect(),
    )
}

/// `namespace` full projection constant (`db.query(Namespace)`).
const NAMESPACE_COLUMNS: &str = "namespace.id AS namespace_id, \
     namespace.name AS namespace_name, namespace.display_name AS namespace_display_name, \
     namespace.owner_user_id AS namespace_owner_user_id, \
     namespace.visibility AS namespace_visibility, \
     namespace.description AS namespace_description, \
     namespace.level AS namespace_level, namespace.is_active AS namespace_is_active, \
     namespace.created_at AS namespace_created_at, \
     namespace.updated_at AS namespace_updated_at";

/// `get_namespace_id_by_name` (full `Namespace` projection, `LIMIT 1`).
pub(super) async fn namespace_id_by_name<M>(mysql: &M, group_name: &str) -> MysqlResult<Option<i64>>
where
    M: Mysql,
{
    #[derive(Debug, FromMysqlRow)]
    struct Row {
        namespace_id: i64,
    }
    let row: Option<Row> = mysql
        .fetch_optional(
            &format!(
                "SELECT {NAMESPACE_COLUMNS} \
                 FROM namespace \
                 WHERE namespace.name = {} AND namespace.is_active = 1 \
                 LIMIT 1",
                quote_literal(group_name)
            ),
            (),
        )
        .await?;
    Ok(row.map(|row| row.namespace_id))
}

/// `get_group_member` (full `ResourceMember` projection, `LIMIT 1`). Shared
/// with the task-skills group-member cache fallback.
pub(crate) async fn direct_member_role<M>(
    mysql: &M,
    user_id: i32,
    group_name: &str,
) -> MysqlResult<Option<String>>
where
    M: Mysql,
{
    let Some(namespace_id) = namespace_id_by_name(mysql, group_name).await? else {
        return Ok(None);
    };
    #[derive(Debug, FromMysqlRow)]
    struct Row {
        #[mysql(rename = "resource_members_role")]
        role: Option<String>,
    }
    let row: Option<Row> = mysql
        .fetch_optional(
            &format!(
                "SELECT {} \
                 FROM resource_members \
                 WHERE resource_members.resource_type = 'Namespace' \
                 AND resource_members.resource_id = {namespace_id} \
                 AND resource_members.entity_type = 'user' \
                 AND resource_members.entity_id = '{}' \
                 AND resource_members.status = 'approved' \
                 LIMIT 1",
                wegent_access::group_queries::MEMBER_COLUMNS,
                user_id
            ),
            (),
        )
        .await?;
    Ok(row.and_then(|row| row.role))
}

/// [`direct_member_role`] on the caller's request SQL handle: the namespace id
/// and the member row both run on `sql`, so the group membership read keeps
/// the source's transaction membership.
pub(crate) async fn direct_member_role_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    user_id: i32,
    group_name: &str,
) -> MysqlResult<Option<String>> {
    let Some(namespace_id) = namespace_id_by_name_on(sql, group_name).await? else {
        return Ok(None);
    };
    let row = sql
        .fetch_optional_row(
            crate::request_sql::RouteKey::None,
            &format!(
                "SELECT {} \
                 FROM resource_members \
                 WHERE resource_members.resource_type = 'Namespace' \
                 AND resource_members.resource_id = {namespace_id} \
                 AND resource_members.entity_type = 'user' \
                 AND resource_members.entity_id = '{}' \
                 AND resource_members.status = 'approved' \
                 LIMIT 1",
                wegent_access::group_queries::MEMBER_COLUMNS,
                user_id
            ),
            Vec::new(),
        )
        .await?;
    match row {
        Some(row) => Ok(row.get::<String>("resource_members_role")?),
        None => Ok(None),
    }
}

/// [`namespace_id_by_name`] on the caller's request SQL handle.
pub(super) async fn namespace_id_by_name_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    group_name: &str,
) -> MysqlResult<Option<i64>> {
    let row = sql
        .fetch_optional_row(
            crate::request_sql::RouteKey::None,
            &format!(
                "SELECT {NAMESPACE_COLUMNS} \
                 FROM namespace \
                 WHERE namespace.name = {} AND namespace.is_active = 1 \
                 LIMIT 1",
                quote_literal(group_name)
            ),
            Vec::new(),
        )
        .await?;
    match row {
        Some(row) => Ok(Some(row.get_required::<i64>("namespace_id")?)),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::erp_provider::ErpProvider;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
    use wegent_directory::erp_types::EmployeeInfo;

    struct Directory {
        unavailable: bool,
    }

    #[async_trait::async_trait]
    impl ErpProvider for Directory {
        async fn employee_id(&self, _: i64) -> MysqlResult<Option<String>> {
            if self.unavailable {
                return Err(brz_mysql::MysqlError::InvalidQuery {
                    reason: "directory unavailable".to_owned(),
                });
            }
            Ok(Some("employee".to_owned()))
        }

        async fn membership_with_cache(
            &self,
            _: Option<&brz_redis::RedisService>,
            _: i32,
            _: &str,
            departments: &[String],
        ) -> Vec<String> {
            departments.to_vec()
        }

        async fn search_employee(&self, _: &str) -> Option<EmployeeInfo> {
            None
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable loopback MySQL 8; run by the backend Rust CI job"]
    async fn batched_skill_grants_use_the_namespace_column_collation() {
        use brz_mysql::MysqlService;
        use std::time::{SystemTime, UNIX_EPOCH};
        use wegent_directory::erp_provider::NoopErpProvider;

        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .expect("set the disposable MySQL address")
            .parse()
            .unwrap();
        assert!(address.ip().is_loopback());
        let url = |db: &str| format!("mysql://root@{address}/{db}?ssl-mode=disabled");
        let admin = MysqlService::connect(&url("mysql")).await.unwrap();
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let database = format!("skill_grants_{suffix}");
        admin
            .execute(format!("CREATE DATABASE `{database}`"), ())
            .await
            .unwrap();
        let mysql = MysqlService::connect(&url(&database)).await.unwrap();
        let result: MysqlResult<_> = async {
            mysql.execute(
                "CREATE TABLE namespace (id INT PRIMARY KEY, name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL UNIQUE, is_active BOOL)",
                (),
            ).await?;
            mysql.execute(
                "CREATE TABLE resource_members (resource_id INT, resource_type VARCHAR(20), entity_type VARCHAR(20), entity_id VARCHAR(20), role VARCHAR(20), status VARCHAR(20))",
                (),
            ).await?;
            mysql.execute(
                "INSERT INTO namespace VALUES (1,'reporting',1),(2,'reporting/weekly',1)",
                (),
            ).await?;
            mysql.execute(
                "INSERT INTO resource_members VALUES (1,'Namespace','user','17','Reporter','approved'),(2,'Namespace','user','18','RestrictedAnalyst','approved'),(1,'Namespace','user','18','Reporter','approved')",
                (),
            ).await?;
            let erp: ErpContext<'_> = ErpContext { erp: &NoopErpProvider, redis: None };
            let groups = HashSet::from(["REPORTING/Weekly".to_owned(), "unrelated".to_owned()]);
            let unicode = has_reporter_in_groups(&mysql, &erp, 17, &groups).await?;
            mysql.execute(
                "ALTER TABLE namespace MODIFY name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL",
                (),
            ).await?;
            let preview = has_reporter_in_groups(&mysql, &erp, 17, &groups).await?;
            let restricted = has_reporter_in_groups(&mysql, &erp, 18, &groups).await?;
            Ok((unicode, preview, restricted))
        }.await;
        drop(mysql);
        admin
            .execute(format!("DROP DATABASE `{database}`"), ())
            .await
            .unwrap();
        assert_eq!(result.unwrap(), (true, true, false));
    }

    #[tokio::test]
    async fn a_direct_reporter_grant_survives_an_ancestor_directory_outage() {
        let fixture = MysqlRows::start_results(|_| {
            let row = |group: &str, entity: &str, direct| {
                vec![
                    ("group_name", Value::Text(group.to_owned())),
                    ("entity_id", Value::Text(entity.to_owned())),
                    ("direct", Value::I64(direct)),
                    ("role", Value::Text("Reporter".to_owned())),
                ]
            };
            let direct = row("reporting/weekly", "17", 1);
            let department = row("reporting", "department", 0);
            (direct.clone(), vec![direct, department])
        })
        .await;
        let unavailable = ErpContext {
            erp: &Directory { unavailable: true },
            redis: None,
        };
        let weekly = HashSet::from(["reporting/weekly".to_owned()]);
        let monthly = HashSet::from(["reporting/monthly".to_owned()]);

        assert!(
            has_reporter_in_groups(&fixture.mysql, &unavailable, 17, &weekly)
                .await
                .unwrap()
        );
        assert!(
            has_reporter_in_groups(&fixture.mysql, &unavailable, 17, &monthly)
                .await
                .is_err()
        );
        let available = ErpContext {
            erp: &Directory { unavailable: false },
            redis: None,
        };
        assert!(
            has_reporter_in_groups(&fixture.mysql, &available, 17, &monthly)
                .await
                .unwrap()
        );
    }
}
