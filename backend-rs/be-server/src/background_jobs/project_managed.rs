// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persisted managed-Team dispatch, using the ordinary request compiler and
//! streaming persistence pipeline rather than a detached process-local queue.

use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

use crate::{
    responses::create::{
        self,
        dispatch::ExecutionRequest,
        request::BuildExecutionRequestInput,
        resolution,
        routing::{self, CommunicationMode, RouteInputs},
    },
    responses::dispatch::DispatchResources,
};

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
pub(crate) struct Execute {
    pub task_id: i64,
    pub assistant_subtask_id: i64,
    pub user_subtask_id: i64,
    pub team_id: i64,
    pub user_id: i64,
    pub prompt: String,
    #[serde(default)]
    pub developer_instruction: String,
}

#[derive(FromMysqlRow)]
struct Task {
    user_id: i64,
    json: Json<Value>,
    project_id: Option<i64>,
}
#[derive(FromMysqlRow)]
struct Assistant {
    id: i64,
    task_id: i64,
    user_id: i64,
    role: String,
    status: String,
    message_id: i64,
    executor_name: String,
    executor_namespace: String,
}
#[derive(FromMysqlRow)]
struct User {
    user_name: String,
    preferences: String,
}

/// `_load_detached_execution_objects` reads the request `User` row before
/// dispatch and raises when it is absent. The row also supplies the
/// `preferences` document `_build_skill_data` reads.
async fn load_user<M: Mysql>(mysql: &M, user_id: i64) -> Result<User> {
    mysql
        .fetch_optional(
            "SELECT user_name,preferences FROM users WHERE id=?",
            (user_id,),
        )
        .await?
        .context("Managed project automation user is unavailable")
}

fn claim_allowed(task: &Task, assistant: &Assistant, input: &Execute) -> bool {
    let labels = &task.json.0["metadata"]["labels"];
    task.user_id == input.user_id
        && labels["source"] == "project_automation"
        && labels["projectAutomationSubtaskId"]
            .as_str()
            .and_then(|v| v.parse::<i64>().ok())
            == Some(input.assistant_subtask_id)
        && !matches!(
            task.json.0["status"]["status"].as_str(),
            Some("COMPLETED" | "FAILED" | "CANCELLED" | "DELETE")
        )
        && assistant.id == input.assistant_subtask_id
        && assistant.task_id == input.task_id
        && assistant.user_id == input.user_id
        && assistant.role == "ASSISTANT"
        && matches!(assistant.status.as_str(), "PENDING" | "RUNNING")
}

pub(crate) async fn execute(state: &Arc<DispatchResources>, input: Execute) -> Result<Value> {
    let redis = state
        .requests
        .redis
        .as_ref()
        .context("Managed execution requires Redis")?;
    let key = format!(
        "wegent:lock:managed-execution:{}:{}",
        input.task_id, input.assistant_subtask_id
    );
    // The durable job may be redelivered after its process dies. Database
    // RUNNING is not an execution owner; the renewable lease fences replays.
    crate::internal_callback::completion::with_owned_lease(
        redis,
        &key,
        || anyhow::anyhow!("Managed execution ownership is unavailable"),
        None,
        |_| execute_owned(state, input),
    )
    .await
}

async fn execute_owned(state: &Arc<DispatchResources>, input: Execute) -> Result<Value> {
    match execute_inner(state, &input).await {
        Ok(dispatched) => {
            Ok(json!({"status":if dispatched{"dispatched"}else{"skipped"},"task_id":input.task_id}))
        }
        Err(error) => {
            if let Some(redis) = state.requests.redis.as_ref() {
                let ctx = state.hooks.completion(redis);
                let committed = crate::internal_callback::completion::complete_terminal(
                    &ctx,
                    input.task_id,
                    input.assistant_subtask_id,
                    "FAILED",
                    None,
                    Some(&error.to_string()),
                    None,
                    None,
                    None,
                )
                .await;
                if !matches!(committed, Ok(Some(_))) {
                    return Err(error);
                }
                if let Err(project_error) = super::completion::complete(
                    &state.requests.mysql,
                    redis,
                    state.requests.task_store.table_templates(),
                    input.task_id,
                    input.user_id,
                    "FAILED",
                    Some(&error.to_string()),
                )
                .await
                {
                    tracing::error!(%project_error,"managed project failure projection failed");
                }
            }
            Err(error)
        }
    }
}

