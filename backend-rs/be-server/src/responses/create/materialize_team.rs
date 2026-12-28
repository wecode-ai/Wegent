// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Compile native Team work from an authorized Team and a transient Task.
//! Never persist the transient ids or look up a same-named Team under another owner.
use super::{FastApiError, Intent, ModelSelection, RequestServices, StatusCode, Value, json};
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;
use crate::responses::create::{
    request::{BuildExecutionRequestInput, build_background_execution_request},
    resolution,
};
use wegent_execution_knowledge::{knowledge::AclContextSource, team_shared_for_use};

fn inaccessible() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Wegent Team is not accessible or active",
    )
}

fn task_document(
    task_id: i64,
    title: &str,
    message: &str,
    device: &str,
    path: Option<&str>,
    team_ref: Value,
) -> Value {
    let name = format!("wework-runtime-{task_id}");
    let mut workspace = json!({"source":"local_path"});
    if let Some(path) = path {
        workspace["path"] = json!(path);
    }
    json!({"apiVersion":"agent.wecode.io/v1","kind":"Task","metadata":{"name":name,"namespace":"default","labels":{"taskType":"code"}},
        "spec":{"title":title,"prompt":message,"teamRef":team_ref,"workspaceRef":{"name":name,"namespace":"default"},"device_id":device,"execution":{"workspace":workspace}}})
}

// Project agents store their binding in model_policy without a legacy modelRef.
fn fixed_cloud_model(spec: &Value) -> Result<Option<ModelSelection>, FastApiError> {
    let policy = &spec["model_policy"];
    if policy["mode"] != "fixed" {
        return Ok(None);
    }
    let mut selection = json!({"model":policy["model"]});
    wegent_project_coordination::cloud_projects::normalize_runner_selection(
        &mut selection,
        "model_policy",
    )?;
    let model = &selection["model"];
    if !model.is_object() {
        return Err(super::invalid());
    }
    if model["source"] != "cloud" {
        return Ok(None);
    }
    let reference = &model["cloud_model"];
    let mut options = serde_json::Map::new();
    options.insert(
        "weworkCloudModelNamespace".into(),
        reference["namespace"].clone(),
    );
    options.insert(
        "weworkCloudModelResourceUserId".into(),
        reference["resource_user_id"].clone(),
    );
    Ok(Some(ModelSelection {
        model_name: reference["name"]
            .as_str()
            .ok_or_else(super::invalid)?
            .into(),
        model_type: reference["type"]
            .as_str()
            .ok_or_else(super::invalid)?
            .into(),
        options,
        from_persisted: false,
    }))
}

async fn fixed_lead_config(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    user: &crate::auth::UserRow,
    spec: &Value,
    cloud: Option<&ModelSelection>,
) -> Result<Option<serde_json::Map<String, Value>>, FastApiError> {
    if let Some(model) = cloud {
        let config =
            super::super::base_cloud_model_config(lookup, auth_config, user, model).await?;
        let Value::Object(config) = config else {
            return Err(FastApiError::internal());
        };
        return Ok(Some(config));
    }
    let policy = &spec["model_policy"];
    if policy["mode"] != "fixed" {
        return Ok(None);
    }
    let model = &policy["model"];
    Ok(Some(serde_json::Map::from_iter([
        ("model_id".into(), model["model_id"].clone()),
        ("model_provider".into(), model["provider"].clone()),
    ])))
}

