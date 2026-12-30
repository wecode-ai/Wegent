// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Bind the shared request builder to the deployment's execution services.

use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::task_store::TaskStore;
use serde_json::Value;
use std::sync::Arc;
use wegent_execution_request::RequestServices;
use wegent_execution_request::request;
use wegent_http_compat::FastApiError;
use wegent_protocol::dispatch::ExecutionRequest;

pub use request::BuildExecutionRequestInput;
pub(super) use request::model_resolution_error;

#[cfg(test)]
use request::execution_device_id;
#[cfg(test)]
use wegent_execution_preparation::resolution::KindRow;

pub(crate) async fn authorize_pipeline(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    task_store: &Arc<dyn TaskStore>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    user: i64,
    team: &wegent_execution_preparation::resolution::KindRow,
    task: Option<(i64, &Value)>,
) -> Result<(), FastApiError> {
    authorize_pipeline_with_admission(
        lookup,
        auth_config,
        task_store,
        erp,
        user,
        team,
        task,
        false,
    )
    .await
}

/// Reuse admission performed on the current request transaction. The caller
/// still checks the current grant again after the transaction commits.
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn authorize_pipeline_with_admission(
    mut lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    task_store: &Arc<dyn TaskStore>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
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
            crate::background_jobs::robot::managed::authorize_task(
                lookup,
                auth_config,
                task_store,
                id,
                user,
            )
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
            lookup.mysql,
            lookup.redis,
            erp.as_ref(),
            lookup.entity_resolvers,
        );
        if bound_task.is_some() {
            cache
                .resolve_bound_team_on(&mut lookup.mysql, user, team.id)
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
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    task_store: &Arc<dyn TaskStore>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    input: &BuildExecutionRequestInput<'_>,
    marketplace_execution: bool,
) -> Result<(), FastApiError> {
    if input.task_json["spec"]["currentStage"].is_number()
        || input.team.json.0["spec"]["collaborationModel"] == "pipeline"
    {
        authorize_pipeline_with_admission(
            lookup,
            auth_config,
            task_store,
            erp,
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
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[String],
    generation: Option<&Value>,
    marketplace_execution: bool,
    created_git_repository: Option<&Value>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(
        state.resource_lookup(),
        &state.auth,
        &state.task_store,
        &state.erp,
        input,
        marketplace_execution,
    )
    .await?;
    request::build_execution_request(
        state,
        input,
        preload_skills,
        generation,
        created_git_repository,
    )
    .await
}

pub(crate) async fn prepare_chat_turn(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(
        state.resource_lookup(),
        &state.auth,
        &state.task_store,
        &state.erp,
        input,
        false,
    )
    .await?;
    let runtime_model =
        super::socket_runtime_model::resolve(state.resource_lookup(), input, None).await?;
    request::prepare_chat_turn(state, input, runtime_model).await
}

pub(crate) async fn build_chat_execution_request(
    state: &RequestServices,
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
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    model_options: Option<&Value>,
    created_git_repository: Option<&Value>,
    device_caller: Option<&crate::user_reader::UserRecord>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(
        state.resource_lookup(),
        &state.auth,
        &state.task_store,
        &state.erp,
        input,
        false,
    )
    .await?;
    let runtime_model =
        super::socket_runtime_model::resolve(state.resource_lookup(), input, model_options).await?;
    request::build_chat_execution_request(
        state,
        input,
        is_subscription,
        preload_skills,
        generation,
        runtime_model,
        request::ChatContext {
            created_git_repository,
            device_caller,
        },
    )
    .await
}

pub(crate) async fn build_subscription_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    preload_skills: &[Value],
) -> Result<ExecutionRequest, FastApiError> {
    request::build_subscription_execution_request(state, input, preload_skills).await
}

/// The reservation handler already verified Team use access before committing
/// this fresh turn. Compile the same Team snapshot, including pipeline stage 0.
pub(crate) async fn prepare_reserved_turn(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    let model = super::socket_runtime_model::resolve(state.resource_lookup(), input, None).await?;
    request::build_background_execution_request(state, input, model).await
}

pub(crate) async fn build_background_execution_request(
    state: &RequestServices,
    input: &BuildExecutionRequestInput<'_>,
    lead_model: Option<serde_json::Map<String, Value>>,
) -> Result<ExecutionRequest, FastApiError> {
    authorize_pipeline_turn(
        state.resource_lookup(),
        &state.auth,
        &state.task_store,
        &state.erp,
        input,
        false,
    )
    .await?;
    request::build_background_execution_request(state, input, lead_model).await
}

#[cfg(test)]
#[path = "request_tests.rs"]
mod request_tests;
