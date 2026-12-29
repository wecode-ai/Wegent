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
use anyhow::Result;
use brz_mysql::MysqlTransaction;
use std::sync::Arc;
use wegent_http_compat::FastApiError;

#[path = "subscription_dispatch/objects.rs"]
pub(super) mod objects;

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
    data: ContextData,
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
                new_session: false,
                allow_new_session_fallback: false,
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