pub(super) async fn build(
    state: &RequestServices,
    owner: i64,
    team_id: i64,
    intent: &Intent,
    path: Option<&str>,
    model: Result<Option<ModelSelection>, FastApiError>,
) -> Result<(Value, bool), FastApiError> {
    let mysql = &state.mysql;
    let device = intent.device_id.as_deref().unwrap_or_default().trim();
    let resolvers = state.entity_resolvers.for_execution();
    let team = resolution::team_by_id(mysql, team_id)
        .await
        .map_err(|_| FastApiError::internal())?
        .ok_or_else(inaccessible)?;
    let shared = if team.user_id > 0 && team.user_id != owner {
        let actor = i32::try_from(owner).map_err(|_| inaccessible())?;
        let scope = crate::collaboration_agent_access::authorization::agent_access(actor, false);
        let matched:Option<i64>=mysql.fetch_optional(format!("SELECT k.id FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE WHERE k.id=? AND k.user_id=? AND {scope}"),(team_id,team.user_id)).await.map_err(|_|FastApiError::internal())?;
        matched.is_some()
    } else {
        false
    };
    if shared {
        super::ensure_owned_device(&state.mysql, owner, device).await?;
    }
    let acl = AclContextSource::new(mysql, &resolvers, state.redis.as_ref());
    if !shared
        && !team_shared_for_use(&acl, team_id, owner)
            .await
            .map_err(|_| FastApiError::internal())?
    {
        return Err(inaccessible());
    }
    crate::background_jobs::project::agents::readiness(state.resource_lookup(), &team, owner, None)
        .await
        .map_err(|error| {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                if shared {
                    "Wegent Team is not runnable".to_owned()
                } else {
                    format!("Wegent Team is not runnable: {error}")
                },
            )
        })?;
    let model = model?;
    let directory = state
        .entity_resolvers
        .execution_directory(state.erp.as_ref());
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        mysql,
        state.redis.as_ref(),
        directory,
        &resolvers,
    );
    if shared {
        let mut bots = Vec::new();
        for member in team.json.0["spec"]["members"]
            .as_array()
            .ok_or_else(inaccessible)?
        {
            let reference = &member["botRef"];
            let bot = cache
                .get_by_name_and_namespace_row(
                    team.user_id,
                    "Bot",
                    reference["namespace"].as_str().unwrap_or("default"),
                    reference["name"].as_str().ok_or_else(inaccessible)?,
                )
                .await
                .map_err(|_| FastApiError::internal())?
                .ok_or_else(inaccessible)?;
            let bot_doc = bot.kinds_json.0.to_value();
            let reference = &bot_doc["spec"]["ghostRef"];
            let ghost = cache
                .get_by_name_and_namespace_row(
                    team.user_id,
                    "Ghost",
                    reference["namespace"].as_str().unwrap_or("default"),
                    reference["name"].as_str().ok_or_else(inaccessible)?,
                )
                .await
                .map_err(|_| FastApiError::internal())?
                .ok_or_else(inaccessible)?;
            let spec = &ghost.kinds_json.0.to_value()["spec"];
            bots.push(shared_bot(
                bot.kinds_id,
                &bot.kinds_name,
                &bot.kinds_namespace,
                member,
                spec,
                &intent.runtime,
            ));
        }
        let mut payload = super::compile_execution(
            state,
            super::super::user_row(&state.mysql, owner).await?,
            intent.task_id.as_deref().unwrap_or_default(),
            device,
            &intent.message,
            &intent.title(),
            "",
            model.as_ref(),
            &intent.attachment_ids,
            false,
        )
        .await?;
        let first = bots.first().ok_or_else(inaccessible)?;
        payload["team_id"] = json!(team_id);
        payload["team_name"] = json!(team.name);
        payload["team_namespace"] = json!(team.namespace);
        payload["bot_name"] = first["name"].clone();
        payload["bot_namespace"] = first["namespace"].clone();
        payload["system_prompt"] = json!(
            [
                first["system_prompt"].as_str().unwrap_or_default(),
                intent.project_instructions.as_deref().unwrap_or_default()
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
            .trim()
        );
        payload["bot"] = json!(bots);
        payload["runtime_permission_profile"] = Value::Null;
        payload["collaboration_model"] = team.json.0["spec"]["collaborationModel"].clone();
        return Ok((payload, true));
    }
    let stage = resolution::turn_team(&team.json.0, 0).ok_or_else(inaccessible)?;
    let bots = resolution::resolve_team_bots(&cache, team.user_id, stage.as_ref())
        .await
        .map_err(|_| FastApiError::internal())?;
    let bot = resolution::resolve_bot(
        mysql,
        team.user_id,
        &bots.first_bot_namespace,
        &bots.first_bot_name,
    )
    .await
    .map_err(|_| FastApiError::internal())?
    .ok_or_else(inaccessible)?;
    let user = super::super::user_row(&state.mysql, owner).await?;
    let (task_id, assistant_subtask_id) = super::super::runtime_execution_ids();
    let task = task_document(
        task_id,
        &intent.title(),
        &intent.message,
        device,
        path,
        json!({"name":team.name,"namespace":team.namespace,"user_id":team.user_id}),
    );
    let member = &stage["spec"]["members"][0];
    let git = user.git_info.0.to_value();
    let coordinator = intent.origin.as_ref().is_some_and(|origin| {
        origin.get("type").and_then(Value::as_str) == Some("project_coordinator")
    });
    let spec = &bot.json.0["spec"];
    let fixed = fixed_cloud_model(spec)?;
    let lead_model = fixed_lead_config(
        state.resource_lookup(),
        &state.auth,
        &user,
        spec,
        fixed.as_ref(),
    )
    .await?;
    let request = build_background_execution_request(
        state,
        &BuildExecutionRequestInput {
            user_id: owner,
            task_owner_user_id: owner,
            user_name: &user.user_name,
            user_git_info: &git,
            user_preferences: Some(&user.preferences),
            task_id,
            assistant_subtask_id,
            user_subtask_id: 0,
            team: &team,
            bot: &bot,
            bot_role: member["role"].as_str().unwrap_or("worker"),
            team_member_prompt: member["prompt"].as_str(),
            bot_ids: &bots.bot_ids,
            message: &intent.message,
            reasoning: None,
            enable_tools: true,
            enable_web_search: false,
            enable_deep_thinking: false,
            task_json: &task,
            request_id: "",
            message_id: 1,
            is_group_chat: false,
            task_project_id: 0,
            executor_name: "",
            executor_namespace: "",
            executor_deleted: false,
            new_session: intent.new_session.unwrap_or(true),
            allow_new_session_fallback: false,
            knowledge_base_refs: &[],
            knowledge_base_names: &[],
            web_runtime_guidance: false,
            subtask_bot_resolved: false,
            attachment_ids: &intent.attachment_ids,
        },
        lead_model,
    )
    .await?;
    let mut payload = wegent_protocol::dispatch::device_execution_payload(&request, device);
    // Only the coordinator also delegates routing decisions to the executor.
    if coordinator {
        let lead = payload["bot"]
            .as_array_mut()
            .and_then(|bots| bots.first_mut())
            .ok_or_else(FastApiError::internal)?;
        wegent_project_coordination::cloud_projects::inherit_runner_policies(lead, spec);
    }
    if let Some(model) = model {
        if fixed
            .as_ref()
            .is_some_and(|bound| bound.same_cloud_resource(&model))
        {
            // Compilation already authorized this resource and attached user runtime settings.
            model.apply_cloud_options(&mut payload["model_config"]);
        } else {
            payload["model_config"] = super::super::cloud_model_config(
                state.resource_lookup(),
                &state.auth,
                owner,
                &model,
            )
            .await?;
        }
    }
    if let Some(id) = intent.task_id.as_deref().filter(|v| !v.is_empty()) {
        payload["task_id"] = json!(id);
    }
    payload["user_subtask_id"] = Value::Null;
    payload["attachments"] = json!(
        super::super::runtime_attachments(&state.mysql, owner, &intent.attachment_ids).await?
    );
    Ok((payload, false))
}

