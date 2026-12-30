// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use super::super::{
    bot_config::{BotConfigInput, build_bot_config},
    dispatch::ExecutionRequest,
    ghost::{
        MergedGhostCapabilities, bot_system_prompt, load_ghost_chain, merge_ghost_capabilities,
    },
    mcp_servers::ghost_mcp_servers,
    model_config::{
        build_agent_config, inline_agent_config_ready, process_model_config_placeholders,
    },
    resolution::{
        fixed_cloud_binding, flat_model_config_error, resolve_bot,
        resolve_model_for_bot_with_override,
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

pub(super) async fn members(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    runtime_model: Option<&Map<String, Value>>,
    leader_shell: &str,
) -> Result<Vec<Value>, FastApiError> {
    let mut configs = Vec::new();
    // One caller and one request. Only cache the authorized source spec, never
    // the credential substitutions produced for an individual member.
    let mut fixed_specs = HashMap::new();
    let cache = KindCacheStore::new(
        &state.mysql,
        state.redis.as_ref(),
        state.erp.as_ref(),
        &state.entity_resolvers,
    );
    for member in input.team.json.0["spec"]["members"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let reference = &member["botRef"];
        let Some(name) = reference["name"].as_str() else {
            continue;
        };
        let namespace = reference["namespace"].as_str().unwrap_or("default");
        if name == input.bot.name && namespace == input.bot.namespace {
            continue;
        }
        let Some(bot) = resolve_bot(&state.mysql, input.team.user_id, namespace, name)
            .await
            .map_err(dependency)?
        else {
            continue;
        };
        if bot.id == input.bot.id {
            continue;
        }
        let member_input = BuildExecutionRequestInput {
            bot: &bot,
            bot_role: member["role"]
                .as_str()
                .filter(|role| !role.is_empty())
                .unwrap_or("worker"),
            team_member_prompt: member["prompt"].as_str(),
            ..*input
        };
        configs.push(
            build_member(
                state,
                &member_input,
                &cache,
                &mut fixed_specs,
                runtime_model,
                leader_shell == "Codex",
            )
            .await?,
        );
    }
    Ok(configs)
}

async fn build_member(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    cache: &KindCacheStore<'_, impl brz_mysql::Mysql, impl brz_redis::Redis>,
    fixed_specs: &mut FixedSpecs,
    runtime_model: Option<&Map<String, Value>>,
    codex_leader: bool,
) -> Result<Value, FastApiError> {
    let spec = &input.bot.json.0["spec"];
    let capability_mode = spec["capability_mode"].as_str().unwrap_or("manual");
    let (shell_type, base_image) = resolve_shell_type(state, input, input.team.user_id).await?;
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
    let system_prompt = bot_system_prompt(
        &state.mysql,
        input.team.user_id,
        ghost_namespace,
        ghost_name,
        input.team_member_prompt,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, bot_id = input.bot.id, "failed to read team member prompt");
        FastApiError::internal()
    })?;
    let agent_config =
        member_model(state, input, spec, fixed_specs, runtime_model, codex_leader).await?;
    let mut bot = build_bot_config(&BotConfigInput {
        id: input.bot.id,
        name: &input.bot.name,
        shell_type: &shell_type,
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
type FixedSpecs = HashMap<ResourceKey, Value>;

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
    fixed_specs: &mut FixedSpecs,
    raw: &Value,
) -> Result<Value, FastApiError> {
    let spec = &input.bot.json.0["spec"];
    let labels = &input.task_json["metadata"]["labels"];
    let force = labels["forceOverrideBotModel"].as_str() == Some("true");
    let explicit = labels["modelId"].as_str();
    let selection = member_selection(spec, force, explicit);
    let name = match &selection {
        MemberModel::Fixed(key) => {
            if let Some(model) = fixed_specs.get(key) {
                return Ok(build_agent_config(raw, Some(model)));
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
        let config = build_agent_config(raw, Some(&model));
        fixed_specs.insert(key, model);
        return Ok(config);
    }
    Ok(build_agent_config(raw, model.as_ref()))
}

async fn member_model(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    spec: &Value,
    fixed_specs: &mut FixedSpecs,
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
    let mut config = member_config(state, input, fixed_specs, raw).await?;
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
