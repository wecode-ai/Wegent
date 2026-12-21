// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bot creation writes a Ghost and a Bot, plus a Model for custom configs.
mod bindings;
pub(super) mod lookup;
use super::{
    base_ghost::base_ghost,
    conversion::bot_item,
    update::{bad, component, db, refresh_bot_row, resolve_model},
    update_skills,
};
use crate::{
    TeamsState,
    auth::SessionUser,
    create::{NewKind, created, exists, insert},
    http_compat::FastApiError,
    teams::{team_detail::get_shell_by_name, teams_repository::KindRow},
};
use brz_http_server::{Response, StatusCode};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use wegent_resource_store::owned_kind::{KIND_COLUMNS, OwnedKindRow};

#[derive(Deserialize)]
struct Create {
    name: String,
    namespace: Option<String>,
    shell_name: String,
    agent_config: Map<String, Value>,
    system_prompt: Option<String>,
    mcp_servers: Option<Map<String, Value>>,
    plugins: Option<Vec<Value>>,
    capability_mode: Option<String>,
    #[serde(default)]
    inherit_base_capabilities: bool,
    default_knowledge_base_refs: Option<Vec<Library>>,
    skills: Option<Vec<String>>,
    #[serde(default)]
    skill_refs: Value,
    preload_skills: Option<Vec<String>>,
    #[serde(default)]
    preload_skill_refs: Value,
    #[serde(default)]
    target_group_names: Vec<String>,
    secondary_model_name: Option<String>,
    secondary_model_namespace: Option<String>,
    execution_policy: Option<Value>,
    model_policy: Option<Value>,
}

#[derive(Deserialize, serde::Serialize)]
pub(super) struct Library {
    id: i64,
    name: String,
}

pub(crate) fn document(kind: &str, name: &str, scope: &str, spec: Value) -> Value {
    json!({"kind":kind,"spec":spec,"status":{"state":"Available"},"metadata":{"name":name,"namespace":scope},"apiVersion":"agent.wecode.io/v1"})
}

impl Create {
    fn mode(&self) -> &str {
        if let Some(mode) = &self.capability_mode {
            return mode;
        }
        if self.inherit_base_capabilities
            || self.mcp_servers.as_ref().is_some_and(|v| !v.is_empty())
            || self.plugins.as_ref().is_some_and(|v| !v.is_empty())
            || self.skills.as_ref().is_some_and(|v| !v.is_empty())
            || self.preload_skills.as_ref().is_some_and(|v| !v.is_empty())
        {
            "manual"
        } else {
            "follow_device"
        }
    }

    fn binding(&self, scope: &str) -> Option<(String, String)> {
        if !self.agent_config.keys().all(|k| {
            matches!(
                k.as_str(),
                "bind_model" | "bind_model_type" | "bind_model_namespace"
            )
        }) {
            return None;
        }
        let name = self.agent_config.get("bind_model")?.as_str()?;
        let fallback = if self
            .agent_config
            .get("bind_model_type")
            .and_then(Value::as_str)
            == Some("group")
        {
            scope
        } else {
            "default"
        };
        let ns = self
            .agent_config
            .get("bind_model_namespace")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback);
        Some((name.into(), ns.into()))
    }

    fn custom_model(&self) -> Result<Value, FastApiError> {
        let mut config = self.agent_config.clone();
        let protocol = config.shift_remove("protocol");
        if let Some(key) = config
            .get_mut("env")
            .and_then(|env| env.get_mut("DIFY_API_KEY"))
            && let Some(plain) = key.as_str()
            && !wegent_identity::repository_credentials::is_token_encrypted(plain)
        {
            *key = wegent_identity::sensitive_data::encrypt_sensitive_data(plain)
                .map_err(|_| FastApiError::internal())?
                .into();
        }
        Ok(json!({"modelConfig":config,"isCustomConfig":true,"protocol":protocol}))
    }

    async fn ghost_spec(
        &self,
        state: &TeamsState,
        user: i64,
        scope: &str,
    ) -> Result<Value, FastApiError> {
        let mut spec = json!({"systemPrompt":self.system_prompt.as_deref().unwrap_or_default(),"mcpServers":self.mcp_servers.as_ref().cloned().unwrap_or_default(),"plugins":self.plugins.as_deref().unwrap_or_default()});
        let mut skills = vec![];
        for (field, ref_field, names, refs) in [
            (
                "skills",
                "skill_refs",
                self.skills.as_deref(),
                &self.skill_refs,
            ),
            (
                "preload_skills",
                "preload_skill_refs",
                self.preload_skills.as_deref(),
                &self.preload_skill_refs,
            ),
        ] {
            if let Some(names) = names.filter(|v| !v.is_empty()) {
                let resolved = update_skills::resolve(
                    state,
                    user,
                    scope,
                    &self.target_group_names,
                    names,
                    refs,
                    &Value::Null,
                )
                .await?;
                skills.push((field, ref_field, names, resolved));
            }
        }
        if let Some(refs) = &self.default_knowledge_base_refs
            && !refs.is_empty()
        {
            check_libraries(state, user, scope, refs).await?;
        }
        if self.inherit_base_capabilities {
            spec["baseGhostRef"] = base_ghost(state).await?;
        }
        if let Some(refs) = &self.default_knowledge_base_refs {
            spec["defaultKnowledgeBaseRefs"] = json!(refs);
        }
        for (field, ref_field, names, refs) in skills {
            spec[field] = json!(names);
            if refs.as_object().is_some_and(|map| !map.is_empty()) {
                spec[ref_field] = refs;
            }
        }
        Ok(spec)
    }

    fn bot_spec(
        &self,
        scope: &str,
        ghost: &str,
        shell_scope: &str,
        model: &str,
        model_scope: &str,
    ) -> Value {
        let mut spec = json!({"ghostRef":{"name":ghost,"namespace":scope},"shellRef":{"name":self.shell_name,"namespace":shell_scope},
            "modelRef":if model.is_empty(){Value::Null}else{json!({"name":model,"namespace":model_scope})},"capability_mode":self.mode()});
        if let (Some(execution), Some(model)) = (&self.execution_policy, &self.model_policy) {
            spec["modelRef"] = Value::Null;
            spec["execution_policy"] = execution.clone();
            spec["model_policy"] = model.clone();
        }
        if let Some(name) = self
            .secondary_model_name
            .as_deref()
            .filter(|s| !s.is_empty())
        {
            spec["secondaryModelRef"] = json!({"name":name,"namespace":self.secondary_model_namespace.as_deref().filter(|s|!s.is_empty()).unwrap_or("default")});
        }
        spec
    }
}