async fn execute_inner(state: &Arc<DispatchResources>, input: &Execute) -> Result<bool> {
    if !super::super::robot::managed::authorize_task(
        state.requests.resource_lookup(),
        &state.requests.auth,
        &state.requests.task_store,
        input.task_id,
        input.user_id,
    )
    .await?
    {
        return Ok(false);
    }
    let tables = state.requests.task_store.table_templates();
    let mysql = state
        .requests
        .mysql
        .route(crate::task_routing::ByTaskId(input.task_id as u64));
    let claimed = claim(&mysql, tables, input).await?;
    if !claimed {
        return Ok(false);
    }
    if let Some(redis) = state.requests.redis.as_ref() {
        super::completion::started(
            &state.requests.mysql,
            redis,
            tables,
            input.task_id,
            input.user_id,
        )
        .await?;
    }
    let request = request_for_task(&state.requests, input).await?;
    if !super::super::robot::managed::authorize_task(
        state.requests.resource_lookup(),
        &state.requests.auth,
        &state.requests.task_store,
        input.task_id,
        input.user_id,
    )
    .await?
    {
        return Ok(false);
    }
    // Cancellation can race expensive credential/skills/request preparation.
    let still_running:Option<Assistant>=mysql.fetch_optional(format!("SELECT id,task_id,user_id,role,status,message_id,executor_name,executor_namespace FROM {} WHERE id=? AND task_id=? AND user_id=? AND role='ASSISTANT' AND status='RUNNING'",tables.subtasks),(input.assistant_subtask_id,input.task_id,input.user_id)).await?;
    let task: Option<Task> = mysql
        .fetch_optional(
            format!(
                "SELECT user_id,json,project_id FROM {} WHERE id=? AND user_id=?",
                tables.tasks
            ),
            (input.task_id, input.user_id),
        )
        .await?;
    if still_running.is_none()
        || task
            .as_ref()
            .is_none_or(|task| task.json.0["status"]["status"] != "RUNNING")
    {
        return Ok(false);
    }
    if !super::super::robot::managed::mark_started(
        state.requests.resource_lookup(),
        &state.requests.task_store,
        input.task_id,
        input.user_id,
        routing::shell_type(&request) == "Chat",
    )
    .await?
    {
        return Ok(false);
    }
    dispatch_inner(state, &request, true).await?;
    Ok(true)
}

pub(super) async fn claim<M: Mysql>(
    mysql: &M,
    tables: crate::task_store::TableTemplates,
    input: &Execute,
) -> brz_mysql::MysqlResult<bool> {
    mysql.with_transaction(async |tx| {
        let task:Option<Task>=tx.fetch_optional(format!("SELECT user_id,json,project_id FROM {} WHERE id=? AND kind='Task' FOR UPDATE",tables.tasks),(input.task_id,)).await?;
        let assistant:Option<Assistant>=tx.fetch_optional(format!("SELECT id,task_id,user_id,role,status,message_id,executor_name,executor_namespace FROM {} WHERE id=? FOR UPDATE",tables.subtasks),(input.assistant_subtask_id,)).await?;
        let (Some(mut task),Some(assistant))=(task,assistant) else{return Ok(false)};
        if !claim_allowed(&task,&assistant,input) {return Ok(false)}
        let now=Utc::now().naive_utc();
        task.json.0["status"]["status"]=json!("RUNNING");task.json.0["status"]["updatedAt"]=json!(super::store::iso(now));
        tx.execute(format!("UPDATE {} SET status='RUNNING' WHERE id=? AND task_id=? AND user_id=? AND role='ASSISTANT' AND status IN ('PENDING','RUNNING')",tables.subtasks),(input.assistant_subtask_id,input.task_id,input.user_id)).await?;
        tx.execute(format!("UPDATE {} SET json=?,updated_at=? WHERE id=?",tables.tasks),(task.json,now,input.task_id)).await?;
        Ok(true)
    }).await
}

