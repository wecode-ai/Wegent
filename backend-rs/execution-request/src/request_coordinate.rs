// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeSet, HashMap, HashSet};

use serde_json::{Map, Value};

use super::super::{
    bot_config::{BotConfigInput, build_bot_config},
    dispatch::ExecutionRequest,
    ghost::{MergedGhostCapabilities, load_ghost_chain, merge_ghost_capabilities},
    mcp_servers::ghost_mcp_servers,
    model_config::{
        build_agent_config, extract_model_config, inline_agent_config_ready,
        process_model_config_placeholders, wrap_base_prompt,
    },
    resolution::{
        ScopedKindKey, ScopedKinds, fixed_cloud_binding, flat_model_config_error,
        resolve_model_for_bot_with_override, scoped_kinds,
    },
};
use super::{BuildExecutionRequestInput, dependency, model_resolution_error, resolve_shell_type};
use crate::RequestServices;
use wegent_capabilities::task_skills::kinds::KindCacheStore;
use wegent_http_compat::FastApiError;
use wegent_llm_proxy::CredentialRequest;

/// Publish each compiled server once. Executor merges duplicate definitions by
/// name and can otherwise carry headers across different endpoints.
pub(crate) fn finalize_bot_grants(request: &mut ExecutionRequest) {
    let Some((leader, members)) = request
        .bot
        .as_array_mut()
        .and_then(|bots| bots.split_first_mut())
    else {
        return;
    };
    leader["native_capability_scope"] = Value::String("bot".into());
    for member in members {
        deduplicate_bot_servers(member);
    }
    let names = deduplicate_bot_servers(leader);
    request.mcp_servers.retain(|server| {
        server["name"]
            .as_str()
            .is_none_or(|name| !names.contains(name))
    });
}

fn deduplicate_bot_servers(bot: &mut Value) -> HashSet<String> {
    let mut names = HashSet::new();
    if let Some(servers) = bot["mcp_servers"].as_array_mut() {
        // Skill MCPs follow Ghost MCPs and take precedence within this Bot.
        servers.reverse();
        servers.retain(|server| {
            server["name"]
                .as_str()
                .is_none_or(|name| names.insert(name.to_owned()))
        });
        servers.reverse();
    }
    names
}

fn resource_ref(owner: i64, reference: &Value) -> Option<ScopedKindKey> {
    let name = reference["name"].as_str().filter(|s| !s.is_empty())?;
    Some((
        owner,
        name.to_owned(),
        reference["namespace"]
            .as_str()
            .unwrap_or("default")
            .to_owned(),
    ))
}

async fn worker_bots(
    state: &RequestServices,
    refs: BTreeSet<ScopedKindKey>,
) -> Result<ScopedKinds, FastApiError> {
    let (personal, groups): (Vec<_>, Vec<_>) = refs.into_iter().partition(|key| key.2 == "default");
    let mut bots = scoped_kinds("Bot", &state.mysql, &personal, true)
        .await
        .map_err(dependency)?;
    let public: Vec<_> = personal
        .iter()
        .filter(|key| key.0 != 0 && !bots.contains_key(*key))
        .map(|(_, name, ns)| (0, name.clone(), ns.clone()))
        .collect();
    bots.extend(
        scoped_kinds("Bot", &state.mysql, &public, true)
            .await
            .map_err(dependency)?,
    );
    bots.extend(
        scoped_kinds("Bot", &state.mysql, &groups, false)
            .await
            .map_err(dependency)?,
    );
    Ok(bots)
}

