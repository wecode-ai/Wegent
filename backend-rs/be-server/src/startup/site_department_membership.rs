// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::state::AppState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::permissions::ResolutionPurpose;
use brz_http_server::{AuthFailure, AuthRequest, Authenticator, StatusCode};
use brz_mysql::FromMysqlRow;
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
    department_ids: Vec<String>,
    purpose: Purpose,
}

#[derive(FromMysqlRow)]
struct Actor {
    id: i64,
    user_role: String,
}

#[derive(FromMysqlRow)]
struct Department {
    id: i64,
    name: String,
    display_name: Option<String>,
    level: String,
}

const ACTIVE_DEPARTMENT: &str = "is_active = true AND level IN ('group', 'organization')";

impl Department {
    fn label(&self) -> String {
        self.display_name
            .clone()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| self.name.clone())
    }
}

fn parse_ids(ids: &[String]) -> Option<BTreeSet<i64>> {
    if ids.is_empty() || ids.len() > 100 {
        return None;
    }
    let parsed: BTreeSet<i64> = ids
        .iter()
        .map(|id| {
            let value = id.parse::<i64>().ok()?;
            (value > 0 && id == &value.to_string()).then_some(value)
        })
        .collect::<Option<_>>()?;
    (parsed.len() == ids.len()).then_some(parsed)
}

#[brz_http_server::post("/api/internal/sites/department-membership")]
async fn lookup(
    #[inject(state)] state: &AppState,
    #[auth] _service: SitesDirectoryService,
    body: Lookup,
) -> Result<BTreeMap<String, String>, FastApiError> {
    let ids = parse_ids(&body.department_ids)
        .filter(|_| !body.username.is_empty() && body.username.len() <= 255)
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites directory lookup")
        })?;
    let actor: Option<Actor> = state.mysql.fetch_optional(
        "SELECT id, `role` AS user_role FROM users WHERE user_name = ? AND is_active = true LIMIT 1", (body.username,),
    ).await.map_err(directory_error)?;
    let Some(actor) = actor else {
        return Ok(BTreeMap::new());
    };
    let departments = load_departments(state, ids).await?;
    if matches!(body.purpose, Purpose::Visit) {
        return visit_departments(state, actor.id, departments).await;
    }
    resolve_departments(state, actor, departments, body.purpose).await
}

async fn load_departments(
    state: &AppState,
    ids: BTreeSet<i64>,
) -> Result<Vec<Department>, FastApiError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    state.mysql.fetch_all(&format!(
        "SELECT id, name, display_name, level FROM namespace WHERE id IN ({placeholders}) AND {ACTIVE_DEPARTMENT}"
    ), ids.into_iter().collect::<Vec<_>>()).await.map_err(directory_error)
}

#[derive(FromMysqlRow)]
struct MembershipDepartment {
    name: String,
}