pub(crate) async fn request_for_task(
    state: &wegent_execution_request::RequestServices,
    input: &Execute,
) -> Result<ExecutionRequest> {
    let tables = state.task_store.table_templates();
    let mysql = state
        .mysql
        .route(crate::task_routing::ByTaskId(input.task_id as u64));
    let task: Task = mysql
        .fetch_one(
            format!(
                "SELECT user_id,json,project_id FROM {} WHERE id=? AND user_id=? AND kind='Task'",
                tables.tasks
            ),
            (input.task_id, input.user_id),
        )
        .await?;
    let assistant:Assistant=mysql.fetch_one(format!("SELECT id,task_id,user_id,role,status,message_id,executor_name,executor_namespace FROM {} WHERE id=? AND task_id=? AND user_id=? AND role='ASSISTANT'",tables.subtasks),(input.assistant_subtask_id,input.task_id,input.user_id)).await?;
    let team = resolution::team_by_id(&state.mysql, input.team_id)
        .await?
        .context("Managed project automation Team is unavailable")?;
    let user = load_user(&state.mysql, input.user_id).await?;
    let resolvers = state.entity_resolvers.for_execution();
    let directory = state
        .entity_resolvers
        .execution_directory(state.erp.as_ref());
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        &state.mysql,
        state.redis.as_ref(),
        directory,
        &resolvers,
    );
    let stage = task.json.0["spec"]["currentStage"].as_u64().unwrap_or(0) as usize;
    let turn_team =
        resolution::turn_team(&team.json.0, stage).context("Managed Team stage unavailable")?;
    let bots = resolution::resolve_team_bots(&cache, team.user_id, turn_team.as_ref()).await?;
    let bot = resolution::resolve_bot(
        &state.mysql,
        team.user_id,
        &bots.first_bot_namespace,
        &bots.first_bot_name,
    )
    .await?
    .context("Managed project automation Bot is unavailable")?;
    if bots.bot_ids.is_empty() {
        bail!("No valid bots found in managed project automation Team")
    }
    let member = &turn_team["spec"]["members"][0];
    // Reuse the automatic-pipeline queue's task/turn idempotency contract.
    let request_id = format!("pipeline-{}-{}", input.task_id, input.assistant_subtask_id);
    let mut request = create::request::build_background_execution_request(
        state,
        &BuildExecutionRequestInput {
            user_id: input.user_id,
            task_owner_user_id: input.user_id,
            user_name: &user.user_name,
            // This native job path enriches the Git identity from
            // `users.git_info` after the build (`git_credentials::enrich`).
            user_git_info: &serde_json::Value::Null,
            // The source passes `user=objects.user` after
            // `_load_detached_execution_objects` loads the request row.
            user_preferences: Some(&user.preferences),
            task_id: input.task_id,
            assistant_subtask_id: input.assistant_subtask_id,
            user_subtask_id: input.user_subtask_id,
            team: &team,
            bot: &bot,
            bot_role: member["role"].as_str().unwrap_or("worker"),
            team_member_prompt: member["prompt"].as_str(),
            bot_ids: &bots.bot_ids,
            message: &input.prompt,
            // No API reasoning selection on this job path.
            reasoning: None,
            enable_tools: true,
            enable_web_search: false,
            enable_deep_thinking: true,
            task_json: &task.json.0,
            request_id: &request_id,
            message_id: assistant.message_id,
            is_group_chat: false,
            task_project_id: task.project_id.unwrap_or(0),
            executor_name: &assistant.executor_name,
            executor_namespace: &assistant.executor_namespace,
            executor_deleted: false,
            new_session: false,
            allow_new_session_fallback: false,
            knowledge_base_refs: &[],
            knowledge_base_names: &[],
            web_runtime_guidance: false,
            subtask_bot_resolved: false,
            attachment_ids: &[],
        },
        None,
    )
    .await
    .map_err(|error| anyhow::anyhow!("managed project request preparation failed: {error:?}"))?;
    add_board_capabilities(&mut request, &task.json.0["metadata"]["labels"])?;
    if !input.developer_instruction.trim().is_empty() {
        request.system_prompt = [
            request.system_prompt.trim(),
            input.developer_instruction.trim(),
        ]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    }
    super::super::git_credentials::enrich(&state.mysql, &state.repository_tokens, &mut request)
        .await?;
    Ok(request)
}