pub(super) fn added_libraries(
    refs: &[Value],
    existing: &Value,
    owner: bool,
) -> Result<Vec<Library>, FastApiError> {
    let mut added = Vec::new();
    for value in refs {
        let library: Library = serde_json::from_value(value.clone())
            .map_err(|_| bad("Invalid knowledge base references"))?;
        if owner
            || !existing.as_array().is_some_and(|rows| {
                rows.iter()
                    .any(|old| old["id"] == library.id && old["name"] == library.name)
            })
        {
            added.push(library);
        }
    }
    Ok(added)
}

pub(super) async fn check_libraries(
    state: &TeamsState,
    user: i64,
    scope: &str,
    refs: &[Library],
) -> Result<(), FastApiError> {
    let denied = || bad("Default knowledge bases are not directly accessible");
    if refs.is_empty() {
        return Ok(());
    }
    let ids = refs
        .iter()
        .map(|r| r.id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let rows: Vec<OwnedKindRow> = state.mysql.fetch_all(format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id IN ({ids}) AND kinds.kind = 'KnowledgeBase' AND kinds.is_active IS true"
        ), ()).await.map_err(db)?;
    if rows.len()
        != refs
            .iter()
            .map(|r| r.id)
            .collect::<std::collections::HashSet<_>>()
            .len()
    {
        return Err(denied());
    }
    for row in &rows {
        if row.json.0["spec"]
            .get("ksReplica")
            .is_some_and(|marker| marker["nativeHidden"] != false)
        {
            return Err(denied());
        }
        if let Some(requirement) = row.json.0["spec"].get("directAccessRequirement")
            && !matches!(requirement.as_str(), Some("read" | "edit"))
        {
            return Err(denied());
        }
    }
    bindings::validate(state, user, scope, &rows).await
}

