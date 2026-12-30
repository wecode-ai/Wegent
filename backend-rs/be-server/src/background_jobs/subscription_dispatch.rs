//! Dispatch continues after the scheduler acknowledges task creation.
use super::{context::ContextData, execution::mark_running, state};
use crate::{
    responses::create::{
        self,
        request::BuildExecutionRequestInput,
        resolution::{KindRow, TeamBots},
        session::ChatSessionSetup,
    },
    responses::dispatch::DispatchResources,
};
use anyhow::{Result, ensure};
use brz_mysql::MysqlTransaction;
use serde_json::Value;
use std::sync::Arc;
use wegent_http_compat::FastApiError;
use wegent_protocol::dispatch::ExecutionRequest;
use wegent_task_store::task_store_subscription_reads::session_start_message_id;

#[path = "subscription_dispatch/objects.rs"]
pub(super) mod objects;

const REPLAY_PREFIX: &str = "Conversation history (JSON, for context):\n[";
const REPLAY_SUFFIX: &str = "]\n\nCurrent request:\n";
const REPLAY_WRAPPER_BYTES: usize = REPLAY_PREFIX.len() + REPLAY_SUFFIX.len();
const MIN_MESSAGE_BYTES: usize = br#"{"role":"user","content":"a"}"#.len();
// The scheduler stores Display as the failure message. Keep diagnostic fields
// separate so they are only emitted by the existing dispatch failure event.
#[derive(Debug)]
pub(super) struct DispatchError {
    pub stage: &'static str,
    pub request_id: String,
    pub task_id: i64,
    pub subtask_id: i64,
    pub status: u16,
    pub reason: Option<&'static str>,
    message: String,
}

impl std::fmt::Display for DispatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DispatchError {}

fn dispatch_error(
    error: &FastApiError,
    stage: &'static str,
    fallback: &str,
    request_id: &str,
    task_id: i64,
    subtask_id: i64,
) -> DispatchError {
    DispatchError {
        stage,
        request_id: request_id.to_owned(),
        task_id,
        subtask_id,
        status: error.status().as_u16(),
        reason: error.detail_reason(),
        message: error.detail_message().unwrap_or(fallback).to_owned(),
    }
}

