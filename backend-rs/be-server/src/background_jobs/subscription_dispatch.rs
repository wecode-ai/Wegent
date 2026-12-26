//! Dispatch continues after the scheduler acknowledges task creation.
use super::{context::ContextData, execution::mark_running, state};
use crate::{
    AppState,
    responses::create::{
        self,
        request::BuildExecutionRequestInput,
        resolution::{KindRow, TeamBots},
        session::ChatSessionSetup,
    },
};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::sync::Arc;
use wegent_protocol::dispatch::ExecutionRequest;
use wegent_task_store::task_store_subscription_reads::session_start_message_id;

#[path = "subscription_dispatch/objects.rs"]
mod objects;

const REPLAY_PREFIX: &str = "Conversation history (JSON, for context):\n[";
const REPLAY_SUFFIX: &str = "]\n\nCurrent request:\n";
const REPLAY_WRAPPER_BYTES: usize = REPLAY_PREFIX.len() + REPLAY_SUFFIX.len();
const MIN_MESSAGE_BYTES: usize = br#"{"role":"user","content":"a"}"#.len();

pub(super) async fn submit(
    app: &Arc<AppState>,
    data: ContextData,
    setup: ChatSessionSetup,
    bots: TeamBots,
    bot: KindRow,
) -> Result<()> {
    let app = Arc::clone(app);
    let id = data.execution.id;
    tokio::spawn(async move {
        if let Err(error) = dispatch(&app, data, setup, bots, bot).await {
            let message = format!("Execution failed: {error}");
            if let Err(error) = state::transition(
                &app.mysql,
                app.redis.as_ref(),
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
    Ok(())
}

async fn dispatch(
    app: &AppState,
    mut data: ContextData,
    setup: ChatSessionSetup,
    bots: TeamBots,
    bot: KindRow,
) -> Result<()> {
    let Some(objects) = objects::load(app, &data, &setup).await? else {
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
        app.mysql.clone(),
        data.subscription.user_id,
        objects.role.clone(),
        create::request::build_subscription_execution_request(
            app,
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
                executor_name: &objects.executor_name,
                executor_namespace: &objects.executor_namespace,
                executor_deleted: objects.executor_deleted,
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
    .map_err(|e| {
        anyhow::anyhow!(
            "{}",
            e.detail_message()
                .unwrap_or("Subscription request compilation failed")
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
            let rows = super::context::reload_history(app, &data, &setup).await?;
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
    let device = objects.task["spec"]["device_id"]
        .as_str()
        .filter(|id| !id.is_empty());
    create::recover_executor_if_needed(app, &mut request, device, false).await?;
    if let Some(device) = device {
        if let Err(error) = create::seam::dispatch_chat_turn(
            app,
            &mut request,
            &request_id,
            None,
            Some(device),
            data.subscription.user_id,
        )
        .await
        {
            use crate::internal_callback::{completion, tables};
            let message = error.detail_message().unwrap_or("Device dispatch failed");
            let Some(redis) = app.redis.as_ref() else {
                anyhow::bail!("{message}");
            };
            let ctx = completion::Completion {
                app: Some(app),
                mysql: &app.mysql,
                redis,
                tables: tables(app),
                executor_manager: &app.executor_manager,
            };
            completion::reject_dispatch(&ctx, request.task_id, request.subtask_id, message).await?;
        }
    } else {
        mark_running(
            app,
            setup.task_id,
            setup.assistant_subtask_id,
            data.subscription.user_id,
        )
        .await?;
        super::super::project::managed::dispatch(app, &request).await?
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
}
