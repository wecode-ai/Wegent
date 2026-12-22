// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Skill lookup and bot binding discovery.
pub(super) mod catalog;
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json};
use serde::{Deserialize, Serialize};

use super::auth::SkillDownloadUser;
use super::skill_download::SkillDownloadRepository;
use super::skills_unified::ordered_group_skill_ids;
use crate::ResourceLibraryState;
use crate::http_compat::FastApiError;
use crate::permissions::check_group_permission_for_names;
use crate::resource_library_listings::repository::{KindRow, quote_literal};
use crate::resource_library_listings::{
    repository::KIND_COLUMNS, skill_bindings::default_skill_ids_for_user,
};

#[derive(Deserialize)]
struct Params {
    name: Option<String>,
    namespace: Option<String>,
    task_id: Option<i64>,
    exact_match: Option<bool>,
    skip: Option<i64>,
    limit: Option<i64>,
    binding_namespace: Option<String>,
    binding_bot_id: Option<i64>,
}

#[derive(FromMysqlRow)]
struct SkillRow {
    kinds_id: i64,
    kinds_user_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_json: Json<Document>,
}

#[derive(Deserialize)]
struct Document {
    spec: DiscoverySpec,
}

fn version_text<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    use crate::resource_library_listings::models::JsonScalar;
    Ok(Option::<JsonScalar>::deserialize(d)?.map(|v| v.text()))
}

fn default_visibility() -> Option<bool> {
    Some(true)
}

// Never deserialize credentials, executable content or tool definitions.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverySpec {
    description: String,
    display_name: Option<String>,
    #[serde(skip_deserializing)]
    prompt: (),
    #[serde(default, deserialize_with = "version_text")]
    version: Option<String>,
    author: Option<String>,
    tags: Option<Vec<String>>,
    bind_shells: Option<Vec<String>>,
    #[serde(skip_deserializing)]
    config: (),
    #[serde(skip_deserializing)]
    tools: (),
    #[serde(skip_deserializing)]
    provider: (),
    #[serde(skip_deserializing)]
    runtime: (),
    #[serde(skip_deserializing)]
    mcp_servers: (),
    #[serde(default = "default_visibility")]
    visible: Option<bool>,
    #[serde(skip_deserializing)]
    source: (),
    #[serde(skip_deserializing)]
    capability: (),
}

#[derive(Serialize)]
struct Labels {
    id: String,
    user_id: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    name: String,
    namespace: String,
    display_name: (),
    labels: Labels,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Skill {
    api_version: String,
    kind: &'static str,
    metadata: Metadata,
    spec: SkillSpec,
    status: Option<Status>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillList {
    api_version: &'static str,
    kind: &'static str,
    items: Vec<Skill>,
}

const API_VERSION: &str = "agent.wecode.io/v1";
impl From<SkillRow> for Skill {
    fn from(row: SkillRow) -> Self {
        Self {
            api_version: API_VERSION.to_owned(),
            kind: "Skill",
            metadata: Metadata {
                name: row.kinds_name,
                namespace: row.kinds_namespace,
                display_name: (),
                labels: Labels {
                    id: row.kinds_id.to_string(),
                    user_id: row.kinds_user_id.to_string(),
                },
            },
            spec: SkillSpec::Discovery(row.kinds_json.0.spec),
            status: None,
        }
    }
}

fn id_predicate(ids: &[i64]) -> String {
    if ids.is_empty() {
        return "kinds.id IN (NULL) AND (1 != 1)".to_owned();
    }
    let list = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    format!("kinds.id IN ({list})")
}

/// The binding namespace grants access independently. Each additional target
/// must authorize the same skill before it can be offered for a shared binding.
fn group_conditions(mut predicates: Vec<String>, has_binding_group: bool) -> Vec<String> {
    let first_target = usize::from(has_binding_group);
    if predicates.len() > first_target + 1 {
        let targets = predicates.split_off(first_target);
        predicates.push(format!("({})", targets.join(") AND (")));
    }
    predicates
}

fn options_sql(user_id: i64, ids: &[i64], groups: &[String], skip: i64, limit: i64) -> String {
    let mut conditions = vec![
        format!("kinds.user_id = 0 OR kinds.user_id = {user_id} AND kinds.namespace = 'default'"),
        id_predicate(ids),
    ];
    conditions.extend_from_slice(groups);
    let permission = conditions.join(" OR ");
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = 'Skill' AND kinds.is_active IS true AND ({permission}) ORDER BY kinds.created_at DESC, kinds.id DESC \n LIMIT {skip}, {limit}"
    )
}

pub(super) async fn permitted(
    state: &ResourceLibraryState,
    user_id: i64,
    group: &str,
    role: &str,
) -> Result<bool, FastApiError> {
    let decisions = check_group_permission_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user_id,
        &[group.to_owned()],
        role,
    )
    .await
    .map_err(database_error)?;
    Ok(decisions.get(group).copied().unwrap_or(false))
}

