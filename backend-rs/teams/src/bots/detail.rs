// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/bots/{bot_id}` — one Bot with its related user
//! (`app.api.endpoints.adapter.bots.get_bot` ->
//! `bot_kinds_service.get_bot_detail`).
//!
//! The recorded exchange only exercises authentication, so the success path
//! mirrors the source reads without recorded SQL evidence: the Bot `kinds`
//! row, ownership/namespace permission, the Ghost/Shell/Model component
//! lookups, and the viewer's `users` row for the `user` field.

use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json};
use chrono::NaiveDateTime;
use serde::Serialize;
use wegent_access::permissions::effective_roles_for_names;
use wegent_identity::auth::SessionUser;
use wegent_identity::user_reader::{USER_BY_ID_QUERY, users_projection};
use wegent_resource_store::owned_kind::OwnedKindRow;
use wegent_resource_store::shell_resolution;

use crate::TeamsState;
use crate::bots::conversion::{self, BotItem};
use crate::bots::repository::BotRow;
use crate::http_compat::FastApiError;
use crate::teams::teams_repository::KindRow;

/// The full-Bot `kinds` projection (`db.query(Kind)`).
const KIND_COLUMNS: &str = "kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
     kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, \
     kinds.created_at AS kinds_created_at, kinds.updated_at AS kinds_updated_at";

/// `BotDetail` (`app.schemas.bot`), in the pydantic declaration order.
#[derive(Serialize)]
struct BotDetail {
    id: i64,
    name: String,
    namespace: String,
    shell_name: String,
    shell_type: String,
    agent_config: brz_json::RawJson,
    system_prompt: String,
    mcp_servers: brz_json::RawJson,
    plugins: brz_json::RawJson,
    capability_mode: String,
    execution_policy: Option<conversion::ExecutionPolicy>,
    model_policy: Option<conversion::ModelPolicy>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_legacy_model_ref: bool,
    inherit_base_capabilities: bool,
    default_knowledge_base_refs: brz_json::RawJson,
    skills: brz_json::RawJson,
    skill_refs: brz_json::RawJson,
    preload_skills: brz_json::RawJson,
    preload_skill_refs: brz_json::RawJson,
    is_active: bool,
    created_at: String,
    updated_at: String,
    user: Option<UserInDb>,
    secondary_model_name: Option<String>,
    secondary_model_namespace: Option<String>,
}

impl BotDetail {
    fn from_item(item: BotItem, user: Option<UserInDb>) -> Self {
        Self {
            id: item.id,
            name: item.name,
            namespace: item.namespace,
            shell_name: item.shell_name,
            shell_type: item.shell_type,
            agent_config: item.agent_config,
            system_prompt: item.system_prompt,
            mcp_servers: item.mcp_servers,
            plugins: item.plugins,
            capability_mode: item.capability_mode,
            execution_policy: item.execution_policy,
            model_policy: item.model_policy,
            has_legacy_model_ref: item.has_legacy_model_ref,
            inherit_base_capabilities: item.inherit_base_capabilities,
            default_knowledge_base_refs: item.default_knowledge_base_refs,
            skills: item.skills,
            skill_refs: item.skill_refs,
            preload_skills: item.preload_skills,
            preload_skill_refs: item.preload_skill_refs,
            is_active: item.is_active,
            created_at: item.created_at,
            updated_at: item.updated_at,
            user,
            secondary_model_name: item.secondary_model_name,
            secondary_model_namespace: item.secondary_model_namespace,
        }
    }
}

/// Pydantic `UserInDB` serialization of the viewer row (the source assigns the
/// current user, not the Bot owner, to `BotDetail.user`).
#[derive(Serialize)]
struct UserInDb {
    user_name: String,
    email: Option<String>,
    is_active: bool,
    id: i32,
    git_info: Option<serde_json::Value>,
    preferences: Option<serde_json::Value>,
    role: String,
    auth_source: String,
    weibo_uid: Option<String>,
    weibo_screen_name: Option<String>,
    weibo_avatar_url: Option<String>,
    weibo_bound_at: Option<String>,
    created_at: String,
    updated_at: String,
    admin_setup_completed: Option<bool>,
}