pub(super) async fn members(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    runtime_model: Option<&Map<String, Value>>,
    leader_shell: &str,
    leader_image: Option<&str>,
) -> Result<Vec<Value>, FastApiError> {
    let owner = input.team.user_id;
    let workers: Vec<_> = input.team.json.0["spec"]["members"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|member| Some((member, resource_ref(owner, &member["botRef"])?)))
        .filter(|(_, key)| key.1 != input.bot.name || key.2 != input.bot.namespace)
        .collect();
    if workers.is_empty() {
        return Ok(Vec::new());
    }
    let bots = worker_bots(state, workers.iter().map(|(_, key)| key.clone()).collect()).await?;
    let ghosts: BTreeSet<_> = bots
        .values()
        .filter(|b| b.id != input.bot.id)
        .filter_map(|bot| resource_ref(owner, &bot.json.0["spec"]["ghostRef"]))
        .collect();
    // Prompt ownership is stricter than capability inheritance. Do not fall back to public Ghosts.
    let prompts = scoped_kinds("Ghost", &state.mysql, &Vec::from_iter(ghosts), true)
        .await
        .map_err(dependency)?;
    let mut shells = HashMap::new();
    if let Some(key) = resource_ref(owner, &input.bot.json.0["spec"]["shellRef"]) {
        shells.insert(
            key,
            (leader_shell.to_owned(), leader_image.map(str::to_owned)),
        );
    }
    let mut configs = Vec::with_capacity(workers.len());
    // One caller and one request. Only cache the normalized Model, never
    // the credential substitutions produced for an individual member.
    let mut fixed_configs = HashMap::new();
    let cache = KindCacheStore::new(
        &state.mysql,
        state.redis.as_ref(),
        state.erp.as_ref(),
        &state.entity_resolvers,
    );
    for (member, mut key) in workers {
        let Some(bot) = bots.get(&key).or_else(|| {
            key.0 = 0;
            bots.get(&key)
        }) else {
            continue;
        };
        if bot.id == input.bot.id {
            continue;
        }
        let member_input = BuildExecutionRequestInput {
            bot,
            bot_role: member["role"]
                .as_str()
                .filter(|role| !role.is_empty())
                .unwrap_or("worker"),
            team_member_prompt: member["prompt"].as_str(),
            ..*input
        };
        let spec = &bot.json.0["spec"];
        let shell = match resource_ref(owner, &spec["shellRef"]) {
            Some(key) => match shells.entry(key) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(resolve_shell_type(state, &member_input, owner).await?)
                }
            },
            None => &resolve_shell_type(state, &member_input, owner).await?,
        };
        let prompt = resource_ref(owner, &spec["ghostRef"])
            .and_then(|key| prompts.get(&key))
            .and_then(|row| row.json.0["spec"]["systemPrompt"].as_str())
            .unwrap_or_default();
        configs.push(
            build_member(
                state,
                &member_input,
                &cache,
                &mut fixed_configs,
                MemberRuntime {
                    runtime_model,
                    codex_leader: leader_shell == "Codex",
                    shell,
                    prompt,
                },
            )
            .await?,
        );
    }
    Ok(configs)
}

struct MemberRuntime<'a> {
    runtime_model: Option<&'a Map<String, Value>>,
    codex_leader: bool,
    shell: &'a (String, Option<String>),
    prompt: &'a str,
}