pub(super) async fn submit(
    app: &Arc<DispatchResources>,
    mut data: ContextData,
    setup: ChatSessionSetup,
    bots: TeamBots,
    bot: KindRow,
) -> Result<()> {
    // Hold the delivery lease through preparation and the durable handoff.
    // Only the long-running managed stream continues after acknowledgement.
    let Some(objects) =
        objects::load(&app.requests.mysql, &app.requests.task_store, &data, &setup).await?
    else {
        return Ok(());
    };
    let session_start = session_start_message_id(&setup.task_json);
    ensure!(
        session_start == session_start_message_id(&objects.task)
            && session_start.is_none_or(|start| start <= setup.user_message_id)
            && super::context::execution_owns_placement(&objects.task, data.execution.id),
        "Subscription execution placement changed before dispatch"
    );
    let member = &objects.team.json.0["spec"]["members"][0];
    let request_id = format!("sub-celery-{}-{}", data.subscription.id, data.execution.id);
    use wegent_execution_preparation::subscription::HistoryLimit;
    let history = if data.preserve_history {
        HistoryLimit::Explicit(data.history_limit())
    } else {
        HistoryLimit::FromSubscription
    };
    let mut request = wegent_execution_preparation::subscription::scope(
        history,
        app.requests.mysql.clone(),
        data.subscription.user_id,
        objects.role.clone(),
        create::request::build_subscription_execution_request(
            &app.requests,
            &BuildExecutionRequestInput {
                user_id: data.subscription.user_id,
                task_owner_user_id: data.subscription.user_id,
                user_name: &objects.user_name,
                user_git_info: &objects.git_info,
                user_preferences: Some(&objects.preferences),
                task_id: setup.task_id,
                assistant_subtask_id: setup.assistant_subtask_id,
                user_subtask_id: setup.user_subtask_id,
                team: &objects.team,
                bot: &bot,
                bot_role: member["role"].as_str().unwrap_or("worker"),
                team_member_prompt: member["prompt"].as_str(),
                bot_ids: if objects.bot_ids.is_empty() {
                    &bots.bot_ids
                } else {
                    &objects.bot_ids
                },
                message: &data.execution.prompt,
                // No API reasoning selection on this job path.
                reasoning: None,
                enable_tools: true,
                enable_web_search: false,
                enable_deep_thinking: true,
                task_json: &objects.task,
                request_id: &request_id,
                message_id: objects.message_id,
                is_group_chat: false,
                // A resumed session carries its Task's effective `project_id`;
                // a freshly created subscription Task has none.
                task_project_id: objects.project_id,
                executor_name: &objects.binding.executor_name,
                executor_namespace: &objects.binding.executor_namespace,
                executor_deleted: objects.binding.executor_deleted,
                new_session: session_start == Some(setup.user_message_id),
                allow_new_session_fallback: session_start.is_some(),
                knowledge_base_refs: &[],
                knowledge_base_names: &[],
                web_runtime_guidance: false,
                subtask_bot_resolved: false,
                attachment_ids: &[],
            },
            data.spec["skillRefs"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]),
        ),
    )
    .await
    .map_err(|error| {
        dispatch_error(
            &error,
            "compile_request",
            "Subscription request compilation failed",
            &request_id,
            setup.task_id,
            setup.assistant_subtask_id,
        )
    })?;
    request.is_subscription = true;
    if let Some(budget) = (session_start.is_some()
        && request.new_session
        && data.history_limit() > 0
        && matches!(
            create::routing::shell_type(&request).as_str(),
            "ClaudeCode" | "Codex"
        ))
    .then(|| replay_budget(&request))
    .filter(|budget| *budget >= REPLAY_WRAPPER_BYTES + MIN_MESSAGE_BYTES)
    {
        if let Some(dialogue) = data.cold_dialogue.take() {
            apply_previous_dialogue(&mut request.prompt, dialogue.into_iter().map(Ok), budget)?;
        } else if setup.memory_history.is_none() {
            let rows = super::context::reload_history(
                &app.requests.mysql,
                &app.requests.task_store,
                &data,
                &setup,
            )
            .await?;
            apply_previous_dialogue(
                &mut request.prompt,
                super::history::recent_dialogue(&rows),
                budget,
            )?;
        } else {
            apply_previous_dialogue(
                &mut request.prompt,
                super::history::recent_dialogue(&setup.existing_subtasks),
                budget,
            )?;
        }
    }
    let device = objects.device();
    objects.recover_executor(app, &mut request).await?;
    // Recheck after compilation and remote preparation, without holding locks across either.
    if !app
        .requests
        .mysql
        .with_transaction(async |tx| dispatchable(tx, &data, &setup).await)
        .await?
    {
        return Ok(());
    }
    if let Some(device) = device {
        let (task_id, subtask_id) = (request.task_id, request.subtask_id);
        if let Err(error) = create::seam::dispatch_chat_turn(
            app,
            request,
            &request_id,
            None,
            Some(device),
            data.subscription.user_id,
        )
        .await
        {
            use crate::internal_callback::completion;
            const FALLBACK: &str = "Device dispatch failed";
            let Some(redis) = app.requests.redis.as_ref() else {
                return Err(dispatch_error(
                    &error,
                    "dispatch_device",
                    FALLBACK,
                    &request_id,
                    task_id,
                    subtask_id,
                )
                .into());
            };
            let message = error.detail_message().unwrap_or(FALLBACK);
            let ctx = app.hooks.completion(redis);
            completion::reject_dispatch(&ctx, task_id, subtask_id, message).await?;
        }
    } else {
        mark_running(
            &app.requests.mysql,
            app.requests.redis.as_ref(),
            &app.requests.task_store,
            setup.task_id,
            setup.assistant_subtask_id,
            data.subscription.user_id,
        )
        .await?;
        let app = Arc::clone(app);
        let id = data.execution.id;
        tokio::spawn(async move {
            if let Err(error) = super::super::project::managed::dispatch(&app, &request).await {
                let message = format!("Execution failed: {error}");
                if let Err(error) = state::transition(
                    &app.requests.mysql,
                    app.requests.redis.as_ref(),
                    id,
                    "FAILED",
                    None,
                    Some(&message),
                )
                .await
                {
                    tracing::error!(execution_id=id,%error,"failed to persist subscription dispatch failure");
                }
            }
        });
    }
    Ok(())
}

fn replay_budget(request: &ExecutionRequest) -> usize {
    // The same model metadata is used by the native harness. Count bytes
    // conservatively, leaving space for the current input and reserved output.
    const DEFAULT_REPLAY_BYTES: usize = 64 * 1024;
    let model = &request.model_config;
    let size = |key: &str| {
        wegent_llm_proxy::model_config::positive_token_limit(model.get(key))
            .and_then(|n| usize::try_from(n).ok())
    };
    let window = size("model_context_window").or_else(|| size("context_window"));
    let Some(window) = window else {
        return DEFAULT_REPLAY_BYTES;
    };
    window
        .saturating_sub(size("max_output_tokens").unwrap_or_default())
        .saturating_sub(request.system_prompt.len())
        .saturating_sub(request.prompt.as_str().map_or(0, str::len))
        .min(super::history::REPLAY_BYTE_LIMIT)
}

