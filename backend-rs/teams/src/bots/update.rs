// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bot edits, component validation and ORM-style post-commit refresh.
mod policies;
use super::{
    base_ghost::base_ghost,
    conversion::{BotItem, bot_item, bot_keys, bot_spec},
    repository::BotRow,
    update_skills,
};
use crate::{
    TeamsState,
    auth::SessionUser,
    http_compat::FastApiError,
    sql_support::quote_sql_literal,
    teams::{public_model_access::allowed_public_models, teams_repository::KindRow},
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};
use wegent_access::permissions::check_group_permission_for_names;
use wegent_python_compat::py_json::python_dumps;
use wegent_resource_store::{
    owned_kind::{KIND_COLUMNS, OwnedKindRow},
    shell_resolution::referenced_shell,
};

pub(super) fn bad(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}
pub(super) fn db(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error,"Bot update failed");
    FastApiError::unhandled()
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct Update {
    team_id: Option<i64>,
    model_id: Option<i64>,
    secondary_model_id: Option<i64>,
    secondary_model_name: Option<String>,
    secondary_model_namespace: Option<String>,
    name: Option<String>,
    shell_name: Option<String>,
    agent_config: Option<Value>,
    system_prompt: Option<String>,
    mcp_servers: Option<serde_json::Map<String, Value>>,
    plugins: Option<Vec<Value>>,
    capability_mode: Option<String>,
    inherit_base_capabilities: Option<bool>,
    default_knowledge_base_refs: Option<Vec<Value>>,
    skills: Option<Vec<String>>,
    skill_refs: Value,
    preload_skills: Option<Vec<String>>,
    preload_skill_refs: Value,
    target_group_names: Option<Vec<String>>,
}

#[brz_http_server::put("/api/bots/:bot_id", group = teams)]
async fn update_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] current_user: SessionUser,
    bot_id: i64,
    body: Value,
) -> Result<BotItem, FastApiError> {
    let update: Update = serde_json::from_value(body.clone())
        .map_err(|e| FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    let user = current_user.id as i64;
    let bot = editable_bot(state, user, bot_id, update.team_id).await?;
    apply_update(state, &current_user, bot, update, &body).await
}

async fn editable_bot(
    state: &TeamsState,
    user: i64,
    bot_id: i64,
    team_id: Option<i64>,
) -> Result<BotRow, FastApiError> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Bot' AND kinds.is_active = true LIMIT 1"
    );
    let bot: BotRow = state
        .mysql
        .fetch_optional(sql.as_str(), (bot_id,))
        .await
        .map_err(db)?
        .ok_or_else(|| FastApiError::not_found("Bot not found"))?;
    if let Some(team_id) = team_id
        && crate::teams::team_detail::can_edit_bot_through_team(state, &bot, user, team_id).await?
    {
        return Ok(bot);
    }
    if bot.user_id != user
        && (bot.namespace == "default"
            || check_group_permission_for_names(
                &state.mysql,
                &state.entity_resolvers,
                state.redis.as_ref(),
                user,
                std::slice::from_ref(&bot.namespace),
                "Developer",
            )
            .await
            .map_err(db)?
            .get(&bot.namespace)
                != Some(&true))
    {
        return Err(FastApiError::forbidden("Access denied"));
    }
    Ok(bot)
}