#[derive(FromMysqlRow)]
struct UserRow {
    #[mysql(rename = "users_id")]
    id: i32,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
    #[mysql(rename = "users_is_active")]
    is_active: i8,
    #[mysql(rename = "users_role")]
    role: String,
    #[mysql(rename = "users_auth_source")]
    auth_source: String,
    #[mysql(rename = "users_git_info")]
    git_info: Json<OpaqueJson>,
    #[mysql(rename = "users_preferences")]
    preferences: String,
    #[mysql(rename = "users_created_at")]
    created_at: NaiveDateTime,
    #[mysql(rename = "users_updated_at")]
    updated_at: NaiveDateTime,
}

impl UserRow {
    fn into_view(self) -> UserInDb {
        UserInDb {
            user_name: self.user_name,
            email: self.email,
            is_active: self.is_active != 0,
            id: self.id,
            git_info: parse_optional_json(self.git_info.0),
            preferences: parse_preferences(&self.preferences),
            role: self.role,
            auth_source: self.auth_source,
            weibo_uid: None,
            weibo_screen_name: None,
            weibo_avatar_url: None,
            weibo_bound_at: None,
            created_at: pydantic_datetime(self.created_at),
            updated_at: pydantic_datetime(self.updated_at),
            admin_setup_completed: None,
        }
    }
}

fn parse_optional_json(value: OpaqueJson) -> Option<serde_json::Value> {
    match value.to_value() {
        serde_json::Value::Null => None,
        other => Some(other),
    }
}

/// `UserInDB.parse_preferences`: an empty string/object/null is `None`.
fn parse_preferences(raw: &str) -> Option<serde_json::Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return None;
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(serde_json::Value::Object(object)) if object.is_empty() => None,
        Ok(serde_json::Value::Null) => None,
        Ok(value) => Some(value),
        Err(_) => None,
    }
}

fn pydantic_datetime(value: NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_micros() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
    }
}

fn database_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "bot detail dependency failure");
    FastApiError::internal()
}

fn not_found() -> FastApiError {
    FastApiError::not_found("Bot not found")
}

#[brz_http_server::get("/api/bots/:bot_id", group = teams)]
async fn get_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] current_user: SessionUser,
    bot_id: i64,
) -> Result<BotDetail, FastApiError> {
    let viewer = i64::from(current_user.id);
    let bot: BotRow = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Bot' AND kinds.is_active = true LIMIT 1"
            ),
            (bot_id,),
        )
        .await
        .map_err(database_error)?
        .ok_or_else(not_found)?;
    require_bot_permission(state, &bot, viewer).await?;
    let spec = conversion::bot_spec(&bot.json.0);
    let (ghost, shell, model) = components(state, &bot, &spec, viewer).await?;
    let item = conversion::bot_item(&bot, ghost.as_ref(), shell.as_ref(), model.as_ref());
    let user: Option<UserRow> = state
        .mysql
        .fetch_optional(USER_BY_ID_QUERY, (viewer,))
        .await
        .map_err(database_error)?;
    Ok(BotDetail::from_item(item, user.map(UserRow::into_view)))
}

/// `_require_bot_permission(..., Developer)`.
async fn require_bot_permission(
    state: &TeamsState,
    bot: &BotRow,
    user_id: i64,
) -> Result<(), FastApiError> {
    if bot.user_id == user_id {
        return Ok(());
    }
    if bot.namespace != "default" {
        let roles = effective_roles_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            user_id,
            std::slice::from_ref(&bot.namespace),
            false,
        )
        .await
        .map_err(database_error)?;
        if roles.first().is_some_and(|(_, role)| {
            wegent_access::group_membership::has_permission(role, "Developer")
        }) {
            return Ok(());
        }
    }
    Err(FastApiError::forbidden("Access denied"))
}

