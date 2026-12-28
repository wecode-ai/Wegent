// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError;
use crate::permissions::{EntityResolvers, ResolutionPurpose};
use brz_http_server::{AuthFailure, AuthRequest, Authenticator, StatusCode};
use brz_mysql::FromMysqlRow;
use brz_mysql::MysqlService;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

struct SitesDirectoryService;

impl Authenticator<SitesDirectoryService> for crate::auth::AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: AuthRequest<'a>,
    ) -> Result<SitesDirectoryService, AuthFailure> {
        static DIRECTORY_TOKEN: OnceLock<Option<String>> = OnceLock::new();
        let expected = DIRECTORY_TOKEN
            .get_or_init(|| crate::config::env_or_dotenv("SITES_DIRECTORY_TOKEN"))
            .as_deref()
            .filter(|token| !token.is_empty());
        let provided = request
            .header("authorization")
            .and_then(|value| value.strip_prefix(b"Bearer "));
        if expected
            .zip(provided)
            .is_some_and(|(expected, provided)| token_matches(expected.as_bytes(), provided))
        {
            Ok(SitesDirectoryService)
        } else {
            Err(AuthFailure::invalid_credentials("Bearer"))
        }
    }
}

fn token_matches(expected: &[u8], provided: &[u8]) -> bool {
    expected.len() == provided.len()
        && expected
            .iter()
            .zip(provided)
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Purpose {
    Select,
    Visit,
}

#[derive(Deserialize)]
struct Lookup {
    username: String,
    department_targets: Vec<Target>,
    purpose: Purpose,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    entity_type: String,
    entity_id: String,
    #[serde(default)]
    display_name: String,
}

#[derive(FromMysqlRow)]
struct Actor {
    id: i64,
}

#[derive(FromMysqlRow)]
struct Department {
    id: i64,
    name: String,
    display_name: Option<String>,
    owner_user_id: i64,
}

const ACTIVE_DEPARTMENT: &str = "is_active = true";

impl Department {
    fn label(&self) -> String {
        self.display_name
            .clone()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| self.name.clone())
    }
}

fn parse_ids(ids: &[Target]) -> Option<BTreeSet<i64>> {
    if ids.len() > 100 {
        return None;
    }
    let parsed: BTreeSet<i64> = ids
        .iter()
        .map(|target| {
            if target.entity_type != "namespace" {
                return None;
            }
            let id = &target.entity_id;
            let value = id.parse::<i64>().ok()?;
            (value > 0 && id == &value.to_string()).then_some(value)
        })
        .collect::<Option<_>>()?;
    (parsed.len() == ids.len()).then_some(parsed)
}

#[brz_http_server::post("/api/internal/sites/department-membership")]
async fn lookup(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(redis)] redis: &Option<brz_redis::RedisService>,
    #[auth] _service: SitesDirectoryService,
    body: Lookup,
) -> Result<Vec<Target>, FastApiError> {
    let (namespaces, external) = split_targets(
        body.department_targets,
        body.purpose,
        resolvers.contains("org_department"),
    )
    .ok_or_else(|| {
        FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites department targets")
    })?;
    let ids = parse_ids(&namespaces)
        .filter(|_| !body.username.is_empty() && body.username.len() <= 255)
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites directory lookup")
        })?;
    let actor: Option<Actor> = mysql
        .fetch_optional(
            "SELECT id FROM users WHERE user_name = ? AND is_active = true LIMIT 1",
            (body.username,),
        )
        .await
        .map_err(directory_error)?;
    let Some(actor) = actor else {
        return Ok(Vec::new());
    };
    let departments = load_departments(mysql, ids).await?;
    let matched = match body.purpose {
        Purpose::Select => selectable_departments(mysql, actor.id, departments).await?,
        Purpose::Visit => visit_departments(mysql, actor.id, departments).await?,
    };
    let mut result: Vec<_> = matched
        .into_iter()
        .map(|(entity_id, display_name)| Target {
            entity_type: "namespace".into(),
            entity_id,
            display_name,
        })
        .collect();
    if !external.is_empty() && (matches!(body.purpose, Purpose::Select) || result.is_empty()) {
        match body.purpose {
            Purpose::Select => result.extend(external),
            Purpose::Visit => {
                let ids: Vec<_> = external
                    .iter()
                    .map(|target| target.entity_id.clone())
                    .collect();
                let matched: BTreeSet<_> = resolvers
                    .match_bindings(
                        redis.as_ref(),
                        actor.id,
                        "org_department",
                        &ids,
                        ResolutionPurpose::ResourceAccess,
                    )
                    .await
                    .map_err(directory_error)?
                    .into_iter()
                    .collect();
                if let Some(mut target) = external
                    .into_iter()
                    .find(|target| matched.contains(&target.entity_id))
                {
                    target.display_name = target.entity_id.clone();
                    result.push(target);
                }
            }
        }
    }
    Ok(result)
}

fn split_targets(
    targets: Vec<Target>,
    purpose: Purpose,
    registered: bool,
) -> Option<(Vec<Target>, Vec<Target>)> {
    if targets.is_empty() || targets.len() > 100 {
        return None;
    }
    let (namespaces, external): (Vec<_>, Vec<_>) = targets
        .into_iter()
        .partition(|t| t.entity_type == "namespace");
    let mut seen = BTreeSet::new();
    for t in &external {
        if !registered
            || t.entity_type != "org_department"
            || t.entity_id.trim() != t.entity_id
            || t.entity_id.is_empty()
            || t.entity_id.chars().count() > 100
            || !seen.insert(&t.entity_id)
            || (matches!(purpose, Purpose::Select)
                && (t.display_name.trim().is_empty() || t.display_name.chars().count() > 100))
        {
            return None;
        }
    }
    Some((namespaces, external))
}

