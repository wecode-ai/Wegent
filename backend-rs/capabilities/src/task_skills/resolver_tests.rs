// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tests for the `GET /api/tasks/{task_id}/skills` resolution chain,
//! including the user-default skill-binding merge.

use super::*;
use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value};
use brz_json::OpaqueJson;

fn kind_result(id: i64, owner: i64, kind: &str, name: &str, namespace: &str, json: &str) -> Row {
    vec![
        ("kinds_id", Value::I64(id)),
        ("kinds_user_id", Value::I64(owner)),
        ("kinds_kind", Value::Text(kind.to_owned())),
        ("kinds_name", Value::Text(name.to_owned())),
        ("kinds_namespace", Value::Text(namespace.to_owned())),
        ("kinds_json", Value::Text(json.to_owned())),
        ("kinds_is_active", Value::I8(1)),
        ("kinds_created_at", Value::DateTime),
        ("kinds_updated_at", Value::DateTime),
    ]
}

#[tokio::test]
async fn requested_personal_skill_resolves_through_its_current_group_share() {
    const NAME: &str = "report-export";
    const PROVIDER: &str = "wegent-knowledge";
    const GROUP: &str = "reporting/weekly";
    const DIRECT: &[(&str, &str)] = &[(GROUP, "Reporter")];
    const INHERITED: &[(&str, &str)] = &[("reporting", "Reporter")];
    const RESTRICTED: &[(&str, &str)] = &[(GROUP, "RestrictedAnalyst"), ("reporting", "Reporter")];
    for (team_id, roles, bound_id, name, requested_name, expected_id) in [
        (Some(8), DIRECT, 42, NAME, NAME, Some(42)),
        (Some(8), RESTRICTED, 42, NAME, NAME, None),
        (None, INHERITED, 42, NAME, NAME, Some(42)),
        (None, DIRECT, 99, NAME, NAME, None),
        (None, DIRECT, 42, NAME, "another-report", None),
        (Some(8), DIRECT, 42, PROVIDER, PROVIDER, Some(42)),
        (None, DIRECT, 42, PROVIDER, PROVIDER, Some(42)),
        (None, RESTRICTED, 42, PROVIDER, PROVIDER, Some(77)),
    ] {
        let allowed = expected_id.is_some();
        let fixture = MysqlRows::start_results(move |sql| {
            if sql.contains("kinds.user_id = 0 AND kinds.kind = ?")
                && let Some(team_id) = team_id
            {
                let team = kind_result(
                    team_id,
                    0,
                    "Team",
                    "workspace-assistant",
                    "default",
                    r#"{"spec":{"members":[]}}"#,
                );
                return (team.clone(), vec![team]);
            }
            if name == PROVIDER
                && sql.contains("kinds.user_id = 0")
                && sql.contains("kinds.kind = 'Skill'")
                && sql.contains(PROVIDER)
            {
                let public_skill = kind_result(
                    77,
                    0,
                    "Skill",
                    PROVIDER,
                    "default",
                    r#"{"status":{"fileHash":"provider-hash"}}"#,
                );
                return (public_skill.clone(), vec![public_skill]);
            }
            if sql.contains("kinds.kind = 'SkillBinding'") && sql.contains("kinds.name = ?") {
                let binding = kind_result(
                    51,
                    7,
                    "SkillBinding",
                    "group-skill-42",
                    GROUP,
                    &serde_json::json!({
                        "spec": {"targetType": "group", "targetId": GROUP,
                                 "skillRef": {"skillId": bound_id}}
                    })
                    .to_string(),
                );
                return (binding.clone(), vec![binding]);
            }
            if sql.contains("JOIN resource_members rm") {
                let rows: Vec<Row> = roles
                    .iter()
                    .map(|&(group, role)| {
                        vec![
                            ("group_name", Value::Text(group.to_owned())),
                            ("entity_id", Value::Text("17".to_owned())),
                            ("direct", Value::I64(1)),
                            ("role", Value::Text(role.to_owned())),
                        ]
                    })
                    .collect();
                return (rows[0].clone(), rows);
            }
            let row = kind_result(
                42,
                7,
                "Skill",
                name,
                "default",
                r#"{"status":{"fileHash":"report-hash"}}"#,
            );
            let rows = if sql.contains("kinds.id = ?") && sql.contains("kinds.kind = 'Skill'") {
                vec![row.clone()]
            } else {
                vec![]
            };
            (row, rows)
        })
        .await;
        let store: KindCacheStore<'_, _> = KindCacheStore::sql(&fixture.mysql);
        let task = TaskContext {
            task_id: 1,
            owner_user_id: 17,
            project_id: None,
            team_name: "workspace-assistant".to_owned(),
            team_namespace: "default".to_owned(),
            team_ref_user_id: None,
            labels: Some(CrdLabels {
                requested_skill_refs: Some(
                    serde_json::json!([{
                        "skill_id": 42, "name": requested_name, "namespace": "default"
                    }])
                    .to_string(),
                ),
                additional_skills: Some(serde_json::json!([requested_name]).to_string()),
                ..Default::default()
            }),
            external_knowledge_providers: (name == PROVIDER)
                .then(|| "wegent".to_owned())
                .into_iter()
                .collect(),
        };

        let response = resolve_task_skills(&fixture.mysql, &store, &store.kind_store(), &task, 17)
            .await
            .unwrap();
        assert_eq!(response.team_id, team_id);
        assert_eq!(
            response.skills.iter().any(|name| name == requested_name),
            allowed
        );
        assert_eq!(
            response
                .preload_skills
                .iter()
                .any(|name| name == requested_name),
            allowed
        );
        assert_eq!(
            response.preload_skill_refs.contains_key(requested_name),
            allowed
        );
        assert_eq!(
            response
                .preload_skill_refs
                .get(requested_name)
                .map(|meta| meta.skill_id),
            expected_id
        );

        assert_eq!(
            response.skill_refs.get(requested_name).map(|meta| (
                meta.skill_id,
                meta.namespace.as_str(),
                meta.content_hash.as_deref(),
            )),
            expected_id.map(|id| {
                let hash = if id == 42 {
                    "sha256:report-hash"
                } else {
                    "sha256:provider-hash"
                };
                (id, "default", Some(hash))
            })
        );
    }
}