/// `_get_bot_components`: Ghost by name/namespace, Shell through
/// `get_shell_by_name`, Model through the owner's private then public lookup.
async fn components(
    state: &TeamsState,
    bot: &BotRow,
    spec: &conversion::BotSpec,
    viewer: i64,
) -> Result<(Option<KindRow>, Option<KindRow>, Option<KindRow>), FastApiError> {
    let is_group = bot.namespace != "default";
    let ghost = match &spec.ghost_ref {
        Some(reference) => {
            let name = reference.name.clone().unwrap_or_default();
            let namespace = reference.namespace_or_default();
            let sql = if is_group {
                format!(
                    "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Ghost' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true LIMIT 1"
                )
            } else {
                format!(
                    "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Ghost' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true AND kinds.user_id = ? LIMIT 1"
                )
            };
            if is_group {
                state
                    .mysql
                    .fetch_optional(sql.as_str(), (name, namespace))
                    .await
                    .map_err(database_error)?
            } else {
                state
                    .mysql
                    .fetch_optional(sql.as_str(), (name, namespace, bot.user_id))
                    .await
                    .map_err(database_error)?
            }
        }
        None => None,
    };

    let shell: Option<OwnedKindRow> = match &spec.shell_ref {
        Some(reference) => {
            let name = reference.name.clone().unwrap_or_default();
            let namespace = reference.namespace_or_default();
            let owner = bot.user_id;
            let mut found =
                shell_resolution::personal_shell(&state.mysql, &name, owner, &namespace)
                    .await
                    .map_err(database_error)?;
            if found.is_none() {
                found = shell_resolution::referenced_shell(&state.mysql, &name, owner, &namespace)
                    .await
                    .map_err(database_error)?;
            }
            if found.is_none()
                && namespace != "default"
                && group_member(state, owner, &namespace).await?
            {
                found = shell_resolution::group_shell(&state.mysql, &name, &namespace)
                    .await
                    .map_err(database_error)?;
            }
            if found.is_none() {
                found = shell_resolution::public_shell(&state.mysql, &name)
                    .await
                    .map_err(database_error)?;
            }
            found
        }
        None => None,
    };

    let model: Option<KindRow> = match &spec.model_ref {
        Some(reference) => {
            let name = reference.name.clone().unwrap_or_default();
            let namespace = reference.namespace_or_default();
            resolve_model(state, &name, &namespace, bot.user_id, viewer).await?
        }
        None => None,
    };

    Ok((
        ghost,
        shell.map(|row| KindRow {
            kinds_id: row.id,
            kinds_user_id: row.user_id,
            kinds_name: row.name,
            kinds_namespace: row.namespace,
            kinds_json: Json(row.json.0.into()),
        }),
        model,
    ))
}

async fn group_member(
    state: &TeamsState,
    user_id: i64,
    namespace: &str,
) -> Result<bool, FastApiError> {
    let roles = effective_roles_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user_id,
        &[namespace.to_string()],
        true,
    )
    .await
    .map_err(database_error)?;
    Ok(!roles.is_empty())
}