async fn visit_departments(
    state: &AppState,
    user_id: i64,
    departments: Vec<Department>,
) -> Result<BTreeMap<String, String>, FastApiError> {
    if departments.is_empty() {
        return Ok(BTreeMap::new());
    }
    let direct: Vec<MembershipDepartment> = state
        .mysql
        .fetch_all(
            "SELECT n.name FROM resource_members m JOIN namespace n ON n.id = m.resource_id
         WHERE m.resource_type = 'Namespace' AND m.entity_type = 'user'
           AND m.entity_id = ? AND m.status = 'approved' AND n.is_active = true
           AND n.level IN ('group', 'organization')",
            (user_id.to_string(),),
        )
        .await
        .map_err(directory_error)?;
    let mut paths = BTreeSet::new();
    for group in &direct {
        add_ancestors(&group.name, &mut paths);
    }
    if let Some(group) = departments
        .iter()
        .find(|group| paths.contains(group.name.as_str()))
    {
        return Ok(BTreeMap::from([(group.id.to_string(), group.label())]));
    }
    let external = external_departments(state, user_id, &departments).await?;
    for group in &external {
        add_ancestors(group, &mut paths);
    }
    Ok(departments
        .into_iter()
        .filter_map(|group| {
            paths
                .contains(group.name.as_str())
                .then(|| (group.id.to_string(), group.label()))
        })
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

fn subtree_pattern(path: &str) -> String {
    format!(
        "{}/%",
        path.replace('!', "!!")
            .replace('%', "!%")
            .replace('_', "!_")
    )
}

#[derive(FromMysqlRow)]
struct DepartmentBinding {
    name: String,
    entity_type: String,
    entity_id: String,
}

async fn external_departments(
    state: &AppState,
    user_id: i64,
    roots: &[Department],
) -> Result<BTreeSet<String>, FastApiError> {
    if roots.is_empty() {
        return Ok(BTreeSet::new());
    }
    let conditions = vec!["(n.name = ? OR n.name LIKE ? ESCAPE '!')"; roots.len()].join(" OR ");
    let args = roots
        .iter()
        .flat_map(|root| [root.name.clone(), subtree_pattern(&root.name)])
        .collect::<Vec<_>>();
    let bindings: Vec<DepartmentBinding> = state
        .mysql
        .fetch_all(
            &format!(
                "SELECT n.name, m.entity_type, m.entity_id FROM namespace n
         JOIN resource_members m ON m.resource_id = n.id AND m.resource_type = 'Namespace'
         WHERE n.is_active = true AND n.level IN ('group', 'organization') AND ({conditions})
         AND m.entity_type <> 'user' AND m.status = 'approved'"
            ),
            args,
        )
        .await
        .map_err(directory_error)?;
    let mut by_type = BTreeMap::<String, BTreeMap<String, Vec<String>>>::new();
    for binding in bindings {
        by_type
            .entry(binding.entity_type)
            .or_default()
            .entry(binding.entity_id)
            .or_default()
            .push(binding.name);
    }
    let mut matched = BTreeSet::new();
    for (entity_type, mut bindings) in by_type {
        let ids = bindings.keys().cloned().collect::<Vec<_>>();
        let hits = state
            .entity_resolvers
            .match_bindings(
                state.redis.as_ref(),
                user_id,
                &entity_type,
                &ids,
                ResolutionPurpose::ResourceAccess,
            )
            .await
            .map_err(directory_error)?;
        for hit in hits {
            matched.extend(bindings.remove(&hit).into_iter().flatten());
        }
    }
    Ok(matched)
}

async fn resolve_departments(
    state: &AppState,
    actor: Actor,
    departments: Vec<Department>,
    purpose: Purpose,
) -> Result<BTreeMap<String, String>, FastApiError> {
    let ids: Vec<_> = departments
        .iter()
        .map(|department| department.id.to_string())
        .collect();
    let matches: BTreeSet<_> = state
        .entity_resolvers
        .match_bindings(
            state.redis.as_ref(),
            actor.id,
            "namespace",
            &ids,
            ResolutionPurpose::ResourceAccess,
        )
        .await
        .map_err(directory_error)?
        .into_iter()
        .collect();
    Ok(departments
        .into_iter()
        .zip(ids)
        .filter_map(|(department, id)| {
            let can_select_org = matches!(purpose, Purpose::Select)
                && actor.user_role == "admin"
                && department.level == "organization";
            if !can_select_org && !matches.contains(&id) {
                return None;
            }
            Some((id, department.label()))
        })
        .collect())
}

fn directory_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::warn!(%error, "Sites department lookup failed");
    FastApiError::unhandled()
}

#[derive(Deserialize)]
struct SelectionPreview {
    department_ids: Vec<String>,
    selected_department_ids: Vec<String>,
    subjects: Vec<String>,
}

#[derive(FromMysqlRow, Serialize)]
struct DepartmentCount {
    id: i64,
    total: i64,
    selected: i64,
    covered: i64,
}

#[brz_http_server::post("/api/sites/department-selection-preview")]
async fn selection_preview(
    #[inject(state)] state: &AppState,
    #[auth] actor: SessionUser,
    body: SelectionPreview,
) -> Result<Vec<DepartmentCount>, FastApiError> {
    let ids = parse_ids(&body.department_ids);
    let selected = if body.selected_department_ids.is_empty() {
        Some(BTreeSet::new())
    } else {
        parse_ids(&body.selected_department_ids)
    };
    let (Some(ids), Some(selected)) = (ids, selected) else {
        return Err(invalid_preview());
    };
    if body.subjects.len() > 1000 || body.subjects.iter().any(|s| s.len() > 255) {
        return Err(invalid_preview());
    }
    let groups = load_departments(state, ids.union(&selected).copied().collect()).await?;
    let names: BTreeMap<_, _> = groups
        .iter()
        .map(|group| (group.id, group.name.clone()))
        .collect();
    let allowed = resolve_departments(
        state,
        Actor {
            id: i64::from(actor.id),
            user_role: actor.0.role,
        },
        groups,
        Purpose::Select,
    )
    .await?;
    let roots: BTreeSet<_> = selected
        .iter()
        .filter(|id| allowed.contains_key(&id.to_string()))
        .filter_map(|id| names.get(id).map(String::as_str))
        .collect();
    let rows: Vec<_> = ids
        .iter()
        .filter(|id| allowed.contains_key(&id.to_string()))
        .filter_map(|id| names.get(id).map(|name| (*id, name.as_str())))
        .collect();
    department_counts(state, &rows, &roots, body.subjects).await
}

fn invalid_preview() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_REQUEST,
        "Invalid department selection preview",
    )
}

