// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;

use brz_http_server::StatusCode;
use wegent_execution_preparation::{dependency, resolution};
use wegent_http_compat::FastApiError;
use wegent_responses_api::auth::ResponsesUser;

use crate::{AppState, task_skills::kinds::KindCacheStore};

pub(crate) async fn list_models(
    state: &AppState,
    user: &ResponsesUser,
    namespace: &str,
    team_name: &str,
) -> Result<Vec<String>, FastApiError> {
    let cache = KindCacheStore::new(
        &state.mysql,
        state.redis.as_ref(),
        state.erp.as_ref(),
        &state.entity_resolvers,
    );
    let team = resolution::resolve_team(&cache, i64::from(user.id), namespace, team_name)
        .await
        .map_err(dependency)?
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::NOT_FOUND,
                format!("Team '{namespace}#{team_name}' not found or not accessible"),
            )
        })?;
    let bots = if team.json.0["spec"]["collaborationModel"] == "pipeline" {
        crate::background_jobs::project::agents::pipeline_bots(&state.mysql, &team)
            .await?
            .into_iter()
            .map(|(_, bot)| bot)
            .collect()
    } else {
        resolution::execution_member_rows(
            &state.mysql,
            team.user_id,
            resolution::ExecutionMemberKind::Bot,
            &resolution::bot_refs(&team.json.0),
        )
        .await
        .map_err(dependency)?
    };
    if bots.is_empty() {
        return Ok(Vec::new());
    }
    let allowed = resolution::team_model_overrides(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        i64::from(user.id),
        &bots,
    )
    .await
    .map_err(dependency)?;
    if allowed.as_ref().is_some_and(HashSet::is_empty) {
        return Ok(Vec::new());
    }
    let resolvers = state.entity_resolvers.for_execution();
    let candidates = crate::models_unified::response_catalog::list_models(
        &state.mysql,
        state.redis.as_ref(),
        &resolvers,
        (user.id, &user.user_name),
        namespace,
        allowed.as_ref(),
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "Responses model catalog lookup failed");
        FastApiError::internal()
    })?;
    resolution::executable_model_names(
        &state.mysql,
        &resolvers,
        state.redis.as_ref(),
        i64::from(user.id),
        candidates,
    )
    .await
    .map_err(dependency)
}