/// `_get_model_by_name`: the owner's private Model in the reference namespace,
/// then the public Model with its `allowedUsers` whitelist.
async fn resolve_model(
    state: &TeamsState,
    name: &str,
    namespace: &str,
    owner_id: i64,
    viewer: i64,
) -> Result<Option<KindRow>, FastApiError> {
    if namespace != "default" {
        let groups = wegent_access::permissions::user_groups(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            owner_id,
        )
        .await
        .map_err(database_error)?;
        return group_model(&state.mysql, name, namespace, groups)
            .await
            .map_err(database_error);
    }
    let private: Option<KindRow> = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active IS true LIMIT 1"
            ),
            (owner_id, name, namespace),
        )
        .await
        .map_err(database_error)?;
    if private.is_some() {
        return Ok(private);
    }
    let public: Option<KindRow> = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active IS true LIMIT 1"
            ),
            (name, namespace),
        )
        .await
        .map_err(database_error)?;
    let Some(public) = public else {
        return Ok(None);
    };
    let viewer_name: Option<String> = {
        #[derive(FromMysqlRow)]
        struct ViewerName {
            users_user_name: String,
        }
        let row: Option<ViewerName> = state
            .mysql
            .fetch_optional(
                format!(
                    "SELECT {} FROM users WHERE users.id = ? LIMIT 1",
                    users_projection()
                ),
                (viewer,),
            )
            .await
            .map_err(database_error)?;
        row.map(|row| row.users_user_name)
    };
    Ok(wegent_access::public_models::allowed_for_user_name(
        &public.kinds_json.0,
        viewer_name.as_deref(),
    )
    .then_some(public))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_bot_is_registered() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| { *path == "/api/bots/:bot_id" && methods & (1 << 1) != 0 })
        );
    }

    #[test]
    fn detail_serializes_the_bot_detail_field_order() {
        let item = BotItem {
            id: 1,
            user_id: 2,
            name: "bot".into(),
            namespace: "default".into(),
            shell_name: "ClaudeCode".into(),
            shell_type: "ClaudeCode".into(),
            agent_config: brz_json::to_raw_value(&serde_json::json!({})).unwrap(),
            system_prompt: String::new(),
            mcp_servers: brz_json::to_raw_value(&serde_json::json!({})).unwrap(),
            plugins: brz_json::to_raw_value(&serde_json::json!([])).unwrap(),
            capability_mode: "manual".into(),
            execution_policy: None,
            model_policy: None,
            has_legacy_model_ref: false,
            inherit_base_capabilities: false,
            default_knowledge_base_refs: brz_json::to_raw_value(&serde_json::json!([])).unwrap(),
            skills: brz_json::to_raw_value(&serde_json::json!([])).unwrap(),
            skill_refs: brz_json::to_raw_value(&serde_json::json!({})).unwrap(),
            preload_skills: brz_json::to_raw_value(&serde_json::json!([])).unwrap(),
            preload_skill_refs: brz_json::to_raw_value(&serde_json::json!({})).unwrap(),
            is_active: true,
            created_at: "2026-01-01T00:00:00".into(),
            updated_at: "2026-01-01T00:00:00".into(),
            secondary_model_name: None,
            secondary_model_namespace: None,
        };
        let rendered = serde_json::to_value(BotDetail::from_item(item, None)).unwrap();
        let keys: Vec<_> = rendered.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            keys,
            [
                "id",
                "name",
                "namespace",
                "shell_name",
                "shell_type",
                "agent_config",
                "system_prompt",
                "mcp_servers",
                "plugins",
                "capability_mode",
                "execution_policy",
                "model_policy",
                "inherit_base_capabilities",
                "default_knowledge_base_refs",
                "skills",
                "skill_refs",
                "preload_skills",
                "preload_skill_refs",
                "is_active",
                "created_at",
                "updated_at",
                "user",
                "secondary_model_name",
                "secondary_model_namespace",
            ]
        );
        assert!(rendered.get("user_id").is_none());
    }

    #[test]
    fn preferences_parse_matches_user_in_db() {
        assert!(parse_preferences("").is_none());
        assert!(parse_preferences("null").is_none());
        assert!(parse_preferences("{}").is_none());
        assert_eq!(
            parse_preferences("{\"theme\":\"dark\"}").unwrap()["theme"],
            "dark"
        );
    }
}