async fn build_member(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    cache: &KindCacheStore<'_, impl brz_mysql::Mysql, impl brz_redis::Redis>,
    fixed_configs: &mut FixedConfigs,
    runtime: MemberRuntime<'_>,
) -> Result<Value, FastApiError> {
    let MemberRuntime {
        runtime_model,
        codex_leader,
        shell,
        prompt,
    } = runtime;
    let spec = &input.bot.json.0["spec"];
    let capability_mode = spec["capability_mode"].as_str().unwrap_or("manual");
    let (shell_type, base_image) = shell;
    let ghost_ref = &spec["ghostRef"];
    let ghost_namespace = ghost_ref["namespace"].as_str().unwrap_or("default");
    let ghost_name = ghost_ref["name"].as_str().unwrap_or("");
    let ghost = if capability_mode != "follow_device" && !ghost_name.is_empty() {
        let chain = load_ghost_chain(cache, input.team.user_id, ghost_namespace, ghost_name)
            .await
            .map_err(|error| {
                tracing::error!(%error, bot_id = input.bot.id, "failed to load team member Ghost");
                FastApiError::internal()
            })?;
        merge_ghost_capabilities(&chain)
    } else {
        MergedGhostCapabilities::default()
    };
    let system_prompt = wrap_base_prompt(prompt, input.team_member_prompt);
    let agent_config = member_model(
        state,
        input,
        spec,
        fixed_configs,
        runtime_model,
        codex_leader,
    )
    .await?;
    let mut bot = build_bot_config(&BotConfigInput {
        id: input.bot.id,
        name: &input.bot.name,
        shell_type,
        agent_config,
        system_prompt: &system_prompt,
        mcp_servers: ghost_mcp_servers(&ghost),
        plugins: ghost.plugins.clone(),
        exclusive_resources: &ghost.exclusive_resources,
        skills: ghost.skills.iter().cloned().map(Value::String).collect(),
        skill_refs: Value::Object(ghost.skill_refs.clone()),
        preload_skills: if ghost.skills.is_empty() {
            Vec::new()
        } else {
            ghost.preload_skills.clone()
        },
        capability_mode,
        role: input.bot_role,
        base_image: base_image.as_deref(),
    });
    // Only an independently authorized cloud binding may install a member route.
    if codex_leader
        && runtime_model.is_none()
        && input.task_json["metadata"]["labels"]["modelId"]
            .as_str()
            .is_none_or(str::is_empty)
        && fixed_cloud_binding(spec).is_some()
    {
        bot["fixed_cloud_model"] = Value::Bool(true);
    }
    Ok(bot)
}

type ResourceKey = (i64, String, String);
type FixedConfigs = HashMap<ResourceKey, Value>;

#[derive(Debug, PartialEq)]
enum MemberModel {
    Fixed(ResourceKey),
    Selected(String),
    Inline,
}

fn member_selection(spec: &Value, force: bool, explicit: Option<&str>) -> MemberModel {
    if explicit.is_none_or(str::is_empty)
        && let Some(binding) = fixed_cloud_binding(spec)
    {
        return MemberModel::Fixed(binding.resource_key());
    }
    if !inline_agent_config_ready(&spec["agent_config"], force, explicit)
        && let Some(name) = super::request_model_name(spec, force, explicit)
    {
        return MemberModel::Selected(name);
    }
    MemberModel::Inline
}

async fn member_config(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    fixed_configs: &mut FixedConfigs,
    raw: &Value,
    codex_leader: bool,
) -> Result<Value, FastApiError> {
    let spec = &input.bot.json.0["spec"];
    let labels = &input.task_json["metadata"]["labels"];
    let force = labels["forceOverrideBotModel"].as_str() == Some("true");
    let explicit = labels["modelId"].as_str();
    let selection = member_selection(spec, force, explicit);
    let name = match &selection {
        MemberModel::Fixed(key) => {
            if let Some(config) = fixed_configs.get(key) {
                return Ok(config.clone());
            }
            &key.2
        }
        MemberModel::Selected(name) => name,
        MemberModel::Inline => return Ok(raw.clone()),
    };
    let resolved = resolve_model_for_bot_with_override(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        input.user_id,
        name,
        spec,
        &input.bot.name,
        explicit,
    )
    .await
    .map_err(model_resolution_error)?;
    let model = resolved.and_then(|mut row| row.json.0.get_mut("spec").map(Value::take));
    if let MemberModel::Fixed(key) = selection {
        // A denied or missing model must never revive stale inline credentials.
        let model = model
            .filter(|m| {
                m["modelConfig"]["env"]
                    .as_object()
                    .is_some_and(|v| !v.is_empty())
            })
            .ok_or_else(|| flat_model_config_error(Some(&key.2), &input.bot.name))?;
        let config = if codex_leader {
            fixed_codex_member(model, || {
                flat_model_config_error(Some(&key.2), &input.bot.name)
            })?
        } else {
            build_agent_config(raw, Some(&model))
        };
        fixed_configs.insert(key, config.clone());
        return Ok(config);
    }
    Ok(build_agent_config(raw, model.as_ref()))
}