#[test]
fn team_uses_the_fixed_runner_identity_without_a_legacy_model() {
    let mut spec = json!({"model_policy":{"mode":"fixed","model":{
        "runtime":"codex","source":"cloud","provider":"cloud","model_id":"public-model",
        "cloud_model":{"type":"public","name":"public-model","namespace":"default","resource_user_id":"0"}
    }}});
    assert!(resolution::resolve_model_name(&spec, false, None).is_none());
    let model = fixed_cloud_model(&spec).unwrap().unwrap();
    assert_eq!(model.model_name, "public-model");
    assert_eq!(model.model_type, "public");
    assert_eq!(model.options["weworkCloudModelResourceUserId"], 0);
    assert_eq!(model.options["weworkCloudModelNamespace"], "default");
    let mut selected = model.clone();
    selected.options.insert("temperature".into(), json!(0.5));
    assert!(model.same_cloud_resource(&selected));
    for key in [
        "weworkCloudModelNamespace",
        "weworkCloudModelResourceUserId",
    ] {
        let mut other = selected.clone();
        other.options.insert(key.into(), json!("other"));
        assert!(!model.same_cloud_resource(&other));
    }
    spec["model_policy"]["model"]["cloud_model"]["resource_user_id"] = Value::Null;
    assert!(fixed_cloud_model(&spec).is_err());
}

#[test]
fn transient_team_task_binds_the_team_owner_not_the_requester() {
    let team = json!({"name":"test","namespace":"shared","user_id":77});
    let task = task_document(7, "title", "message", "device", Some("/work"), team.clone());
    assert_eq!(task["spec"]["teamRef"], team);
    assert_eq!(task["spec"]["execution"]["workspace"]["path"], "/work");
    assert_eq!(
        task["metadata"]["name"],
        task["spec"]["workspaceRef"]["name"]
    );
}

fn shared_bot(
    id: i64,
    name: &str,
    namespace: &str,
    member: &Value,
    spec: &Value,
    runtime: &str,
) -> Value {
    let prompt = [
        spec["systemPrompt"].as_str().unwrap_or_default().trim(),
        member["prompt"].as_str().unwrap_or_default(),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");
    let shell = match runtime {
        "codex" => "Codex",
        "claude_code" => "ClaudeCode",
        _ => "ACP",
    };
    let system = if prompt.is_empty() {
        prompt
    } else {
        format!("<base_prompt>\n{prompt}\n</base_prompt>")
    };
    json!({"id":id,"name":name,"namespace":namespace,"role":member["role"].as_str().filter(|s|!s.is_empty()).unwrap_or("worker"),"system_prompt":system,
        "shell_type":shell,"capability_mode":"follow_device","exclusive_resources":spec["exclusive_resources"].as_array().cloned().unwrap_or_default()})
}

#[test]
fn shared_team_exposes_instructions_without_owner_credentials() {
    let bot = shared_bot(
        2,
        "bot",
        "default",
        &json!({"prompt":"member"}),
        &json!({"systemPrompt":" base ","api_key":"private","mcpServers":["private"]}),
        "claude_code",
    );
    assert_eq!(
        bot["system_prompt"],
        "<base_prompt>\nbase\n\nmember\n</base_prompt>"
    );
    assert_eq!(bot["shell_type"], "ClaudeCode");
    assert!(!bot.to_string().contains("private"));
}