async fn apply_update(
    state: &TeamsState,
    editor: &SessionUser,
    bot: BotRow,
    update: Update,
    body: &Value,
) -> Result<BotItem, FastApiError> {
    let user = i64::from(editor.id);
    let name = update.name.as_deref().unwrap_or(&bot.name);
    let rename = name != bot.name;
    if rename {
        let mut sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Bot' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true AND kinds.id != ?"
        );
        if bot.namespace == "default" {
            sql.push_str(&format!(" AND kinds.user_id = {}", bot.user_id))
        }
        sql.push_str(" LIMIT 1");
        let conflict: Option<BotRow> = state
            .mysql
            .fetch_optional(sql.as_str(), (name, bot.namespace.as_str(), bot.id))
            .await
            .map_err(db)?;
        if conflict.is_some() {
            return Err(bad("Bot name already exists, please modify the name"));
        }
    }
    let (ghost_key, shell_key, model_key) = bot_keys(&bot_spec(&bot.json.0));
    let (ghost_name, ghost_ns) = ghost_key.ok_or_else(FastApiError::unhandled)?;
    let mut sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'Ghost' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true"
    );
    if bot.namespace == "default" {
        sql.push_str(&format!(" AND kinds.user_id = {}", bot.user_id))
    }
    sql.push_str(" LIMIT 1");
    let ghost: Option<OwnedKindRow> = state
        .mysql
        .fetch_optional(sql.as_str(), (ghost_name, ghost_ns))
        .await
        .map_err(db)?;
    let (shell_name, shell_ns) = shell_key.ok_or_else(FastApiError::unhandled)?;
    let mut shell = resolve_shell(state, bot.user_id, &shell_name, &shell_ns).await?;
    let mut model = if let Some((name, ns)) = model_key {
        resolve_model(state, bot.user_id, user, &name, &ns, None).await?
    } else {
        None
    };
    if let Some(refs) = &update.default_knowledge_base_refs {
        let previous = ghost
            .as_ref()
            .map(|g| &g.json.0["spec"]["defaultKnowledgeBaseRefs"])
            .unwrap_or(&Value::Null);
        let added = super::create::added_libraries(refs, previous, user == bot.user_id)?;
        super::create::check_libraries(state, user, &bot.namespace, &added).await?;
    }
    let mut doc = bot.json.0.to_value();
    doc["metadata"]["name"] = json!(name);
    if let Some(next) = &update.shell_name {
        let existing = if next == &shell_name {
            let ns = if shell_ns.is_empty() {
                "default"
            } else {
                &shell_ns
            };
            resolve_shell(state, bot.user_id, next, ns)
                .await?
                .filter(|row| ns == "default" || row.user_id != 0 || row.namespace != "default")
        } else {
            None
        };
        shell = if existing.is_some() {
            existing
        } else {
            let ns = super::create::lookup::shell_scope(state, user, next)
                .await
                .map_err(|err| {
                    if user != bot.user_id && err.status() == StatusCode::BAD_REQUEST {
                        FastApiError::forbidden("Shell access denied")
                    } else {
                        err
                    }
                })?;
            if user != bot.user_id {
                let editor = resolve_shell(state, user, next, &ns).await?;
                let owner = resolve_shell(state, bot.user_id, next, &ns).await?;
                if !matches!((editor,owner),(Some(a),Some(b)) if a.id == b.id) {
                    return Err(FastApiError::forbidden(
                        "Shell is unavailable in the Bot owner's scope",
                    ));
                }
            }
            doc["spec"]["shellRef"] = json!({"name":next,"namespace":ns});
            resolve_shell(state, bot.user_id, next, &ns).await?
        };
    }
    let mut obsolete = None;
    let mut custom = None;
    if let Some(config) = &update.agent_config
        && body["execution_policy"].is_null()
    {
        let fields = config
            .as_object()
            .ok_or_else(|| bad("Invalid model configuration"))?;
        if fields.contains_key("bind_model")
            && fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "bind_model" | "bind_model_type" | "bind_model_namespace"
                )
            })
        {
            let selected = config["bind_model"]
                .as_str()
                .ok_or_else(|| bad("A predefined model is required"))?;
            let kind = config["bind_model_type"].as_str();
            let ns = config["bind_model_namespace"]
                .as_str()
                .filter(|ns| !ns.is_empty())
                .unwrap_or(if kind == Some("group") {
                    &bot.namespace
                } else {
                    "default"
                });
            let selection = Selection {
                name: selected,
                ns,
                kind,
                id: update.model_id,
            };
            let resolved = selection
                .resolve(state, &bot, user, &doc["spec"]["modelRef"])
                .await?;
            if let Some(old) = model.as_ref()
                && dedicated_custom_model(
                    old.kinds_user_id,
                    bot.user_id,
                    &old.kinds_name,
                    name,
                    selected,
                    old.kinds_json.0.to_value()["spec"]["isCustomConfig"].as_bool() == Some(true),
                )
            {
                obsolete = model.take();
            }
            model = Some(resolved);
            doc["spec"]["modelRef"] = json!({"name":selected,"namespace":ns});
        } else {
            let row = model
                .as_ref()
                .filter(|row| {
                    row.kinds_name == format!("{name}-model")
                        && row.kinds_namespace == bot.namespace
                        && row.kinds_user_id == bot.user_id
                })
                .ok_or_else(|| bad("Dedicated model not found"))?;
            custom = Some(custom_document(row.kinds_json.0.to_value(), fields.clone()));
        }
    }
    if let Some(mode) = &update.capability_mode {
        doc["spec"]["capability_mode"] = json!(mode)
    }
    if body.get("secondary_model_name").is_some() {
        let reference = if let Some(name) = update
            .secondary_model_name
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            let ns = update
                .secondary_model_namespace
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            if user != bot.user_id {
                Selection {
                    name,
                    ns,
                    kind: None,
                    id: update.secondary_model_id,
                }
                .resolve(state, &bot, user, &doc["spec"]["secondaryModelRef"])
                .await?;
            }
            json!({"name":name,"namespace":ns})
        } else {
            Value::Null
        };
        doc["spec"]["secondaryModelRef"] = reference;
    }
    if policies::apply(
        state.bot_policies.as_ref(),
        editor,
        &bot,
        shell.as_ref(),
        body,
        &mut doc["spec"],
    )
    .await?
    {
        model = None;
    }
    let enable_inheritance = update.inherit_base_capabilities == Some(true) && ghost.is_some();
    let change_bot = enable_inheritance
        || [
            "name",
            "shell_name",
            "agent_config",
            "capability_mode",
            "secondary_model_name",
            "execution_policy",
            "model_policy",
        ]
        .iter()
        .any(|key| body.get(key).is_some());
    let change_ghost = [
        "system_prompt",
        "mcp_servers",
        "plugins",
        "skills",
        "preload_skills",
        "default_knowledge_base_refs",
        "inherit_base_capabilities",
    ]
    .iter()
    .any(|key| body.get(key).is_some());
    let mut ghost = ghost;
    if change_ghost && let Some(row) = &mut ghost {
        let spec = &mut row.json.0["spec"];
        if body.get("system_prompt").is_some() {
            spec["systemPrompt"] = json!(update.system_prompt.unwrap_or_default())
        }
        if body.get("mcp_servers").is_some() {
            spec["mcpServers"] = json!(update.mcp_servers.unwrap_or_default())
        }
        if body.get("plugins").is_some() {
            spec["plugins"] = json!(update.plugins.unwrap_or_default())
        }
        if let Some(inherit) = update.inherit_base_capabilities {
            if inherit {
                spec["baseGhostRef"] = base_ghost(state).await?;
                doc["spec"]["capability_mode"] = json!("manual");
            } else {
                spec["baseGhostRef"] = Value::Null;
            }
        }
        if body.get("default_knowledge_base_refs").is_some() {
            let refs = update.default_knowledge_base_refs.unwrap_or_default();
            spec["defaultKnowledgeBaseRefs"] = json!(refs)
        }
        let retained = update_skills::retained_refs(spec, user != bot.user_id);
        for (key, ref_key, names, refs) in [
            ("skills", "skill_refs", update.skills, update.skill_refs),
            (
                "preload_skills",
                "preload_skill_refs",
                update.preload_skills,
                update.preload_skill_refs,
            ),
        ] {
            if body.get(key).is_none() {
                continue;
            }
            let names = names.unwrap_or_default();
            spec[key] = json!(names);
            spec[ref_key] = update_skills::resolve(
                state,
                user,
                &bot.namespace,
                update.target_group_names.as_deref().unwrap_or_default(),
                &names,
                &refs,
                &retained,
            )
            .await?;
        }
    }
    let mut writes = Vec::new();
    if change_ghost && let Some(row) = &ghost {
        writes.push(Change {
            kind: "Ghost",
            id: row.id,
            owner: row.user_id,
            ns: &row.namespace,
            name: &row.name,
            rename: false,
            document: dump(&row.json.0, false),
        });
    }
    if change_bot {
        writes.push(Change {
            kind: "Bot",
            id: bot.id,
            owner: bot.user_id,
            ns: &bot.namespace,
            name,
            rename,
            document: dump(&doc, true),
        })
    }
    let override_config = if let Some(document) = custom {
        let row = model.as_ref().ok_or_else(FastApiError::unhandled)?;
        writes.push(Change {
            kind: "Model",
            id: row.kinds_id,
            owner: row.kinds_user_id,
            ns: &row.kinds_namespace,
            name: &row.kinds_name,
            rename: false,
            document,
        });
        None
    } else {
        update.agent_config
    };
    persist(state, writes, obsolete).await?;
    refreshed_bot(
        state,
        bot.id,
        ghost.map(|row| row.id),
        shell.map(|row| row.id),
        model,
        override_config,
    )
    .await
}

