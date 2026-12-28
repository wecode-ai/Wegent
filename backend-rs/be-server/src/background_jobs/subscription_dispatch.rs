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

#[path = "subscription_dispatch/objects.rs"]
mod objects;

pub(super) async fn submit(
    app: &Arc<DispatchResources>,
    data: ContextData,
    setup: ChatSessionSetup,
    bots: TeamBots,
    bot: KindRow,
) -> Result<()> {
    // Hold the delivery lease through preparation and the durable handoff.
    // Only the long-running managed stream continues after acknowledgement.
    let objects =
        objects::load(&app.requests.mysql, &app.requests.task_store, &data, &setup).await?;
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
                executor_name: &objects.executor_name,
                executor_namespace: &objects.executor_namespace,
                executor_deleted: objects.executor_deleted,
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
    .map_err(|e| {
        anyhow::anyhow!(
            "{}",
            e.detail_message()
                .unwrap_or("Subscription request compilation failed")
        )
    })?;
    request.is_subscription = true;
    let device = objects.task["spec"]["device_id"]
        .as_str()
        .filter(|id| !id.is_empty());
    create::recover_executor_if_needed(
        &app.requests.mysql,
        &app.requests.task_store,
        &app.hooks.mutations.views.attachment_http,
        &app.hooks.mutations.executor_manager,
        &mut request,
        device,
        false,
    )
    .await?;
    let execution = &data.execution;
    let valid = app
        .requests
        .mysql
        .with_transaction(async |tx| {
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
        })
        .await?;
    if !valid {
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
            let message = error.detail_message().unwrap_or("Device dispatch failed");
            let Some(redis) = app.requests.redis.as_ref() else {
                anyhow::bail!("{message}");
            };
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
