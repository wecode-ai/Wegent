// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Compile native Team work from an authorized Team and a transient Task.
//! Never persist the transient ids or look up a same-named Team under another owner.
use super::{AppState, FastApiError, Intent, ModelSelection, StatusCode, Value, json};
use crate::responses::create::{
    request::{BuildExecutionRequestInput, build_background_execution_request},
    resolution,
};
use wegent_execution_knowledge::{knowledge::AclContextSource, team_shared_for_use};
use wegent_runtime_work::ContinuationCompiler;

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

pub(super) async fn build(
    state: &AppState,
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
        super::ensure_owned_device(state, owner, device).await?;
    }
    let acl = AclContextSource::new(mysql, &resolvers, state.redis.as_ref());
    if !shared
        && !team_shared_for_use(&acl, team_id, owner)
            .await
            .map_err(|_| FastApiError::internal())?
    {
        return Err(inaccessible());
    }
    crate::background_jobs::project::agents::readiness(state, &team, owner, None)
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
            super::super::user_row(state, owner).await?,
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
    let user = super::super::user_row(state, owner).await?;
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
    let request = build_background_execution_request(
        state,
        &BuildExecutionRequestInput {
            user_id: owner,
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
    )
    .await?;
    let mut payload = wegent_protocol::dispatch::device_execution_payload(&request, device);
    if let Some(model) = model {
        payload["model_config"] = super::super::cloud_model_config(state, owner, &model).await?;
    }
    if let Some(id) = intent.task_id.as_deref().filter(|v| !v.is_empty()) {
        payload["task_id"] = json!(id);
    }
    payload["user_subtask_id"] = Value::Null;
    payload["attachments"] = json!(state.attachments(owner, &intent.attachment_ids).await?);
    Ok((payload, false))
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