fn covered_by(path: &str, roots: &BTreeSet<&str>) -> bool {
    roots.contains(path)
        || path
            .rsplit_once('/')
            .is_some_and(|(parent, _)| covered_by(parent, roots))
}

async fn department_counts(
    state: &AppState,
    rows: &[(i64, &str)],
    roots: &BTreeSet<&str>,
    subjects: Vec<String>,
) -> Result<Vec<DepartmentCount>, FastApiError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = Vec::new();
    let mut conditions = vec!["FALSE".to_string()];
    if !subjects.is_empty() {
        conditions.push(format!(
            "m.user_name IN ({})",
            vec!["?"; subjects.len()].join(", ")
        ));
        args.extend(subjects);
    }
    if !roots.is_empty() {
        conditions.push(format!(
            "EXISTS (SELECT 1 FROM resource_members grant_member
            JOIN namespace grant_group ON grant_group.id = grant_member.resource_id
            WHERE grant_member.resource_type = 'Namespace' AND grant_member.entity_type = 'user'
            AND grant_member.entity_id = m.entity_id AND grant_member.status = 'approved'
            AND grant_group.is_active = true AND grant_group.level IN ('group', 'organization')
            AND ({}))",
            vec!["(grant_group.name = ? OR grant_group.name LIKE ? ESCAPE '!')"; roots.len()]
                .join(" OR ")
        ));
        args.extend(
            roots
                .iter()
                .flat_map(|path| [path.to_string(), subtree_pattern(path)]),
        );
    }
    let filters = rows
        .iter()
        .map(|(id, name)| {
            args.extend([name.to_string(), subtree_pattern(name)]);
            format!(
                "SELECT {id} AS id, u.id AS user_id, u.user_name, m.entity_id
            FROM namespace n JOIN resource_members m ON m.resource_id = n.id
            JOIN users u ON u.id = m.user_id AND u.is_active = true
            WHERE n.is_active = true AND n.level IN ('group', 'organization')
            AND (n.name = ? OR n.name LIKE ? ESCAPE '!')
            AND m.resource_type = 'Namespace' AND m.entity_type = 'user' AND m.status = 'approved'"
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let values = rows
        .iter()
        .map(|(id, path)| {
            format!(
                "SELECT {id} AS id, {} AS covered",
                i32::from(covered_by(path, roots))
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    let predicate = conditions.join(" OR ");
    state.mysql.fetch_all(&format!("SELECT requested.id, requested.covered,
        COUNT(DISTINCT m.user_id) AS total,
        COUNT(DISTINCT CASE WHEN requested.covered = 1 THEN m.user_id WHEN {predicate} THEN m.user_id END) AS selected
        FROM ({values}) requested LEFT JOIN ({filters}) m ON m.id = requested.id
        GROUP BY requested.id, requested.covered"), args)
        .await.map_err(directory_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_unique_canonical_ids_and_the_scoped_token() {
        let ids = |values: &[&str]| values.iter().map(ToString::to_string).collect::<Vec<_>>();
        assert!(parse_ids(&ids(&["1", "42"])).is_some());
        assert!(parse_ids(&ids(&["1", "1"])).is_none());
        assert!(parse_ids(&ids(&["01"])).is_none());
        assert!(parse_ids(&ids(&["9223372036854775808"])).is_none());
        assert!(token_matches(b"directory", b"directory"));
        assert!(!token_matches(b"directory", b"different"));
    }
}