async fn load_departments(
    mysql: &MysqlService,
    ids: BTreeSet<i64>,
) -> Result<Vec<Department>, FastApiError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    mysql.fetch_all(&format!(
        "SELECT id, name, display_name, owner_user_id FROM namespace WHERE id IN ({placeholders}) AND {ACTIVE_DEPARTMENT}"
    ), ids.into_iter().collect::<Vec<_>>()).await.map_err(directory_error)
}

#[derive(FromMysqlRow)]
struct MembershipDepartment {
    name: String,
}

async fn visit_departments(
    mysql: &MysqlService,
    user_id: i64,
    departments: Vec<Department>,
) -> Result<BTreeMap<String, String>, FastApiError> {
    if departments.is_empty() {
        return Ok(BTreeMap::new());
    }
    let direct: Vec<MembershipDepartment> = mysql
        .fetch_all(
            "SELECT n.name FROM resource_members m JOIN namespace n ON n.id = m.resource_id
         WHERE m.resource_type = 'Namespace' AND m.entity_type = 'user'
           AND m.entity_id = ? AND m.status IN ('approved', 'APPROVED') AND n.is_active = true",
            (user_id.to_string(),),
        )
        .await
        .map_err(directory_error)?;
    let mut paths = BTreeSet::new();
    for group in &direct {
        add_ancestors(&group.name, &mut paths);
    }
    let matched = departments
        .into_iter()
        .find(|department| paths.contains(department.name.as_str()));
    Ok(matched
        .map(|department| (department.id.to_string(), department.label()))
        .into_iter()
        .collect())
}

fn add_ancestors<'a>(mut path: &'a str, paths: &mut BTreeSet<&'a str>) {
    while paths.insert(path) {
        let Some((parent, _)) = path.rsplit_once('/') else {
            break;
        };
        path = parent;
    }
}

async fn selectable_departments(
    mysql: &MysqlService,
    user_id: i64,
    departments: Vec<Department>,
) -> Result<BTreeMap<String, String>, FastApiError> {
    if departments.is_empty() {
        return Ok(BTreeMap::new());
    }
    let placeholders = vec!["?"; departments.len()].join(", ");
    let mut args = vec![user_id.to_string()];
    args.extend(
        departments
            .iter()
            .map(|department| department.id.to_string()),
    );
    let memberships: Vec<DepartmentMembership> = mysql
        .fetch_all(
            &format!(
                "SELECT resource_id FROM resource_members
            WHERE resource_type IN ('Namespace', 'NAMESPACE') AND entity_type = 'user'
              AND entity_id = ? AND status IN ('approved', 'APPROVED')
              AND resource_id IN ({placeholders})"
            ),
            args,
        )
        .await
        .map_err(directory_error)?;
    let memberships: BTreeSet<_> = memberships.into_iter().map(|row| row.resource_id).collect();
    // Match the public plugin's save-time namespace authorization.
    Ok(departments
        .into_iter()
        .filter(|department| {
            department.owner_user_id == user_id || memberships.contains(&department.id)
        })
        .map(|department| (department.id.to_string(), department.label()))
        .collect())
}

#[derive(FromMysqlRow)]
struct DepartmentMembership {
    resource_id: i64,
}

fn directory_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::warn!(%error, "Sites department lookup failed");
    FastApiError::unhandled()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_targets_require_registration_and_a_label_for_selection() {
        let target = |name: &str| Target {
            entity_type: "org_department".into(),
            entity_id: "7".into(),
            display_name: name.into(),
        };
        assert!(split_targets(vec![target("Team")], Purpose::Select, false).is_none());
        assert!(split_targets(vec![target("")], Purpose::Select, true).is_none());
        assert!(split_targets(vec![target("")], Purpose::Visit, true).is_some());
        assert!(
            split_targets(vec![target("Team"), target("Other")], Purpose::Select, true).is_none()
        );
        let namespace = Target {
            entity_type: "namespace".into(),
            ..target("A")
        };
        let (n, e) = split_targets(vec![target("Team"), namespace], Purpose::Select, true).unwrap();
        assert_eq!((n.len(), e.len()), (1, 1));
    }

    #[test]
    fn validates_unique_canonical_ids_and_the_scoped_token() {
        let ids = |values: &[&str]| {
            values
                .iter()
                .map(|id| Target {
                    entity_type: "namespace".into(),
                    entity_id: id.to_string(),
                    display_name: String::new(),
                })
                .collect::<Vec<_>>()
        };
        let mut other = ids(&["7"]);
        other[0].entity_type = "unknown".into();
        assert!(parse_ids(&other).is_none());
        assert!(parse_ids(&ids(&["1", "42"])).is_some());
        assert!(parse_ids(&ids(&["1", "1"])).is_none());
        assert!(parse_ids(&ids(&["01"])).is_none());
        assert!(parse_ids(&ids(&["9223372036854775808"])).is_none());
        assert!(token_matches(b"directory", b"directory"));
        assert!(!token_matches(b"directory", b"different"));
    }
}