fn custom_document(mut value: Value, mut fields: serde_json::Map<String, Value>) -> String {
    let spec = &mut value["spec"];
    if spec.get("modelType").is_none() {
        spec["modelType"] = spec["modelConfig"]
            .get("modelType")
            .cloned()
            .unwrap_or(json!("llm"));
    }
    if spec.get("isVisible").is_none() {
        spec["isVisible"] = json!(true);
    }
    spec["protocol"] = fields.remove("protocol").unwrap_or(Value::Null);
    spec["modelConfig"] = Value::Object(fields);
    spec["isCustomConfig"] = json!(true);
    let mut result = ordered(
        &value,
        &["apiVersion", "kind", "metadata", "spec", "status"],
    );
    result["metadata"] = ordered(
        &value["metadata"],
        &["name", "namespace", "displayName", "labels"],
    );
    result["spec"] = ordered(
        &value["spec"],
        &[
            "modelConfig",
            "isCustomConfig",
            "protocol",
            "apiFormat",
            "costIndex",
            "capability",
            "contextWindow",
            "maxOutputTokens",
            "modelType",
            "modelGroup",
            "modelSubGroup",
            "ttsConfig",
            "sttConfig",
            "embeddingConfig",
            "rerankConfig",
            "modelCapabilities",
            "videoConfig",
            "imageConfig",
            "isAdvanced",
            "isWeworkAvailable",
            "isVisible",
            "allowedUsers",
            "allowedUsersEnabled",
        ],
    );
    if !value["status"].is_null() {
        result["status"] = ordered(&value["status"], &["state", "message"]);
    }
    python_dumps(&result)
}