#[brz_http_server::post("/api/bots", group = teams)]
async fn create_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    body: Create,
) -> Result<Response, FastApiError> {
    let owner = i64::from(user.id);
    let scope = body
        .namespace
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? AND kinds.kind = 'Bot' \
        AND kinds.name = ? AND kinds.namespace = ? AND kinds.is_active = true LIMIT 1"
    );
    let conflict: Option<OwnedKindRow> = state
        .mysql
        .fetch_optional(sql, (owner, body.name.as_str(), scope))
        .await
        .map_err(db)?;
    if conflict.is_some() {
        return Err(bad("Bot name already exists, please modify the name"));
    }
    let ghost_spec = body.ghost_spec(state, owner, scope).await?;
    let base = format!("{}-ghost", body.name);
    let mut ghost_name = base.clone();
    let mut suffix = 2;
    while exists(state, "Ghost", owner, &ghost_name, scope).await? {
        ghost_name = format!("{base} ({suffix})");
        suffix += 1;
    }
    if body.execution_policy.is_some() != body.model_policy.is_some() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Environment and model policies must be configured together",
        ));
    }
    let shell_scope = lookup::shell_scope(state, owner, &body.shell_name).await?;
    let routed = body.execution_policy.is_some();
    let native_shell = if routed {
        let shell = get_shell_by_name(state, &body.shell_name, owner, &shell_scope)
            .await?
            .ok_or_else(|| bad("Shell not found"))?
            .component();
        Some(shell)
    } else {
        None
    };
    let binding = body.binding(scope);
    let custom = !routed && binding.is_none();
    let (model_name, model_scope) =
        binding.unwrap_or_else(|| (format!("{}-model", body.name), scope.to_string()));
    let ghost = NewKind {
        kind: "Ghost",
        name: &ghost_name,
        document: document("Ghost", &ghost_name, scope, ghost_spec),
    };
    let mut bot_spec = body.bot_spec(scope, &ghost_name, &shell_scope, &model_name, &model_scope);
    if let Some(shell) = &native_shell {
        let document = shell.kinds_json.0.to_value();
        let spec = &document["spec"];
        let runtime = match spec["shellType"]
            .as_str()
            .or_else(|| spec["runtime"].as_str())
        {
            Some("Codex" | "codex") => "codex",
            Some("ClaudeCode" | "claude_code") => "claude_code",
            Some("ACP" | "acp") => "acp",
            _ => return Err(bad("Runner policies require a native executor")),
        };
        state
            .bot_policies
            .validate(&user, &mut bot_spec, runtime)
            .await?;
    }
    let bot = NewKind {
        kind: "Bot",
        name: &body.name,
        document: document("Bot", &body.name, scope, bot_spec),
    };
    let (ghost_id, model_id, bot_id) = if custom {
        let model = NewKind {
            kind: "Model",
            name: &model_name,
            document: document("Model", &model_name, scope, body.custom_model()?),
        };
        let [g, m, b] = insert(state, owner, scope, [ghost, model, bot]).await?;
        (g, Some(m), b)
    } else {
        let [g, b] = insert(state, owner, scope, [ghost, bot]).await?;
        (g, None, b)
    };
    let bot = refresh_bot_row(state, bot_id).await?;
    let model = if routed {
        None
    } else if model_id.is_some() {
        component(state, model_id).await?
    } else {
        resolve_model(state, owner, owner, &model_name, &model_scope, None).await?
    };
    let shell = if native_shell.is_some() {
        native_shell
    } else {
        get_shell_by_name(state, &body.shell_name, owner, &shell_scope)
            .await?
            .map(|s| s.component())
    };
    let ghost: Option<KindRow> = state
        .mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {ghost_id}"),
            (),
        )
        .await
        .map_err(db)?;
    let mut item = bot_item(&bot, ghost.as_ref(), shell.as_ref(), model.as_ref());
    item.agent_config =
        brz_json::to_raw_value(&body.agent_config).map_err(|_| FastApiError::internal())?;
    created(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(config: Value) -> Create {
        serde_json::from_value(json!({"name":"demo","shell_name":"Chat","agent_config":config}))
            .unwrap()
    }
    #[test]
    fn native_bot_defers_both_selections_without_a_private_model() {
        let mut body = request(json!({}));
        body.execution_policy = Some(json!({"mode":"user_select"}));
        body.model_policy = Some(json!({"mode":"user_select"}));
        let spec = body.bot_spec("default", "ghost", "default", "private", "default");
        assert!(spec["modelRef"].is_null());
        assert_eq!(spec["execution_policy"], json!({"mode":"user_select"}));
        assert_eq!(spec["model_policy"], json!({"mode":"user_select"}));
        body.execution_policy = Some(json!({"mode":"fixed","environment_id":"2"}));
        let fixed = body.bot_spec("default", "ghost", "default", "private", "default");
        assert_eq!(fixed["execution_policy"]["environment_id"], "2");
        assert!(fixed["modelRef"].is_null());
    }

    #[test]
    fn public_chat_model_does_not_require_a_private_kind() {
        let mut body = request(json!({"bind_model":"assistant","bind_model_type":"public"}));
        body.inherit_base_capabilities = true;
        let (name, scope) = body.binding("dev").unwrap();
        let spec = body.bot_spec("dev", "demo-ghost (2)", "default", &name, &scope);
        assert_eq!(
            spec,
            json!({"ghostRef":{"name":"demo-ghost (2)","namespace":"dev"},"shellRef":{"name":"Chat","namespace":"default"},"modelRef":{"name":"assistant","namespace":"default"},"capability_mode":"manual"})
        );
    }
    #[test]
    fn group_and_custom_model_scopes_are_distinct() {
        let body = request(json!({"bind_model":"assistant","bind_model_type":"group"}));
        assert_eq!(
            body.binding("dev"),
            Some(("assistant".into(), "dev".into()))
        );
        assert_eq!(body.mode(), "follow_device");
        let body = request(json!({"protocol":"openai","env":{"MODEL":"test"}}));
        assert!(body.binding("dev").is_none());
        assert_eq!(
            body.custom_model().unwrap(),
            json!({"modelConfig":{"env":{"MODEL":"test"}},"isCustomConfig":true,"protocol":"openai"})
        );
    }
}

#[test]
fn collaborators_validate_new_and_renamed_bindings() {
    let old = json!([{"id":7,"name":"a"}]);
    let refs = vec![
        json!({"id":7,"name":"a"}),
        json!({"id":8,"name":"b"}),
        json!({"id":7,"name":"new"}),
    ];
    assert_eq!(added_libraries(&refs, &old, false).unwrap().len(), 2);
    assert_eq!(added_libraries(&refs, &old, true).unwrap().len(), 3);
}