fn skill_row(user_id: i64, spec: serde_json::Value) -> repo::KindRow {
    skill_row_in_namespace(user_id, "default", spec)
}

fn skill_row_in_namespace(user_id: i64, namespace: &str, spec: serde_json::Value) -> repo::KindRow {
    repo::KindRow {
        kinds_id: 274676,
        kinds_user_id: user_id,
        kinds_kind: "Skill".to_string(),
        kinds_name: "chaoneng-xiadanya-suicai-analysis".to_string(),
        kinds_namespace: namespace.to_string(),
        kinds_json: brz_mysql::Json(OpaqueJson::from_serializable(spec)),
        kinds_is_active: 1,
        kinds_created_at: chrono::NaiveDateTime::default(),
        kinds_updated_at: chrono::NaiveDateTime::default(),
    }
}

/// The capture handle the access check runs against: no cache client and no
/// ERP provider, so every role read reaches the SQL capture.
fn capture_store(
    mysql: &crate::sql_test_support::KindQueryCapture,
) -> KindCacheStore<'_, crate::sql_test_support::KindQueryCapture> {
    KindCacheStore::sql(mysql)
}

#[test]
fn group_bindings_match_their_namespace_target() {
    let binding = OpaqueJson::from_serializable(serde_json::json!({
        "kind": "SkillBinding",
        "spec": {"targetType": "group", "targetId": "example/example_community"}
    }));
    let binding = CrdDocument::project_opaque(&binding);
    assert!(binding.matches_target("group", "example/example_community"));
    assert!(!binding.matches_target("group", "default"));
    assert!(!binding.matches_target("user", "user:6013"));
}

#[tokio::test]
async fn accessibility_admits_own_and_public_skills_without_a_role_read() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let store = capture_store(&mysql);
    let own = skill_row(4751, serde_json::json!({"kind": "Skill", "spec": {}}));
    assert!(
        can_user_access_skill(&store, &own, 4751)
            .await
            .expect("the owner check reads nothing")
    );
    let public = skill_row(0, serde_json::json!({"kind": "Skill", "spec": {}}));
    assert!(
        can_user_access_skill(&store, &public, 4751)
            .await
            .expect("the public check reads nothing")
    );
    assert!(mysql.queries().is_empty(), "{:?}", mysql.queries());
}