#[test]
fn empty_custom_configuration_clears_previous_model_settings() {
    let doc = custom_document(
        json!({"spec":{"modelConfig":{"old":1},"protocol":"old","isVisible":false}}),
        Default::default(),
    );
    let value: Value = serde_json::from_str(&doc).unwrap();
    assert_eq!(value["spec"]["modelConfig"], json!({}));
    assert_eq!(value["spec"]["isCustomConfig"], true);
    assert_eq!(value["spec"]["isVisible"], false);
    assert!(value["spec"]["protocol"].is_null());
}

fn dedicated_custom_model(
    owner: i64,
    bot_owner: i64,
    old: &str,
    bot: &str,
    selected: &str,
    custom: bool,
) -> bool {
    custom && owner != 0 && owner == bot_owner && old != selected && old == format!("{bot}-model")
}

async fn persist(
    state: &TeamsState,
    mut writes: Vec<Change<'_>>,
    obsolete: Option<KindRow>,
) -> Result<(), FastApiError> {
    writes.sort_by_key(|w| w.id);
    state
        .mysql
        .with_transaction(async |tx| {
            for w in &writes {
                let id = w.id;
                let document = quote_sql_literal(&w.document);
                let sql = if w.rename {
                    let name = quote_sql_literal(w.name);
                    format!("UPDATE kinds SET name={name}, json={document}, updated_at=now() WHERE kinds.id = {id}")
                } else {
                    format!("UPDATE kinds SET json={document}, updated_at=now() WHERE kinds.id = {id}")
                };
                tx.execute(sql, ()).await?;
            }
            if let Some(redis) = &state.redis {
                for w in &writes {
                    if let Err(error) = redis.del_many(w.keys()).await {
                        tracing::warn!(%error,"Kind cache invalidation failed")
                    }
                }
            }
            if let Some(old) = &obsolete {
                tx.execute(format!("DELETE FROM kinds WHERE kinds.id = {}",old.kinds_id),()).await?;
                if let Some(redis) = &state.redis
                    && let Err(error) = redis.del_many(crate::create::keys("Model", old.kinds_id, old.kinds_user_id, &old.kinds_namespace, &old.kinds_name)).await {
                    tracing::warn!(%error,"Model cache invalidation failed");
                }
            }
            Ok(())
        })
        .await
        .map_err(db)?;
    Ok(())
}