fn apply_previous_dialogue(
    prompt: &mut Value,
    history: impl IntoIterator<Item = Result<Value>>,
    budget: usize,
) -> Result<()> {
    let Some(current) = prompt.as_str() else {
        return Ok(());
    };
    let mut remaining = budget.saturating_sub(REPLAY_WRAPPER_BYTES);
    let mut replay = Vec::new();
    let mut history = history.into_iter();
    while remaining >= MIN_MESSAGE_BYTES
        && let Some(message) = history.next()
    {
        let message = message?;
        if message["content"].as_str().map_or(0, str::len) >= remaining {
            break;
        }
        let encoded = serde_json::to_string(&message)?;
        let size = encoded.len() + usize::from(!replay.is_empty());
        if size > remaining {
            break;
        }
        replay.push(encoded);
        remaining -= size;
    }
    if !replay.is_empty() {
        replay.reverse();
        let mut expanded = String::from(REPLAY_PREFIX);
        expanded.push_str(&replay.join(","));
        expanded.push_str(REPLAY_SUFFIX);
        expanded.push_str(current);
        *prompt = Value::String(expanded);
    }
    Ok(())
}

async fn dispatchable(
    tx: &mut impl MysqlTransaction,
    data: &ContextData,
    setup: &ChatSessionSetup,
) -> brz_mysql::MysqlResult<bool> {
    let execution = &data.execution;
    let current: Option<(i64,)> = tx
        .fetch_optional(
            "SELECT id FROM background_executions WHERE id=? AND subscription_id=? \
             AND user_id=? AND task_id=? AND version=? \
             AND status IN ('PENDING','RUNNING','RETRYING') FOR UPDATE",
            (
                execution.id,
                data.subscription.id,
                data.subscription.user_id,
                setup.task_id,
                execution.version,
            ),
        )
        .await?;
    Ok(current.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_large_model_window_does_not_remove_the_replay_ceiling() {
        let mut request = ExecutionRequest {
            model_config: json!({"context_window": 2_000_000}),
            ..ExecutionRequest::default()
        };
        assert_eq!(
            replay_budget(&request),
            super::super::history::REPLAY_BYTE_LIMIT
        );
        request.model_config = json!({"context_window": 1024, "max_output_tokens": 256});
        request.prompt = json!("abc");
        request.system_prompt = "def".into();
        assert_eq!(replay_budget(&request), 762);
        request.model_config =
            json!({"model_context_window":0, "context_window":" 1024 ", "max_output_tokens":"256"});
        assert_eq!(replay_budget(&request), 762);
    }

    #[test]
    fn replay_never_skips_a_newer_message_to_fit_an_older_one() {
        for content in ["x".repeat(200), "\\".repeat(50)] {
            let mut prompt = json!("trigger");
            let history = [
                json!({"role":"assistant","content":content}),
                json!({"role":"user","content":"old"}),
            ];
            apply_previous_dialogue(
                &mut prompt,
                history.into_iter().map(Ok),
                REPLAY_WRAPPER_BYTES + 90,
            )
            .unwrap();
            assert_eq!(prompt, "trigger");
        }
    }

    #[test]
    fn replay_keeps_recent_dialogue_and_the_original_trigger_within_budget() {
        let history = [
            json!({"role": "assistant", "content": "\\".repeat(1024)}),
            json!({"role": "user", "content":"older prompt"}),
            json!({"role": "assistant", "content":"recent result"}),
        ];
        let mut prompt = json!("unchanged trigger");
        let budget = 120;
        apply_previous_dialogue(&mut prompt, history.into_iter().rev().map(Ok), budget).unwrap();
        let expanded = prompt.as_str().unwrap();
        assert!(expanded.contains("recent result"));
        assert!(!expanded.contains("older prompt"));
        assert!(expanded.ends_with("unchanged trigger"));
        assert!(expanded.len() <= budget + "unchanged trigger".len());
    }

    #[test]
    fn internal_failure_keeps_diagnostics_out_of_the_stored_message() {
        let error: anyhow::Error = dispatch_error(
            &FastApiError::internal(),
            "compile_request",
            "Subscription request compilation failed",
            "sub-celery-7-9",
            11,
            13,
        )
        .into();
        assert_eq!(error.to_string(), "Internal Server Error");
        let diagnostic = error.downcast_ref::<DispatchError>().unwrap();
        assert_eq!(diagnostic.status, 500);
        assert_eq!(diagnostic.request_id, "sub-celery-7-9");
        assert_eq!((diagnostic.task_id, diagnostic.subtask_id), (11, 13));
    }
}