#[tokio::test]
async fn accessibility_requires_a_published_public_capability_for_foreign_skills() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let store = capture_store(&mysql);
    let foreign = skill_row(999, serde_json::json!({"kind": "Skill", "spec": {}}));
    assert!(
        !can_user_access_skill(&store, &foreign, 4751)
            .await
            .expect("a default-namespace Skill reads no role")
    );
    let published = skill_row(
        999,
        serde_json::json!({"kind": "Skill", "spec": {"capability": {
            "visibility": "public", "publishStatus": "published"}}}),
    );
    assert!(
        can_user_access_skill(&store, &published, 4751)
            .await
            .expect("a published capability reads no role")
    );
    assert!(mysql.queries().is_empty(), "{:?}", mysql.queries());
}

/// A foreign Skill in a group namespace is admitted through the requester's
/// Reporter-or-above role there (`get_effective_role_in_group`): the check
/// reads that namespace instead of answering from the row alone.
#[tokio::test]
async fn accessibility_reads_the_group_role_for_a_foreign_group_skill() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let store = capture_store(&mysql);
    let foreign = skill_row_in_namespace(
        166,
        "Feed-Monitor",
        serde_json::json!({"kind": "Skill", "spec": {}}),
    );
    assert!(
        !can_user_access_skill(&store, &foreign, 1202)
            .await
            .expect("the role read runs and answers")
    );
    // `get_effective_role_in_group`: the direct-membership namespace lookup
    // and the entity-role namespace lookup. The capture answers no namespace
    // row, so both lookup branches stop before their member reads — the
    // two probes the branch itself issues.
    let queries: Vec<String> = mysql.queries().into_iter().map(|query| query.sql).collect();
    assert_eq!(queries.len(), 2, "{queries:?}");
    for query in &queries {
        assert!(
            query.contains("FROM namespace") && query.contains("namespace.name = 'Feed-Monitor'"),
            "{queries:?}"
        );
    }
}

/// A public Skill row whose CRD carries `status.fileHash`.
fn hashed_public_skill(name: &str, file_hash: &str) -> repo::KindRow {
    let mut row = skill_row(
        0,
        serde_json::json!({
            "kind": "Skill",
            "spec": {},
            "status": {"fileHash": file_hash},
        }),
    );
    row.kinds_id = 4242;
    row.kinds_name = name.to_string();
    row
}

const GHOST_HASH: &str = "sha256:ghost-resolved-hash";

fn resolved(name: &str, content_hash: Option<&str>) -> (String, SkillRefMeta) {
    (
        name.to_string(),
        SkillRefMeta {
            skill_id: 4242,
            namespace: "default".to_string(),
            is_public: true,
            content_hash: content_hash.map(str::to_string),
        },
    )
}

/// A `forcePreload` user-default binding whose name the ghost loop already
/// resolved must not drop the resolved `content_hash` from
/// `preload_skill_refs`.
#[test]
fn force_preload_binding_keeps_an_already_resolved_content_hash() {
    let mut skill_refs = HashMap::from([resolved("preloaded-tool", Some(GHOST_HASH))]);
    let mut preload_skill_refs = HashMap::new();
    let mut skills = HashSet::new();
    let mut preload_skills = HashSet::new();

    merge_user_default_skill_ref(
        &hashed_public_skill("preloaded-tool", "binding-hash-is-not-used"),
        true,
        &mut skills,
        &mut skill_refs,
        &mut preload_skills,
        &mut preload_skill_refs,
    );

    assert_eq!(
        preload_skill_refs["preloaded-tool"].content_hash.as_deref(),
        Some(GHOST_HASH)
    );
    assert_eq!(
        skill_refs["preloaded-tool"].content_hash.as_deref(),
        Some(GHOST_HASH)
    );
    assert_eq!(preload_skill_refs["preloaded-tool"].skill_id, 4242);
    assert!(preload_skill_refs["preloaded-tool"].is_public);
    assert!(skills.contains("preloaded-tool"));
    assert!(preload_skills.contains("preloaded-tool"));
}