pub(crate) fn add_board_capabilities(request: &mut ExecutionRequest, labels: &Value) -> Result<()> {
    // A delegated Team receives the work and returns its result through the Task.
    // Its native children share the shell process, so adding a primary-only
    // board credential here would also authorize the children.
    if request.collaboration_model == "coordinate"
        && request.bot.as_array().is_some_and(|bots| bots.len() > 1)
        && matches!(
            request.bot[0]["shell_type"].as_str(),
            Some("ClaudeCode" | "Codex")
        )
    {
        if labels["dispatchRole"] == "executor" {
            return Ok(());
        }
        if !labels["projectAutomationManagerSubtaskId"].is_null() {
            let current_turn = request.subtask_id.to_string();
            anyhow::ensure!(
                labels["projectAutomationManagerSubtaskId"] == current_turn,
                "Managed manager turn is stale"
            );
            anyhow::ensure!(
                !labels["projectRobotExecutionId"].is_null(),
                "Managed manager execution is missing"
            );
            request.origin = Some(json!({
                "type":"issue_dispatch", "dispatch_kind":"collaboration_group",
                "projectStore":"backend", "dispatchRole":"manager",
                "cloudProjectId":labels["weworkSpaceProjectId"], "loopItemId":labels["weworkSpaceTaskId"],
                "projectRobotExecutionId":labels["projectRobotExecutionId"]
            }));
            return Ok(());
        }
    }
    const GUIDANCE: &str = "<wegent_board_runtime>\nThis execution is bound to a Wework board item. The injected\nwegent-wework-space MCP is the source of truth for the board. Call\nget_current_context before board operations; do not probe Backend routes,\nread authentication files, or guess project/item identifiers. Use the MCP\ntools to read, create, update, assign, comment, attach, and inspect deliveries.\n</wegent_board_runtime>";
    request.system_prompt = format!("{}\n\n{GUIDANCE}", request.system_prompt.trim_end());
    let base = std::env::var("WEGENT_BACKEND_PUBLIC_URL")
        .unwrap_or_else(|_| "http://localhost:8000".into());
    let server = json!({"name":"wegent-wework-space","type":"streamable-http","url":format!("{}/mcp/wework-space/sse",base.trim_end_matches('/')),"timeout":60,"auth":{"Authorization":format!("Bearer {}",request.auth_token)}});
    request
        .mcp_servers
        .retain(|value| value["name"] != "wegent-wework-space");
    request.mcp_servers.push(server.clone());
    if let Some(bot) = request.bot.as_array_mut().and_then(|bots| bots.first_mut()) {
        let mut servers = bot["mcp_servers"].as_array().cloned().unwrap_or_default();
        servers.retain(|value| value["name"] != "wegent-wework-space");
        let mut bot_server = server;
        let auth = bot_server.as_object_mut().unwrap().remove("auth").unwrap();
        bot_server["headers"] = auth;
        servers.push(bot_server);
        bot["mcp_servers"] = json!(servers);
    }
    Ok(())
}

pub(crate) async fn dispatch(
    state: &Arc<DispatchResources>,
    request: &ExecutionRequest,
) -> Result<()> {
    dispatch_inner(state, request, false).await
}