pub(super) async fn refresh_bot_row(
    state: &TeamsState,
    bot_id: i64,
) -> Result<BotRow, FastApiError> {
    let refreshed = refresh(state, bot_id).await?;
    Ok(BotRow {
        id: refreshed.id,
        user_id: refreshed.user_id,
        name: refreshed.name,
        namespace: refreshed.namespace,
        json: refreshed.json,
        is_active: refreshed.is_active,
        created_at: refreshed.created_at,
        updated_at: refreshed.updated_at,
    })
}

async fn refreshed_bot(
    state: &TeamsState,
    bot_id: i64,
    ghost_id: Option<i64>,
    shell_id: Option<i64>,
    model: Option<KindRow>,
    config: Option<Value>,
) -> Result<BotItem, FastApiError> {
    let bot = refresh_bot_row(state, bot_id).await?;
    let ghost = component(state, ghost_id).await?;
    let shell = component(state, shell_id).await?;
    let model = if let Some(model) = model {
        let sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {}",
            model.kinds_id
        );
        // Python accesses model.id on the expired ORM instance before db.refresh(model).
        let expired: Option<KindRow> = state.mysql.fetch_optional(sql, ()).await.map_err(db)?;
        component(state, expired.map(|r| r.kinds_id)).await?
    } else {
        None
    };
    let mut item = bot_item(&bot, ghost.as_ref(), shell.as_ref(), model.as_ref());
    if let Some(config) = config {
        item.agent_config =
            brz_json::to_raw_value(&config).map_err(|_| FastApiError::unhandled())?
    }
    Ok(item)
}

struct Change<'a> {
    kind: &'static str,
    id: i64,
    owner: i64,
    ns: &'a str,
    name: &'a str,
    rename: bool,
    document: String,
}
impl Change<'_> {
    fn keys(&self) -> Vec<String> {
        crate::create::keys(self.kind, self.id, self.owner, self.ns, self.name)
    }
}

fn ordered(value: &Value, fields: &[&str]) -> Value {
    let mut output = json!({});
    for field in fields {
        output[*field] = value[*field].clone()
    }
    output
}

/// Pydantic emits the declared CRD fields in schema order, even for MySQL JSON.
pub(crate) fn dump(value: &Value, bot: bool) -> String {
    let mut result = ordered(value, &["apiVersion", "kind", "metadata", "spec", "status"]);
    result["metadata"] = ordered(
        &value["metadata"],
        &["name", "namespace", "displayName", "labels"],
    );
    let fields: &[&str] = if bot {
        &[
            "ghostRef",
            "shellRef",
            "modelRef",
            "capability_mode",
            "routing_configuration_required",
            "execution_policy",
            "model_policy",
            "secondaryModelRef",
        ]
    } else {
        &[
            "systemPrompt",
            "baseGhostRef",
            "mcpServers",
            "plugins",
            "exclusive_resources",
            "defaultKnowledgeBaseRefs",
            "skills",
            "preload_skills",
            "skill_refs",
            "preload_skill_refs",
        ]
    };
    result["spec"] = ordered(&value["spec"], fields);
    if !value["status"].is_null() {
        result["status"] = ordered(&value["status"], &["state", "message"]);
    }
    let spec = &mut result["spec"];
    if bot {
        if value["spec"].get("capability_mode").is_none() {
            spec["capability_mode"] = json!("manual")
        }
        if value["spec"]
            .get("routing_configuration_required")
            .is_none()
        {
            spec["routing_configuration_required"] = json!(false)
        }
    } else if value["spec"].get("exclusive_resources").is_none() {
        spec["exclusive_resources"] = json!([])
    }

    python_dumps(&result)
}

async fn resolve_shell(
    state: &TeamsState,
    owner: i64,
    name: &str,
    ns: &str,
) -> Result<Option<OwnedKindRow>, FastApiError> {
    let sql = format!(
        "SELECT anon_1.name AS anon_1_name, {KIND_COLUMNS} FROM (SELECT ? AS name) AS anon_1 INNER JOIN kinds ON kinds.name = anon_1.name WHERE kinds.is_active IS true AND kinds.kind = 'Shell' AND kinds.user_id = ? AND kinds.namespace = ? ORDER BY kinds.id"
    );
    let direct = state
        .mysql
        .fetch_optional(sql.as_str(), (name, owner, ns))
        .await
        .map_err(db)?;
    if direct.is_some() {
        return Ok(direct);
    }
    let shared = referenced_shell(&state.mysql, name, owner, ns)
        .await
        .map_err(db)?;
    if shared.is_some() {
        return Ok(shared);
    }
    state
        .mysql
        .fetch_optional(sql.as_str(), (name, 0_i64, "default"))
        .await
        .map_err(db)
}