// Flatten the authorized CRD before expanding this member's credentials and headers.
// Keep transport options from the Model, never the Bot's stale inline env.
fn fixed_codex_member(
    mut model: Value,
    invalid_model: impl Fn() -> FastApiError,
) -> Result<Value, FastApiError> {
    let source = model["modelConfig"]["env"]
        .as_object_mut()
        .ok_or_else(&invalid_model)?;
    // Keep the proxy's accepted spellings. A missing route must never pick the
    // generic OpenAI endpoint or send this member's credentials to another model.
    for (key, alias) in [
        ("base_url", "baseUrl"),
        ("model_id", "modelId"),
        ("api_key", "apiKey"),
        ("api_key", "auth_token"),
    ] {
        if source
            .get(key)
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
            && let Some(value) = source.remove(alias)
        {
            source.insert(key.into(), value);
        }
    }
    if ["base_url", "model_id"].iter().any(|key| {
        source
            .get(*key)
            .and_then(Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
    }) {
        return Err(invalid_model());
    }
    let model_format_is_explicit = [&model, &model["modelConfig"]]
        .iter()
        .any(|v| v["apiFormat"].is_string() || v["protocol"].is_string());
    let normalized = extract_model_config(&model).map_err(|_| invalid_model())?;
    let options =
        wegent_execution_preparation::codex_upstream::upstream_options(&model, &normalized)?;
    let config = &mut model["modelConfig"];
    let mut env = config["env"].take();
    let values = env.as_object_mut().ok_or_else(invalid_model)?;
    for (key, value) in normalized.into_iter().chain(options) {
        // The executor already accepts these explicit wire aliases.
        let keep_alias = key == "upstream_api_format"
            && matches!(
                values.get(&key).and_then(Value::as_str),
                Some("responses" | "messages" | "chat/completions")
            );
        if !value.is_null()
            && !keep_alias
            && (key != "api_format"
                || !values.contains_key("api_format")
                || model_format_is_explicit)
        {
            values.insert(key, value);
        }
    }
    if values
        .get("proxy_url")
        .and_then(Value::as_str)
        .is_none_or(|s| s.trim().is_empty())
        && !config["proxy_url"].is_null()
    {
        values.insert("proxy_url".into(), config["proxy_url"].take());
    }
    Ok(Value::Object(Map::from_iter([("env".into(), env)])))
}

async fn member_model(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    spec: &Value,
    fixed_configs: &mut FixedConfigs,
    runtime_model: Option<&Map<String, Value>>,
    codex_leader: bool,
) -> Result<Value, FastApiError> {
    if let Some(model) = runtime_model {
        return Ok(serde_json::json!({
            "protocol": model.get("protocol"), "apiFormat": model.get("api_format"), "env": model,
        }));
    }
    let empty_config = Value::Object(Map::new());
    let raw = spec.get("agent_config").unwrap_or(&empty_config);
    let mut config = member_config(state, input, fixed_configs, raw, codex_leader).await?;
    if codex_leader && let Some(env) = config.get_mut("env").and_then(Value::as_object_mut) {
        process_model_config_placeholders(
            env,
            input.user_id,
            input.user_name,
            raw,
            input.task_id,
            input.team,
        );
        if let Some(api_key) = env.get("api_key").and_then(Value::as_str) {
            let resolved = state
                .llm_proxy_credentials
                .provider_api_key(CredentialRequest {
                    http: None,
                    api_key,
                    api_key_template: env.get("_api_key_template").and_then(Value::as_str),
                    user_id: input.user_id,
                    user_name: input.user_name,
                })
                .await?;
            env.insert("api_key".into(), Value::String(resolved));
        }
    }
    Ok(config)
}

#[test]
fn fixed_member_does_not_short_circuit_on_inline_credentials() {
    let spec = serde_json::json!({
        "agent_config": {"env":{"model":"old","api_key":"stale"}},
        "execution_policy":{"mode":"user_select"},
        "model_policy":{"mode":"fixed","model":{
            "runtime":"codex","source":"cloud","model_id":"new","provider":"openai",
            "cloud_model":{"type":"user","name":"chosen","namespace":"default","resource_user_id":42}
        }}
    });
    for explicit in [None, Some("")] {
        assert_eq!(
            member_selection(&spec, false, explicit),
            MemberModel::Fixed((42, "default".into(), "chosen".into()))
        );
    }
    assert_eq!(
        member_selection(&spec, true, Some("other")),
        MemberModel::Selected("other".into())
    );
}

#[test]
fn fixed_codex_member_normalizes_protocol_and_transport_before_expansion() {
    let mut model = serde_json::json!({"protocol":"openai","modelConfig":{
        "env":{"model_id":"member","model":"openai","api_key":"test-key","base_url":"https://api.example/v1"},
        "default_headers":{"X-Tenant":"qa"}, "context_window":32000, "max_output_tokens":2048,
        "proxy_url":"http://proxy.example","responses_url":"https://api.example/custom"
    }});
    let config = fixed_codex_member(model.clone(), FastApiError::internal).unwrap();
    let env = &config["env"];
    assert_eq!(env["api_format"], "chat/completions");
    assert_eq!(env["default_headers"]["X-Tenant"], "qa");
    for key in [
        "context_window",
        "max_output_tokens",
        "proxy_url",
        "responses_url",
    ] {
        assert_eq!(env[key], model["modelConfig"][key]);
    }
    model["apiFormat"] = Value::from("responses");
    model["modelConfig"]["DEFAULT_HEADERS"] = serde_json::json!({"X-Tenant":"uppercase"});
    let config = fixed_codex_member(model.clone(), FastApiError::internal).unwrap();
    assert_eq!(config["env"]["api_format"], "responses");
    assert_eq!(config["env"]["default_headers"]["X-Tenant"], "uppercase");
    model["modelConfig"]["env"] = serde_json::json!({"modelId":"member","baseUrl":"https://private.example/v1","request_url":"https://private.example/custom","upstream_api_format":"responses"});
    let config = fixed_codex_member(model.clone(), FastApiError::internal).unwrap();
    assert_eq!(config["env"]["base_url"], "https://private.example/v1");
    assert!(config["env"].get("responses_url").is_none());
    assert_eq!(
        config["env"]["request_url"],
        "https://private.example/custom"
    );
    assert_eq!(config["env"]["upstream_api_format"], "responses");
    model["modelConfig"]["env"]["baseUrl"] = Value::Null;
    assert!(fixed_codex_member(model, FastApiError::internal).is_err());
}

#[test]
fn fixed_codex_member_obeys_provider_protocol_and_request_mode() {
    let mut model = serde_json::json!({"modelConfig":{
        "env":{"model":"claude","model_id":"worker","base_url":"https://example.test/v1"},
        "nativeToolSearch":true, "nativeNamespaceTools":true
    }});
    let config = fixed_codex_member(model.clone(), FastApiError::internal).unwrap();
    assert_eq!(config["env"]["upstream_api_format"], "anthropic-messages");
    assert_eq!(
        config["env"]["responses_url"],
        "https://example.test/v1/messages"
    );
    assert_eq!(config["env"]["native_tool_search"], true);
    assert_eq!(config["env"]["native_namespace_tools"], true);
    model["modelConfig"]["codex_request_mode"] = Value::from("passthrough");
    assert!(fixed_codex_member(model.clone(), FastApiError::internal).is_err());
    model["apiFormat"] = Value::from("responses");
    model["modelConfig"]["nativeToolSearch"] = Value::Bool(false);
    let config = fixed_codex_member(model, FastApiError::internal).unwrap();
    assert_eq!(config["env"]["codex_request_mode"], "passthrough");
    assert_eq!(config["env"]["native_tool_search"], true);
    assert_eq!(config["env"]["native_namespace_tools"], true);
}