/// ExecutionCapabilityLookup.group and .referenced resolve names under the
/// database collation. A reference into a different visible group must never
/// authorize this Bot's Model.
pub(crate) async fn group_model(
    mysql: &brz_mysql::MysqlService,
    name: &str,
    namespace: &str,
    mut groups: Vec<String>,
) -> brz_mysql::MysqlResult<Option<KindRow>> {
    use wegent_resource_store::kind_rows as lookup;

    let Some(index) = groups.iter().position(|entry| entry == namespace) else {
        return Ok(None);
    };
    groups[..=index].rotate_right(1);
    let names = [name.to_owned()];
    let direct = lookup::named_kind_rows_statement(
        &names,
        "kinds.kind = 'Model' AND kinds.namespace IN (?)",
    );
    if let Some(model) = mysql.fetch_optional(direct, (namespace,)).await? {
        return Ok(Some(model));
    }
    let targets: Vec<(i64, String)> = mysql
        .fetch_all(lookup::namespace_ids_by_names_statement(&groups), ())
        .await?;
    let Some((id, _)) = targets.iter().find(|(_, group)| group == namespace) else {
        return Ok(None);
    };
    let requested = id.to_string();
    let scope = targets.iter().map(|(id, _)| *id).collect::<Vec<_>>();
    let statement = lookup::referenced_namespace_listing_statement("Model", &scope);
    let references = lookup::referenced_listing(mysql, &statement, vec![]).await?;
    let mut sources = Vec::new();
    for (id, _) in &targets {
        let target = id.to_string();
        for entry in &references {
            if entry.entity_type == "namespace"
                && entry.entity_id == target
                && !sources.contains(&entry.kind.id)
            {
                sources.push(entry.kind.id);
            }
        }
    }
    if sources.is_empty() {
        return Ok(None);
    }
    let statement = lookup::named_reference_match_statement(&names, &sources);
    let candidates: Vec<KindRow> = mysql.fetch_all(statement, ()).await?;
    Ok(candidates.into_iter().find(|model| {
        references.iter().any(|entry| {
            entry.entity_type == "namespace"
                && entry.entity_id == requested
                && entry.kind.id == model.kinds_id
        })
    }))
}

#[cfg(test)]
#[tokio::test]
async fn group_model_requires_membership_and_a_reference_into_the_requested_namespace() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
    let database = MysqlRows::start_results(|sql| {
        if sql.contains("FROM namespace") {
            let first = vec![
                ("namespace_id", I64(1)),
                ("namespace_name", Text("open".into())),
            ];
            let second = vec![
                ("namespace_id", I64(2)),
                ("namespace_name", Text("team".into())),
            ];
            return (first.clone(), vec![first, second]);
        }
        let row = |id| {
            vec![
                ("kinds_id", I64(id)),
                ("kinds_user_id", I64(7)),
                ("kinds_kind", Text("Model".into())),
                ("kinds_name", Text("GPT".into())),
                ("kinds_namespace", Text("default".into())),
                ("kinds_json", Text("{}".into())),
                ("kinds_is_active", I8(1)),
                ("kinds_created_at", DateTime),
                ("kinds_updated_at", DateTime),
            ]
        };
        if sql.contains("FROM resource_members") {
            let share = |id, target: &str| {
                let mut cols = vec![
                    ("entity_type", Text("namespace".into())),
                    ("entity_id", Text(target.into())),
                ];
                cols.extend(row(id));
                cols
            };
            return (share(10, "1"), vec![share(10, "1"), share(11, "2")]);
        }
        let matched = if sql.contains("kinds.id IN") {
            vec![row(10), row(11)]
        } else {
            vec![]
        };
        (row(10), matched)
    })
    .await;
    let groups = vec!["open".to_string(), "team".to_string()];
    assert!(
        group_model(&database.mysql, "gpt", "hidden", groups.clone())
            .await
            .unwrap()
            .is_none()
    );
    assert!(database.queries().is_empty());
    let model = group_model(&database.mysql, "gpt", "team", groups)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(model.kinds_id, 11);
    assert_eq!(database.queries().len(), 4);
}