struct Selection<'a> {
    name: &'a str,
    ns: &'a str,
    kind: Option<&'a str>,
    id: Option<i64>,
}

impl Selection<'_> {
    fn retained(&self, previous: &Value, owner_id: i64) -> bool {
        previous["name"] == self.name
            && previous["namespace"].as_str().unwrap_or("default") == self.ns
            && self.id.is_none_or(|id| id == owner_id)
    }

    async fn resolve(
        &self,
        state: &TeamsState,
        bot: &BotRow,
        user: i64,
        previous: &Value,
    ) -> Result<KindRow, FastApiError> {
        if user == bot.user_id {
            return resolve_model(state, user, user, self.name, self.ns, self.kind)
                .await?
                .ok_or_else(|| bad("Model not found"));
        }
        // A stored reference contains no owner or type. It must reload to
        // the same row for the creator even when a private model shadows a public one.
        let denied =
            || FastApiError::forbidden("Model selection is unavailable in the Bot owner's scope");
        let owner = resolve_model(state, bot.user_id, bot.user_id, self.name, self.ns, None)
            .await?
            .ok_or_else(denied)?;
        if !self.retained(previous, owner.kinds_id) {
            let editor = resolve_model(state, user, user, self.name, self.ns, self.kind)
                .await?
                .ok_or_else(denied)?;
            if editor.kinds_id != owner.kinds_id || self.id.is_some_and(|id| id != editor.kinds_id)
            {
                return Err(denied());
            }
        }
        Ok(owner)
    }
}

#[test]
fn retained_selection_checks_namespace_and_catalog_identity() {
    let selection = Selection {
        name: "m",
        ns: "default",
        kind: None,
        id: Some(12),
    };
    let current = json!({"name":"m","namespace":"default"});
    assert!(selection.retained(&current, 12));
    assert!(!selection.retained(&current, 13));
    assert!(!selection.retained(&json!({"name":"m","namespace":"team"}), 12));
    assert!(
        Selection {
            id: None,
            ..selection
        }
        .retained(&current, 13)
    );
}

pub(super) async fn resolve_model(
    state: &TeamsState,
    owner: i64,
    user: i64,
    name: &str,
    ns: &str,
    kind: Option<&str>,
) -> Result<Option<KindRow>, FastApiError> {
    if ns != "default" && matches!(kind, None | Some("group")) {
        let groups = wegent_access::permissions::user_groups(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            owner,
        )
        .await
        .map_err(db)?;
        return super::detail::group_model(&state.mysql, name, ns, groups)
            .await
            .map_err(db);
    }
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = 'Model' AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active IS true LIMIT 1"
    );
    if kind != Some("public") {
        let personal = state
            .mysql
            .fetch_optional(sql.as_str(), (owner, name, ns))
            .await
            .map_err(db)?;
        if personal.is_some() || kind == Some("user") {
            return Ok(personal);
        }
    }
    let public = state
        .mysql
        .fetch_optional(sql.as_str(), (0_i64, name, ns))
        .await
        .map_err(db)?;
    allowed_public_models(&state.mysql, user, public.into_iter().collect())
        .await
        .map(|mut rows| rows.pop())
        .map_err(db)
}