async fn dispatch_inner(
    state: &Arc<DispatchResources>,
    request: &ExecutionRequest,
    recovering: bool,
) -> Result<()> {
    let shell = routing::shell_type(request);
    let chat = create::seam::chat_shell_url();
    let chat_shell_mode = routing::chat_shell_mode();
    let manager = std::env::var("EXECUTOR_MANAGER_URL")
        .unwrap_or_else(|_| create::executor_client::DEFAULT_EXECUTOR_MANAGER_URL.into());
    let target = routing::route(&RouteInputs {
        shell_type: &shell,
        chat_shell_mode: &chat_shell_mode,
        chat_shell_url: &chat,
        executor_manager_url: &manager,
        device_id: None,
        model_is_video: request.model_config["modelType"] == "video",
        model_protocol: request.model_config["protocol"].as_str(),
    });
    match target.mode {
        CommunicationMode::Sse | CommunicationMode::Inprocess => {
            let mut consumer = create::sse_sync::ConsumerContext::from_dispatch(state);
            consumer.package_mode = target.mode == CommunicationMode::Inprocess;
            if recovering {
                consumer.recover_terminal = true;
                crate::internal_callback::session::cleanup_streaming_state(
                    state
                        .requests
                        .redis
                        .as_ref()
                        .context("Managed execution requires Redis")?,
                    request.subtask_id,
                    None,
                )
                .await?;
            }
            create::sse_sync::collect(
                &consumer,
                target
                    .url
                    .as_deref()
                    .context("Chat Shell target is unavailable")?,
                request,
                &request.request_id,
                request.message_id,
            )
            .await
            .map_err(anyhow::Error::msg)?;
        }
        CommunicationMode::HttpCallback => {
            let http = brz_http::Client::builder()
                .read_timeout(std::time::Duration::from_secs(300))
                .build()?;
            let target_url = target
                .url
                .as_deref()
                .context("Executor target is unavailable")?;
            if request.is_subscription {
                let issued = chrono::Utc::now().timestamp();
                let dispatch = crate::executor_binding::dispatch_request_at(
                    &state.requests.auth,
                    request,
                    issued,
                )
                .map_err(anyhow::Error::msg)?;
                let url = create::executor_client::executor_responses_url(target_url);
                return crate::responses::dispatch::send_executor(&http, &url, &dispatch)
                    .await
                    .map_err(anyhow::Error::msg);
            }
            let payload = create::dispatch::assemble(request, false, true);
            create::executor_client::ExecutorClient::new(http)
                .dispatch(target_url, &payload)
                .await?;
        }
        CommunicationMode::Polling => {
            if recovering
                && !claim_polling_handoff(
                    &state
                        .requests
                        .mysql
                        .route(crate::task_routing::ByTaskId(request.task_id as u64)),
                    state.requests.task_store.table_templates(),
                    request.task_id,
                    request.subtask_id,
                    request.user_id,
                )
                .await?
            {
                return Ok(());
            }
            crate::background_jobs::video::dispatch(state, request).await?
        }
        other => bail!("managed project execution cannot route {other:?}"),
    }
    Ok(())
}

