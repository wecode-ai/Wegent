// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError;
use crate::permissions::{EntityResolvers, ResolutionPurpose};
use brz_http_server::{AuthFailure, AuthRequest, Authenticator, StatusCode};
use brz_mysql::FromMysqlRow;
use brz_mysql::MysqlService;
use serde::{Deserialize, Serialize};
use serde_json::Value;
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Purpose {
    Select,
    Visit,
}

#[derive(Deserialize)]
struct Lookup {
    username: String,
    #[serde(default)]
    department_ids: Option<Vec<String>>,
    #[serde(default)]
    department_targets: Option<Vec<Target>>,
    purpose: Purpose,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LookupMode {
    Legacy,
    Typed,
}

impl Lookup {
    fn into_request(self) -> Option<(String, LookupMode, Vec<Target>, Purpose)> {
        let (mode, targets) = match (self.department_ids, self.department_targets) {
            (Some(ids), None) => (
                LookupMode::Legacy,
                ids.into_iter()
                    .map(|entity_id| Target {
                        entity_type: "namespace".into(),
                        entity_id,
                        display_name: String::new(),
                    })
                    .collect(),
            ),
            (None, Some(targets)) => (LookupMode::Typed, targets),
            _ => return None,
        };
        Some((self.username, mode, targets, self.purpose))
    }
}

struct LookupResponse {
    mode: LookupMode,
    targets: Vec<Target>,
}

impl LookupResponse {
    fn into_value(self) -> Value {
        match self.mode {
            LookupMode::Legacy => Value::Object(
                self.targets
                    .into_iter()
                    .map(|target| (target.entity_id, Value::String(target.display_name)))
                    .collect(),
            ),
            LookupMode::Typed => Value::Array(
                self.targets
                    .into_iter()
                    .map(|target| {
                        serde_json::json!({
                            "entity_type": target.entity_type,
                            "entity_id": target.entity_id,
                            "display_name": target.display_name,
                        })
                    })
                    .collect(),
            ),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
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
) -> Result<Value, FastApiError> {
    let (username, mode, targets, purpose) = body.into_request().ok_or_else(|| {
        FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites department targets")
    })?;
    let result =
        lookup_targets(mysql, resolvers, redis.as_ref(), username, targets, purpose).await?;
    Ok(LookupResponse {
        mode,
        targets: result,
    }
    .into_value())
}

async fn lookup_targets(
    mysql: &MysqlService,
    resolvers: &EntityResolvers,
    redis: Option<&brz_redis::RedisService>,
    username: String,
    targets: Vec<Target>,
    purpose: Purpose,
) -> Result<Vec<Target>, FastApiError> {
    let (namespaces, external) =
        split_targets(targets, purpose, resolvers.contains("org_department")).ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites department targets")
        })?;
    let ids = parse_ids(&namespaces)
        .filter(|_| !username.is_empty() && username.len() <= 255)
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid Sites directory lookup")
        })?;
    let actor: Option<Actor> = mysql
        .fetch_optional(
            "SELECT id FROM users WHERE user_name = ? AND is_active = true LIMIT 1",
            (username,),
        )
        .await
        .map_err(directory_error)?;
    let Some(actor) = actor else {
        return Ok(Vec::new());
    };
    let departments = load_departments(mysql, ids).await?;
    let matched = match purpose {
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
    if !external.is_empty() && (matches!(purpose, Purpose::Select) || result.is_empty()) {
        match purpose {
            Purpose::Select => result.extend(external),
            Purpose::Visit => {
                let ids: Vec<_> = external
                    .iter()
                    .map(|target| target.entity_id.clone())
                    .collect();
                let matched: BTreeSet<_> = resolvers
                    .match_bindings(
                        redis,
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

    #[test]
    fn accepts_legacy_and_typed_lookup_shapes_without_mixing() {
        let legacy: Lookup = serde_json::from_value(serde_json::json!({
            "username": "member", "department_ids": ["7"], "purpose": "visit"
        }))
        .unwrap();
        let (username, mode, targets, purpose) = legacy.into_request().unwrap();
        assert_eq!(username, "member");
        assert_eq!(mode, LookupMode::Legacy);
        assert_eq!(purpose, Purpose::Visit);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].entity_type, "namespace");
        assert_eq!(targets[0].entity_id, "7");

        let typed: Lookup = serde_json::from_value(serde_json::json!({
            "username": "member",
            "department_targets": [{"entity_type":"org_department","entity_id":"eng","display_name":"Engineering"}],
            "purpose": "select"
        }))
        .unwrap();
        let (_, mode, targets, purpose) = typed.into_request().unwrap();
        assert_eq!(mode, LookupMode::Typed);
        assert_eq!(purpose, Purpose::Select);
        assert_eq!(targets[0].entity_id, "eng");

        for mixed in [
            serde_json::json!({"username":"member","department_ids":["7"],"department_targets":[],"purpose":"visit"}),
            serde_json::json!({"username":"member","purpose":"visit"}),
        ] {
            let lookup: Lookup = serde_json::from_value(mixed).unwrap();
            assert!(lookup.into_request().is_none());
        }
    }

    #[test]
    fn legacy_lookups_return_an_id_label_map_and_typed_lookups_return_arrays() {
        let target = Target {
            entity_type: "namespace".into(),
            entity_id: "7".into(),
            display_name: "Engineering".into(),
        };
        assert_eq!(
            LookupResponse {
                mode: LookupMode::Legacy,
                targets: vec![target.clone()],
            }
            .into_value(),
            serde_json::json!({"7": "Engineering"})
        );
        assert_eq!(
            LookupResponse {
                mode: LookupMode::Typed,
                targets: vec![target],
            }
            .into_value(),
            serde_json::json!([{"entity_type":"namespace","entity_id":"7","display_name":"Engineering"}])
        );
    }
}

#[cfg(test)]
mod mysql_tests {
    use super::*;
    use crate::migrations::mysql_tests as migration_tests;
    use brz_mysql::MysqlResult;
    use wegent_access::permissions::{EntityResolver, ResolutionPurpose};

    struct TestOrgDepartment {
        allowed_user: i64,
        matched: BTreeSet<String>,
        fail: bool,
    }

    #[async_trait::async_trait]
    impl EntityResolver<brz_redis::RedisService> for TestOrgDepartment {
        async fn match_bindings(
            &self,
            _registry: &EntityResolvers,
            _redis: Option<&brz_redis::RedisService>,
            user_id: i64,
            entity_ids: &[String],
            _purpose: ResolutionPurpose,
        ) -> MysqlResult<Vec<String>> {
            if self.fail {
                return Err(brz_mysql::MysqlError::QueryTimedOut);
            }
            if user_id != self.allowed_user {
                return Ok(Vec::new());
            }
            Ok(entity_ids
                .iter()
                .filter(|id| self.matched.contains(*id))
                .cloned()
                .collect())
        }

        async fn get_resource_ids_by_entity(
            &self,
            _registry: &EntityResolvers,
            _mysql: &MysqlService,
            _redis: Option<&brz_redis::RedisService>,
            _user_id: i64,
            _entity_type: &str,
            _resource_type: &str,
        ) -> MysqlResult<Vec<i64>> {
            Ok(Vec::new())
        }
    }

    fn org_target(id: &str) -> Target {
        Target {
            entity_type: "org_department".into(),
            entity_id: id.into(),
            display_name: "Engineering".into(),
        }
    }

    #[tokio::test]
    #[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS"]
    async fn org_department_resolver_grants_denies_and_fails_closed() -> anyhow::Result<()> {
        migration_tests::isolated(verify).await
    }

    async fn verify(mysql: &MysqlService) -> anyhow::Result<()> {
        crate::migrations::upgrade(mysql).await?;
        for (id, name) in [(1_i64, "member"), (2_i64, "outsider")] {
            mysql
                .execute(
                    "INSERT INTO users (id,user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at) VALUES (?,?,'unused','',1,'user','password','{}','{}',NOW(),NOW())",
                    (id, name),
                )
                .await?;
        }

        let mut resolvers = EntityResolvers::public(mysql.clone());
        resolvers.register(
            "org_department",
            TestOrgDepartment {
                allowed_user: 1,
                matched: ["eng".to_string()].into_iter().collect(),
                fail: false,
            },
        );

        let selected = lookup_targets(
            mysql,
            &resolvers,
            None,
            "member".into(),
            vec![org_target("eng")],
            Purpose::Select,
        )
        .await
        .expect("org_department selection should succeed");
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].entity_type, "org_department");
        assert_eq!(selected[0].display_name, "Engineering");

        let allowed = lookup_targets(
            mysql,
            &resolvers,
            None,
            "member".into(),
            vec![org_target("eng")],
            Purpose::Visit,
        )
        .await
        .expect("org_department visit should succeed");
        assert_eq!(allowed.len(), 1);
        assert_eq!(allowed[0].display_name, "eng");

        let denied = lookup_targets(
            mysql,
            &resolvers,
            None,
            "outsider".into(),
            vec![org_target("eng")],
            Purpose::Visit,
        )
        .await
        .expect("org_department denial should be an empty result");
        assert!(denied.is_empty());

        let unmatched = lookup_targets(
            mysql,
            &resolvers,
            None,
            "member".into(),
            vec![org_target("other")],
            Purpose::Visit,
        )
        .await
        .expect("unmatched org_department should be an empty result");
        assert!(unmatched.is_empty());

        let unregistered = EntityResolvers::public(mysql.clone());
        let err = lookup_targets(
            mysql,
            &unregistered,
            None,
            "member".into(),
            vec![org_target("eng")],
            Purpose::Select,
        )
        .await
        .unwrap_err();
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);

        let mut failing = EntityResolvers::public(mysql.clone());
        failing.register(
            "org_department",
            TestOrgDepartment {
                allowed_user: 1,
                matched: BTreeSet::new(),
                fail: true,
            },
        );
        let err = lookup_targets(
            mysql,
            &failing,
            None,
            "member".into(),
            vec![org_target("eng")],
            Purpose::Visit,
        )
        .await
        .unwrap_err();
        assert_eq!(err.status(), StatusCode::INTERNAL_SERVER_ERROR);

        Ok(())
    }
}