#[derive(FromMysqlRow)]
struct Refreshed {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    json: Json<brz_json::OpaqueJson>,
    is_active: i8,
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
}
async fn refresh(state: &TeamsState, id: i64) -> Result<Refreshed, FastApiError> {
    let sql = format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
         kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {id}"
    );
    state
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(db)?
        .ok_or_else(FastApiError::unhandled)
}
pub(super) async fn component(
    state: &TeamsState,
    id: Option<i64>,
) -> Result<Option<KindRow>, FastApiError> {
    let Some(id) = id else { return Ok(None) };
    let row = refresh(state, id).await?;
    Ok(Some(KindRow {
        kinds_id: row.id,
        kinds_user_id: row.user_id,
        kinds_name: row.name,
        kinds_namespace: row.namespace,
        kinds_json: row.json,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_delete_replaced_private_dedicated_models() {
        let delete = |owner, old, selected, custom| {
            dedicated_custom_model(owner, 7, old, "writer", selected, custom)
        };
        assert!(delete(7, "writer-model", "new", true));
        assert!(!delete(0, "writer-model", "new", true));
        assert!(!delete(8, "writer-model", "new", true));
        assert!(!delete(7, "shared", "new", true));
        assert!(!delete(7, "writer-model", "writer-model", true));
        assert!(!delete(7, "writer-model", "new", false));
    }
    #[test]
    fn put_bot_is_registered() {
        assert!(crate::registered_routes().contains(&("/api/bots/:bot_id", 1 << 6)));
    }
    #[tokio::test]
    async fn owner_update_loads_requested_team_before_component_reads() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        use std::sync::Arc;
        let db = MysqlRows::start_results(|sql| {
            let row = vec![
                ("kinds_id", Cell::I64(5)),
                ("kinds_user_id", Cell::I64(7)),
                ("kinds_name", Cell::Text("helper".into())),
                ("kinds_namespace", Cell::Text("default".into())),
                ("kinds_json", Cell::Text("{}".into())),
                ("kinds_is_active", Cell::I8(1)),
                ("kinds_created_at", Cell::DateTime),
                ("kinds_updated_at", Cell::DateTime),
            ];
            let rows = if sql.contains("kinds.kind = 'Bot'") {
                vec![row.clone()]
            } else {
                vec![]
            };
            (row, rows)
        })
        .await;
        let state = TeamsState {
            user_reader: Arc::new(wegent_identity::user_reader::PublicUserReader::new(
                db.mysql.clone(),
            )),
            bot_policies: Arc::new(policies::Unused),
            mysql: db.mysql.clone(),
            redis: None,
            erp: Arc::new(crate::erp_provider::NoopErpProvider),
            entity_resolvers: crate::permissions::EntityResolvers::public(db.mysql.clone()),
            task_store: Arc::new(wegent_task_store::task_store::DefaultTaskStore::new(
                db.mysql.clone(),
            )),
            user_profile: Arc::new(wegent_backend_users::user_profile::DefaultUserViewExtension),
        };
        let update: Update = serde_json::from_value(json!({"team_id":13})).unwrap();
        // A missing Team still permits the Bot owner, but not another user.
        assert!(editable_bot(&state, 7, 5, update.team_id).await.is_ok());
        assert!(editable_bot(&state, 9, 5, update.team_id).await.is_err());
        assert!(editable_bot(&state, 7, 5, None).await.is_ok());
        let reads = db.requests();
        let selects = reads
            .iter()
            .filter(|r| r.sql.starts_with("SELECT "))
            .collect::<Vec<_>>();
        assert_eq!(selects.len(), 5);
        for index in [1, 3] {
            assert!(
                selects[index]
                    .sql
                    .contains("kinds.kind = 'Team' AND kinds.is_active IS true")
            );
            assert_eq!(selects[index].first_integer, Some(13));
        }
    }

    #[test]
    fn group_updates_invalidate_data_and_both_indexes() {
        let change = Change {
            kind: "Ghost",
            id: 9,
            owner: 8,
            name: "writer",
            ns: "team",
            rename: false,
            document: String::new(),
        };
        assert_eq!(
            change.keys(),
            [
                "kind:v2:data:Ghost:9",
                "kind:v2:idx:personal:Ghost:8:team:writer",
                "kind:v2:idx:group:Ghost:team:writer"
            ]
        );
    }
    #[test]
    fn ghost_change_preserves_multiline_prompt_and_skill_metadata() {
        let ghost = json!({"metadata":{"name":"draft","namespace":"team"},"spec":{"systemPrompt":"文章\nnext","skills":["write"],"skill_refs":{"write":{"skill_id":8,"bind_shells":["Chat"]}}},"kind":"Ghost","apiVersion":"agent.wecode.io/v1"});
        let serialized = dump(&ghost, false);
        assert!(serialized.starts_with(r#"{"apiVersion": "agent.wecode.io/v1", "kind": "Ghost""#));
        assert!(serialized.contains(r#"\u6587\u7ae0\nnext"#));
        let doc: Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(doc["spec"]["skill_refs"], ghost["spec"]["skill_refs"]);
    }
}