async fn binding_namespace(
    state: &ResourceLibraryState,
    user_id: i64,
    query: &Params,
) -> Result<String, FastApiError> {
    let Some(bot_id) = query.binding_bot_id else {
        return Ok(query.binding_namespace.clone().unwrap_or_default());
    };
    let sql = format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.id = {bot_id} AND kinds.kind = 'Bot' AND kinds.is_active IS true \n LIMIT 1"
    );
    let bot: Option<KindRow> = state
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(database_error)?;
    let bot = bot.ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Bot not found"))?;
    if bot.kinds_user_id != user_id
        && (bot.kinds_namespace == "default"
            || !permitted(state, user_id, &bot.kinds_namespace, "Developer").await?)
    {
        return Err(FastApiError::detail(StatusCode::FORBIDDEN, "Access denied"));
    }
    Ok(bot.kinds_namespace)
}

fn database_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error,"skill discovery failed");
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn normalized_namespace(value: &str) -> &str {
    match value.trim() {
        "" => "default",
        name => name,
    }
}

fn normalized_targets(names: &[String]) -> Vec<&str> {
    let mut groups = Vec::new();
    for name in names.iter().map(|s| s.trim()) {
        if !name.is_empty() && name != "default" && !groups.contains(&name) {
            groups.push(name);
        }
    }
    groups
}
#[test]
fn repeated_target_groups_preserve_first_occurrence() {
    assert_eq!(
        normalized_targets(&[
            " b ".into(),
            "default".into(),
            "a".into(),
            "b".into(),
            "".into()
        ]),
        ["b", "a"]
    );
}
#[brz_http_server::get("/api/v1/kinds/skills")]
async fn list_skills(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SkillDownloadUser,
    query: Query<Params>,
    target_group_names: Vec<String>,
) -> Result<SkillList, FastApiError> {
    if target_group_names.len() > 100 {
        return Err(FastApiError::request_validation(vec![
            serde_json::json!({"type":"too_long","loc":["query","target_group_names"],"msg":format!("List should have at most 100 items after validation, not {}",target_group_names.len()),"input":target_group_names,"ctx":{"field_type":"List","max_length":100,"actual_length":target_group_names.len()}}),
        ]));
    }
    let skip = query.skip.unwrap_or(0);
    let limit = query.limit.unwrap_or(100);
    if skip < 0 || !(1..=100).contains(&limit) || query.binding_bot_id.is_some_and(|id| id < 1) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid pagination",
        ));
    }
    let user_id = i64::from(user.id);
    if query.binding_namespace.is_none() && query.binding_bot_id.is_none() {
        let items = lookup(state, user.id, &query, skip, limit)
            .await
            .map_err(database_error)?;
        return Ok(SkillList {
            api_version: API_VERSION,
            kind: "SkillList",
            items,
        });
    }
    let raw_namespace = binding_namespace(state, user_id, &query).await?;
    let namespace = normalized_namespace(&raw_namespace);
    let mut groups = Vec::new();
    if namespace != "default" {
        if !permitted(state, user_id, namespace, "Reporter").await? {
            return Err(FastApiError::detail(
                StatusCode::FORBIDDEN,
                format!("Group access denied: {namespace}"),
            ));
        }
        groups.push(namespace);
    }
    let mut denied = Vec::new();
    for group in normalized_targets(&target_group_names) {
        if !permitted(state, user_id, group, "Reporter").await? {
            denied.push(group);
        }
        groups.push(group);
    }
    if !denied.is_empty() {
        denied.sort_unstable();
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            format!("Group access denied: {}", denied.join(", ")),
        ));
    }
    let ids = default_skill_ids_for_user(state, user_id)
        .await
        .map_err(database_error)?;
    let mut predicates = Vec::new();
    for group in groups {
        let name = quote_literal(group);
        if let Some(previous) = predicates.first().filter(|_| group == namespace) {
            predicates.push(String::clone(previous));
            continue;
        }
        let mut ids = Vec::new();
        if permitted(state, user_id, group, "Reporter").await? {
            for id in ordered_group_skill_ids(&state.mysql, &[group.to_owned()])
                .await
                .map_err(database_error)?
            {
                ids.push(i64::from(id));
            }
        }
        predicates.push(format!(
            "kinds.namespace = {name} OR {}",
            id_predicate(&ids)
        ));
    }
    let predicates = group_conditions(predicates, namespace != "default");
    let rows: Vec<SkillRow> = state
        .mysql
        .fetch_all(options_sql(user_id, &ids, &predicates, skip, limit), ())
        .await
        .map_err(database_error)?;
    Ok(SkillList {
        api_version: API_VERSION,
        kind: "SkillList",
        items: rows.into_iter().map(Skill::from).collect(),
    })
}