/// Polling providers do not implement the executor queue's request deduplication.
/// Persist the handoff before calling them; an interrupted, ambiguous submission
/// must not silently create a second external job. Accepted videos already have
/// a durable job identity consumed by the existing video recovery scanner.
pub(super) async fn claim_polling_handoff<M: Mysql>(
    mysql: &M,
    tables: crate::task_store::TableTemplates,
    task_id: i64,
    subtask_id: i64,
    user_id: i64,
) -> Result<bool> {
    #[derive(FromMysqlRow)]
    struct Current {
        result: Option<Json<Value>>,
    }
    let decision = mysql.with_transaction(async |tx| {
        let row: Option<Current> = tx.fetch_optional(
            format!("SELECT s.result FROM {} s JOIN {} t ON t.id=s.task_id WHERE s.id=? AND s.task_id=? AND s.user_id=? AND t.user_id=? AND t.is_active=1 AND s.role='ASSISTANT' AND s.status='RUNNING' FOR UPDATE", tables.subtasks, tables.tasks),
            (subtask_id, task_id, user_id, user_id),
        ).await?;
        let Some(row) = row else { return Ok(None) };
        let mut result = row.result.map(|v| v.0).unwrap_or_else(|| json!({}));
        if result["managed_polling_dispatch_started"] == true || result.get("video_job").is_some() {
            return Ok(Some((false, result)));
        }
        result["managed_polling_dispatch_started"] = json!(true);
        tx.execute(format!("UPDATE {} SET result=?,updated_at=NOW() WHERE id=?", tables.subtasks), (Json(result.clone()), subtask_id)).await?;
        Ok(Some((true, result)))
    }).await?;
    match decision {
        None => Ok(false),
        Some((true, _)) => Ok(true),
        Some((false, result))
            if result["video_job"]["job_id"]
                .as_str()
                .is_some_and(|id| !id.is_empty()) =>
        {
            Ok(false)
        }
        Some((false, _)) => bail!(
            "Polling execution was interrupted during provider handoff; acceptance is unknown and automatic resubmission is unsafe"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn managed_capabilities_replace_same_named_server_and_keep_scoped_authentication() {
        let mut request = ExecutionRequest {
            auth_token: "task-identity".into(),
            mcp_servers: vec![
                json!({"name":"wegent-wework-space","url":"old"}),
                json!({"name":"other"}),
            ],
            bot: json!([{"mcp_servers":[{"name":"wegent-wework-space","url":"old"}]}]),
            ..Default::default()
        };
        add_board_capabilities(&mut request, &json!({})).unwrap();
        assert_eq!(request.mcp_servers.len(), 2);
        assert_eq!(
            request.mcp_servers[1]["auth"]["Authorization"],
            "Bearer task-identity"
        );
        assert_eq!(
            request.bot[0]["mcp_servers"][0]["headers"]["Authorization"],
            "Bearer task-identity"
        );
        assert!(request.system_prompt.contains("get_current_context"));
    }

    #[test]
    fn managed_coordinate_manager_keeps_credentials_in_executor_for_the_current_turn() {
        let labels = json!({"projectAutomationManagerSubtaskId":"56","projectRobotExecutionId":"23",
            "weworkSpaceProjectId":"44","weworkSpaceTaskId":"issue-2"});
        let bots = json!([{"shell_type":"Codex"},{"shell_type":"Codex"}]);
        let mut request = ExecutionRequest {
            subtask_id: 56,
            task_id: 33,
            bot: bots.clone(),
            auth_token: "task-credential".into(),
            collaboration_model: "coordinate".into(),
            ..Default::default()
        };
        add_board_capabilities(&mut request, &labels).unwrap();
        let payload = create::dispatch::assemble(&request, false, true);
        let wire = serde_json::to_value(payload).unwrap();
        assert_eq!(wire["metadata"]["origin"]["projectRobotExecutionId"], "23");
        assert_eq!(wire["metadata"]["origin"]["dispatchRole"], "manager");
        assert_eq!(wire["metadata"]["bot"], bots);
        assert!(request.mcp_servers.is_empty());
        let received = wegent_protocol::OpenAIResponsesRequest::from_value(wire)
            .unwrap()
            .to_execution_request();
        assert_eq!(received.extra["origin"], request.origin.clone().unwrap());
        assert!(received.project_group_execution());
        request.subtask_id = 55;
        assert!(add_board_capabilities(&mut request, &labels).is_err());
    }

    #[test]
    fn native_coordinate_members_keep_configured_grants_without_an_ambient_board_token() {
        for shell in ["ClaudeCode", "Codex"] {
            let mut request = ExecutionRequest {
                auth_token: "member-task".into(),
                collaboration_model: "coordinate".into(),
                bot: json!([{"shell_type":shell,"mcp_servers":[{"name":"leader-only"}]},
                            {"shell_type":shell,"mcp_servers":[]}]),
                ..Default::default()
            };
            let original = request.bot.clone();
            add_board_capabilities(&mut request, &json!({"dispatchRole":"executor"})).unwrap();
            assert_eq!(request.bot, original);
            assert!(request.mcp_servers.is_empty());
            assert!(!request.system_prompt.contains("get_current_context"));
        }
    }

    /// The managed-project builder resolves the same `User` row the source's
    /// `_load_detached_execution_objects` loads, including `preferences`:
    /// `_build_skill_data` reads `user.preferences`, so the request cannot
    /// pass a missing document while the Python path passes the stored one.
    #[tokio::test]
    async fn user_read_carries_the_preferences_document() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        assert!(load_user(&mysql, 42).await.is_err());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(
            queries[0].sql,
            "SELECT user_name,preferences FROM users WHERE id=?"
        );
        assert_eq!(queries[0].args, 1);
        assert_eq!(queries[0].first_integer, Some(42));
    }
}