/// A newly merged binding ref writes only the binding's own fields, so its
/// `content_hash` renders as JSON `null` until another stage resolves it.
#[test]
fn force_preload_binding_without_a_prior_ref_drops_the_hash() {
    let mut skill_refs = HashMap::new();
    let mut preload_skill_refs = HashMap::new();
    let mut skills = HashSet::new();
    let mut preload_skills = HashSet::new();

    merge_user_default_skill_ref(
        &hashed_public_skill("unresolved-tool", "binding-hash-is-not-used"),
        true,
        &mut skills,
        &mut skill_refs,
        &mut preload_skills,
        &mut preload_skill_refs,
    );

    assert_eq!(skill_refs["unresolved-tool"].content_hash, None);
    assert_eq!(preload_skill_refs["unresolved-tool"].content_hash, None);
    assert_eq!(preload_skill_refs["unresolved-tool"].skill_id, 4242);
}

/// Only `forcePreload` moves a binding into the preloaded sets.
#[test]
fn a_binding_without_force_preload_stays_out_of_the_preloaded_sets() {
    let mut skill_refs = HashMap::new();
    let mut preload_skill_refs = HashMap::new();
    let mut skills = HashSet::new();
    let mut preload_skills = HashSet::new();

    merge_user_default_skill_ref(
        &hashed_public_skill("binding-only-tool", "binding-hash-is-not-used"),
        false,
        &mut skills,
        &mut skill_refs,
        &mut preload_skills,
        &mut preload_skill_refs,
    );

    assert!(skills.contains("binding-only-tool"));
    assert!(!preload_skills.contains("binding-only-tool"));
    assert!(preload_skill_refs.is_empty());
    assert_eq!(skill_refs["binding-only-tool"].content_hash, None);
}

#[tokio::test]
async fn foreign_skill_checks_membership_in_candidate_namespace_and_ancestors() {
    let mysql = crate::sql_test_support::KindQueryCapture::default();
    let resolvers = crate::permissions::EntityResolvers::public(
        brz_mysql::MysqlService::connect_lazy("mysql://test:test@127.0.0.1:1/test").unwrap(),
    );
    let mut store = capture_store(&mysql);
    store.resolvers = Some(&resolvers);
    let foreign = skill_row_in_namespace(166, "a/b", serde_json::json!({"kind":"Skill","spec":{}}));
    assert!(!can_user_access_skill(&store, &foreign, 7).await.unwrap());
    let queries = mysql.queries();
    assert!(queries[0].sql.contains("FROM resource_members"));
    assert!(queries[0].sql.contains("namespace.name IN ('a', 'a/b')"));
}

fn ghost_binding_rows(sql: &str, count: i64) -> (Row, Vec<Row>) {
    let names: Vec<_> = (1..=count).map(|id| format!("tool-{id}")).collect();
    let rows = if sql.contains("kinds.user_id = 0 AND kinds.kind = ?") {
        vec![kind_result(
            8,
            0,
            "Team",
            "agent",
            "default",
            r#"{"spec":{"members":[{"botRef":{"name":"bot","namespace":"default"}}]}}"#,
        )]
    } else if sql.contains("kinds.kind = 'Bot'") {
        vec![kind_result(
            9,
            17,
            "Bot",
            "bot",
            "default",
            r#"{"spec":{"ghostRef":{"name":"ghost","namespace":"default"}}}"#,
        )]
    } else if sql.contains("kinds.kind = 'Ghost'") {
        vec![kind_result(
            10,
            17,
            "Ghost",
            "ghost",
            "default",
            &serde_json::json!({"spec":{"skills":names}}).to_string(),
        )]
    } else if sql.contains("kinds.kind = 'SkillBinding'") {
        (1..=count + 1)
            .map(|id| {
                let json = serde_json::json!({"spec":{
                    "targetType":"user", "targetId":"user:17", "forcePreload":true,
                    "skillRef":{"skillId":id}
                }});
                kind_result(
                    100 + id,
                    17,
                    "SkillBinding",
                    "binding",
                    "default",
                    &json.to_string(),
                )
            })
            .collect()
    } else if sql.contains("kinds.id IN") && sql.contains("kinds.kind = 'Skill'") {
        let named = sql.contains("requested.requested_name");
        let last = if named { count } else { count + 1 };
        (1..=last)
            .rev()
            .map(|id| {
                let owner = if id > count { 99 } else { 0 };
                let name = format!("tool-{id}");
                let mut row = kind_result(
                    id,
                    owner,
                    "Skill",
                    &name,
                    "default",
                    r#"{"status":{"fileHash":"ghost-hash"}}"#,
                );
                if named {
                    row.push(("requested_name", Value::Text(name)));
                }
                row
            })
            .collect()
    } else {
        vec![]
    };
    let columns = rows
        .first()
        .cloned()
        .unwrap_or_else(|| kind_result(0, 0, "Skill", "empty", "default", "{}"));
    (columns, rows)
}