#[derive(Serialize)]
#[serde(untagged)]
enum SkillSpec {
    Discovery(DiscoverySpec),
    Full(Box<FullSpec>),
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FullSpec {
    description: String,
    display_name: Option<String>,
    prompt: Option<String>,
    #[serde(default, deserialize_with = "version_text")]
    version: Option<String>,
    author: Option<String>,
    tags: Option<Vec<String>>,
    bind_shells: Option<Vec<String>>,
    config: Option<brz_json::OpaqueJson>,
    tools: Option<brz_json::OpaqueJson>,
    provider: Option<brz_json::OpaqueJson>,
    runtime: Option<brz_json::OpaqueJson>,
    mcp_servers: Option<brz_json::OpaqueJson>,
    #[serde(default = "default_visibility")]
    visible: Option<bool>,
    source: Option<SkillSource>,
    capability: Option<brz_json::OpaqueJson>,
}

#[derive(Deserialize, Serialize)]
struct SkillSource {
    #[serde(rename = "type", default = "upload_source")]
    kind: String,
    repo_url: Option<String>,
    skill_path: Option<String>,
    provider_key: Option<String>,
    skill_key: Option<String>,
    original_skill_key: Option<String>,
    imported_at: Option<String>,
}

fn upload_source() -> String {
    "upload".into()
}

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Status {
    state: Option<String>,
    message: Option<String>,
    file_size: Option<i64>,
    file_hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FullDocument {
    api_version: Option<String>,
    spec: FullSpec,
    status: Option<Status>,
}

#[derive(FromMysqlRow)]
struct FullRow {
    kinds_id: i64,
    kinds_user_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_json: Json<FullDocument>,
}

impl From<FullRow> for Skill {
    fn from(row: FullRow) -> Self {
        let document = row.kinds_json.0;
        let mut status = document.status.unwrap_or_default();
        status.state.get_or_insert_with(|| "Available".to_owned());
        Self {
            api_version: document
                .api_version
                .unwrap_or_else(|| API_VERSION.to_owned()),
            kind: "Skill",
            metadata: Metadata {
                name: row.kinds_name,
                namespace: row.kinds_namespace,
                display_name: (),
                labels: Labels {
                    id: row.kinds_id.to_string(),
                    user_id: row.kinds_user_id.to_string(),
                },
            },
            spec: SkillSpec::Full(Box::new(document.spec)),
            status: Some(status),
        }
    }
}

async fn by_name(
    state: &ResourceLibraryState,
    owner: Option<i32>,
    name: &str,
    namespace: &str,
) -> brz_mysql::MysqlResult<Option<FullRow>> {
    let user = owner
        .map(|id| format!("kinds.user_id = {id} AND "))
        .unwrap_or_default();
    let name = quote_literal(name);
    let namespace = quote_literal(namespace);
    state.mysql.fetch_optional(format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {user}kinds.kind = 'Skill' AND kinds.name = {name} AND kinds.namespace = {namespace} AND kinds.is_active = true LIMIT 1"),()).await
}

async fn lookup(
    state: &ResourceLibraryState,
    user_id: i32,
    query: &Params,
    skip: i64,
    limit: i64,
) -> brz_mysql::MysqlResult<Vec<Skill>> {
    let namespace = query.namespace.as_deref().unwrap_or("default");
    let Some(name) = query.name.as_deref().filter(|n| !n.is_empty()) else {
        let namespace = quote_literal(namespace);
        let base = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} AND kinds.kind = 'Skill' AND kinds.namespace = {namespace} AND kinds.is_active = true ORDER BY kinds.created_at DESC"
        );
        #[derive(FromMysqlRow)]
        struct Count {
            #[mysql(rename = "count_1")]
            _total: i64,
        }
        let _: Count = state
            .mysql
            .fetch_one(
                format!("SELECT count(*) AS count_1 FROM ({base}) AS anon_1"),
                (),
            )
            .await?;
        let rows: Vec<FullRow> = state
            .mysql
            .fetch_all(format!("{base} LIMIT {skip}, {limit}"), ())
            .await?;
        return Ok(rows.into_iter().map(Skill::from).collect());
    };
    let exact = query.exact_match.unwrap_or(false);
    let mut row = by_name(
        state,
        Some(user_id),
        name,
        if exact { namespace } else { "default" },
    )
    .await?;
    if !exact {
        if row.is_none() && namespace != "default" {
            row = by_name(state, None, name, namespace).await?;
        }
        let tasks = SkillDownloadRepository::new(&state.mysql, state.task_store.as_ref());
        if row.is_none()
            && let Some(task_id) = query.task_id.filter(|id| *id != 0)
            && tasks.is_task_member(task_id, user_id).await?
            && let Some(task) = tasks.get_task_by_states(task_id).await?
            && let Some(owner) = task
                .team_owner_user_id()
                .filter(|id| *id != 0 && *id != user_id)
        {
            row = by_name(state, Some(owner), name, "default").await?;
        }
        if row.is_none() {
            row = by_name(state, Some(0), name, "default").await?;
        }
    }
    Ok(row.into_iter().map(Skill::from).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn full_skill_source_includes_absent_optional_fields_as_null() {
        let spec: FullSpec = serde_json::from_str(r#"{"description":"demo","source":{}}"#).unwrap();
        let body = serde_json::to_value(spec).unwrap();
        assert_eq!(
            body["source"],
            serde_json::json!({"type":"upload","repo_url":null,"skill_path":null,
        "provider_key":null,"skill_key":null,"original_skill_key":null,"imported_at":null})
        );
    }

    #[test]
    fn discovery_excludes_private_fields() {
        let doc:Document=serde_json::from_str(r#"{"spec":{"description":"example","prompt":"private","mcpServers":{"token":"private"},"bindShells":["Chat"]}}"#).unwrap();
        let spec = serde_json::to_value(doc.spec).unwrap();
        assert_eq!(spec["visible"], true);
        assert_eq!(spec["bindShells"][0], "Chat");
        assert!(!spec.to_string().contains("private"));
        assert!(spec.get("mcpServers").unwrap().is_null());
    }
    #[test]
    fn skill_option_projects_labels_and_defaults() {
        let row = SkillRow {
            kinds_id: 5,
            kinds_user_id: 7,
            kinds_name: "example".into(),
            kinds_namespace: "default".into(),
            kinds_json: Json(
                serde_json::from_str(r#"{"spec":{"description":"example","version":2.0}}"#)
                    .unwrap(),
            ),
        };
        let body = serde_json::to_value(Skill::from(row)).unwrap();
        assert_eq!(
            body["metadata"]["labels"],
            serde_json::json!({"id":"5","user_id":"7"})
        );
        assert_eq!(body["spec"]["version"], "2.0");
        assert_eq!(body["apiVersion"], API_VERSION);
        assert!(body.get("status").unwrap().is_null());
    }
    #[test]
    fn binding_namespace_defaults_after_trimming() {
        assert_eq!(normalized_namespace(" default "), "default");
        assert_eq!(normalized_namespace("  "), "default");
        assert_eq!(normalized_namespace(" team "), "team");
    }

    #[test]
    fn target_groups_intersect_without_restricting_the_binding_namespace() {
        let a = "a OR b".to_string();
        let b = "c OR d".to_string();
        let targets = group_conditions(vec![a.clone(), b.clone()], false);
        assert_eq!(targets, ["(a OR b) AND (c OR d)"]);
        let bound = group_conditions(vec![a.clone(), a.clone(), b.clone()], true);
        assert!(
            options_sql(7, &[], &bound, 0, 10)
                .contains(" OR a OR b OR (a OR b) AND (c OR d)) ORDER BY")
        );
        assert_eq!(
            group_conditions(vec![a.clone(), b], true),
            ["a OR b", "c OR d"]
        );
        assert_eq!(group_conditions(vec![a], false), ["a OR b"]);
    }
    #[test]
    fn discovery_permissions_before_page() {
        assert!(
            options_sql(7, &[], &[], 0, 100).contains("kinds.id IN (NULL) AND (1 != 1)) ORDER BY")
        );
        assert!(options_sql(7, &[2, 8], &[], 3, 4).contains(
            "kinds.id IN (2, 8)) ORDER BY kinds.created_at DESC, kinds.id DESC \n LIMIT 3, 4"
        ));
    }
}
