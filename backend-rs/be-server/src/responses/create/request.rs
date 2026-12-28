// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the shared request builder to the deployment's execution services.

use serde_json::Value;
use wegent_execution_request::RequestServices;
use wegent_execution_request::request;
use wegent_http_compat::FastApiError;
use wegent_protocol::dispatch::ExecutionRequest;

use crate::AppState;

pub use request::BuildExecutionRequestInput;
pub(super) use request::model_resolution_error;

#[cfg(test)]
use request::execution_device_id;
#[cfg(test)]
use wegent_execution_preparation::resolution::KindRow;

pub(crate) fn services(state: &AppState) -> RequestServices<'_> {
    RequestServices {
        device_caller: None,
        kind_cache_redis: &state.kind_cache_redis,
        mysql: &state.mysql,
        redis: &state.redis,
        task_store: &state.task_store,
        entity_resolvers: &state.entity_resolvers,
        erp: state.erp.as_ref(),
        llm_proxy_credentials: &state.llm_proxy_credentials,
        repository_tokens: &state.repository_tokens,
        user_info_extension: &state.user_info_extension,
        internal_chat: &state.internal_chat,
        auth: &state.auth,
    }
}

pub(crate) async fn authorize_pipeline(
    state: &AppState,
    user: i64,
    team: &wegent_execution_preparation::resolution::KindRow,
    task: Option<(i64, &Value)>,
) -> Result<(), FastApiError> {
    authorize_pipeline_with_admission(state, user, team, task, false).await
}

/// Reuse admission performed on the current request transaction. The caller
/// still checks the current grant again after the transaction commits.
pub(super) async fn authorize_pipeline_with_admission(
    state: &AppState,
    user: i64,
    team: &wegent_execution_preparation::resolution::KindRow,
    task: Option<(i64, &Value)>,
    team_admitted: bool,
) -> Result<(), FastApiError> {
    let bound_task = task.and_then(|(_, document)| {
        super::marketplace::bound_team_id(document).map(|id| (id, document))
    });
    let allowed = if bound_task.is_some_and(|(id, document)| {
        id != team.id || !super::marketplace::matches_reference(document, team)
    }) {
        false
    } else if let Some((id, document)) = task
        && document
            .pointer("/metadata/labels/projectRobotExecutionId")
            .is_some()
    {
        if document["metadata"]["labels"]["projectRobotExecutionId"]
            .as_str()
            .and_then(|v| v.parse::<i64>().ok())
            .is_none()
        {
            false
        } else {
            crate::background_jobs::robot::managed::authorize_task(state, id, user)
                .await
                .map_err(|error| {
                    tracing::error!(%error,id,"Pipeline project authority check failed");
                    FastApiError::internal()
                })?
        }
    } else if team_admitted || team.user_id == user || team.user_id == 0 {
        true
    } else {
        let cache = crate::task_skills::kinds::KindCacheStore::new(
            &state.mysql,
            state.redis.as_ref(),
            state.erp.as_ref(),
            &state.entity_resolvers,
        );
        if bound_task.is_some() {
            cache
                .resolve_bound_team_on(&mut &state.mysql, user, team.id)
                .await
                .map_err(wegent_execution_preparation::dependency)?
                .is_some()
        } else {
            cache
                .resolve_team(user, &team.namespace, &team.name)
                .await
                .map_err(wegent_execution_preparation::dependency)?
                .is_some_and(|row| row.kinds_id == team.id)
                || cache
                    .team_share_permission(team.id, user)
                    .await
                    .map_err(wegent_execution_preparation::dependency)?
        }
    };
    if team.is_active != 1 || !allowed {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::FORBIDDEN,
            "Pipeline Team is unavailable",
        ));
    }
    Ok(())
}

async fn authorize_pipeline_turn(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    marketplace_execution: bool,
) -> Result<(), FastApiError> {
    if input.task_json["spec"]["currentStage"].is_number()
        || input.team.json.0["spec"]["collaborationModel"] == "pipeline"
    {
        authorize_pipeline_with_admission(
            state,
            input.user_id,
            input.team,
            Some((input.task_id, input.task_json)),
            marketplace_execution,
        )
        .await?;
    }
    Ok(())
}

pub async fn build_execution_request(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[String],
    generation: Option<&Value>,
    marketplace_execution: bool,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(state, input, marketplace_execution).await?;
    request::build_execution_request(&services(state), input, preload_skills, generation).await
}

pub(crate) async fn prepare_chat_turn(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(state, input, false).await?;
    let runtime_model = super::socket_runtime_model::resolve(state, input, None).await?;
    request::prepare_chat_turn(&services(state), input, runtime_model).await
}

pub(crate) async fn build_chat_execution_request(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    model_options: Option<&Value>,
    created_git_repository: Option<&Value>,
) -> Result<ExecutionRequest, FastApiError> {
    build_chat_for_caller(
        state,
        input,
        is_subscription,
        preload_skills,
        generation,
        model_options,
        created_git_repository,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn build_chat_for_caller(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    model_options: Option<&Value>,
    created_git_repository: Option<&Value>,
    device_caller: Option<&crate::user_reader::UserRecord>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(state, input, false).await?;
    let runtime_model = super::socket_runtime_model::resolve(state, input, model_options).await?;
    let mut context = services(state);
    context.device_caller = device_caller;
    request::build_chat_execution_request(
        &context,
        input,
        is_subscription,
        preload_skills,
        generation,
        runtime_model,
        created_git_repository,
    )
    .await
}

pub(crate) async fn build_subscription_execution_request(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[Value],
) -> Result<ExecutionRequest, FastApiError> {
    request::build_subscription_execution_request(&services(state), input, preload_skills).await
}

/// The reservation handler already verified Team use access before committing
/// this fresh turn. Compile the same Team snapshot, including pipeline stage 0.
pub(crate) async fn prepare_reserved_turn(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    let model = super::socket_runtime_model::resolve(state, input, None).await?;
    request::build_background_execution_request(&services(state), input, model).await
}

pub(crate) async fn build_background_execution_request(
    state: &AppState,
    input: &BuildExecutionRequestInput<'_>,
    lead_model: Option<serde_json::Map<String, Value>>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(state, input, false).await?;
    request::build_background_execution_request(&services(state), input, lead_model).await
}

#[cfg(test)]
#[path = "request_tests.rs"]
mod request_tests;