#[tokio::test]
async fn ghost_and_default_merge_share_one_authorized_binding_batch() {
    for count in [1, 32] {
        let fixture = MysqlRows::start_results(move |sql| ghost_binding_rows(sql, count)).await;
        let store: KindCacheStore<'_, _> = KindCacheStore::sql(&fixture.mysql);
        let task = TaskContext {
            task_id: 1,
            owner_user_id: 17,
            project_id: None,
            team_name: "agent".into(),
            team_namespace: "default".into(),
            team_ref_user_id: None,
            labels: None,
            external_knowledge_providers: vec![],
        };
        let result = resolve_task_skills(&fixture.mysql, &store, &store.kind_store(), &task, 17)
            .await
            .unwrap();
        assert_eq!(result.skills.len(), count as usize);
        assert_eq!(result.preload_skills, result.skills);
        for id in 1..=count {
            let meta = &result.preload_skill_refs[&format!("tool-{id}")];
            assert_eq!(meta.skill_id, id);
            assert_eq!(meta.content_hash.as_deref(), Some("sha256:ghost-hash"));
        }
        let queries = fixture.queries();
        let reads = queries
            .iter()
            .filter(|sql| {
                sql.contains("kinds.kind = 'SkillBinding'") || sql.contains("kinds.kind = 'Skill'")
            })
            .count();
        assert_eq!(reads, 4, "{queries:?}");
    }
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL 8; run by the backend Rust CI job"]
async fn named_skills_decode_request_keys_with_column_collation() {
    use brz_mysql::{MysqlResult, MysqlService};
    use std::time::{SystemTime, UNIX_EPOCH};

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
    let database = format!("task_skills_{suffix}");
    admin
        .execute(format!("CREATE DATABASE {database}"), ())
        .await
        .unwrap();
    let result: MysqlResult<_> = async {
        let mysql = MysqlService::connect(&url(&database)).await?;
        mysql.execute(
            "CREATE TABLE kinds (id INT PRIMARY KEY, user_id INT, kind VARCHAR(50), \
             name VARCHAR(100), namespace VARCHAR(100), json JSON, is_active BOOL, \
             created_at DATETIME, updated_at DATETIME) CHARSET=utf8mb4 COLLATE utf8mb4_0900_ai_ci",
            (),
        ).await?;
        mysql.execute(
            "INSERT INTO kinds VALUES (1,17,'Skill','Café','default','{}',1,NOW(),NOW()), \
             (2,17,'Skill','翻译','default','{}',1,NOW(),NOW())",
            (),
        ).await?;
        let names = ["CAFE", "missing", "café", "翻译"].map(str::to_owned);
        let modern_single = lookup_skill_keys(&mysql, &names[..1]).await?;
        let modern_batch = lookup_skill_keys(&mysql, &names).await?;
        mysql.execute(
            "ALTER TABLE kinds MODIFY name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
            (),
        ).await?;
        let unicode_single = lookup_skill_keys(&mysql, &names[..1]).await?;
        let unicode_batch = lookup_skill_keys(&mysql, &names).await?;
        Ok([(modern_single, modern_batch), (unicode_single, unicode_batch)])
    }.await;
    admin
        .execute(format!("DROP DATABASE {database}"), ())
        .await
        .unwrap();
    let expected = vec![
        ("CAFE".to_owned(), 1),
        ("café".to_owned(), 1),
        ("翻译".to_owned(), 2),
    ];
    for (single, batch) in result.unwrap() {
        assert_eq!(single, expected[..1]);
        assert_eq!(batch, expected);
    }
}

async fn lookup_skill_keys(
    mysql: &impl Mysql,
    names: &[String],
) -> brz_mysql::MysqlResult<Vec<(String, i64)>> {
    let rows = repo::named_skills(mysql, names, repo::SkillScope::Personal(17)).await?;
    let mut keys: Vec<_> = rows
        .into_iter()
        .map(|(key, row)| (key, row.kinds_id))
        .collect();
    keys.sort_unstable();
    Ok(keys)
}
