// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use wegent_execution_preparation::{dependency, resolution};
use wegent_http_compat::FastApiError;
use wegent_responses_api::auth::ResponsesUser;

use crate::{AppState, models_unified::response_catalog, task_skills::kinds::KindCacheStore};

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
        pipeline_bots(state, &team).await?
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
    let shell_refs: Vec<_> = bots
        .iter()
        .filter_map(|bot| {
            let reference = &bot.json.0["spec"]["shellRef"];
            let name = if reference.is_null() {
                "Chat"
            } else {
                reference["name"].as_str().filter(|name| !name.is_empty())?
            };
            let namespace = reference["namespace"].as_str().unwrap_or("default");
            Some((team.user_id, name.to_owned(), namespace.to_owned()))
        })
        .collect();
    let resolvers = state.entity_resolvers.for_execution();
    let shells = wegent_capabilities::shell_lookup::resolve_shells(
        &state.mysql,
        &resolvers,
        state.redis.as_ref(),
        &shell_refs,
    )
    .await
    .map_err(dependency)?;
    let shell_filters = shells
        .values()
        .map(|shell| {
            let shell_json = &shell.json.0;
            let (shell_type, _) = wegent_execution_request::shell::shell_info(shell_json);
            response_catalog::ShellFilter::new(&shell_type, shell_json)
        })
        .collect();
    response_catalog::list_candidates(
        &state.mysql,
        state.redis.as_ref(),
        &resolvers,
        (user.id, &user.user_name),
        namespace,
        &shell_filters,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "Responses model catalog lookup failed");
        FastApiError::internal()
    })
}

async fn pipeline_bots(
    state: &AppState,
    team: &resolution::KindRow,
) -> Result<Vec<resolution::KindRow>, FastApiError> {
    let members = team.json.0["spec"]["members"]
        .as_array()
        .filter(|members| !members.is_empty())
        .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "Team has no members"))?;
    let mut seen = std::collections::HashSet::new();
    let refs: Vec<_> = members
        .iter()
        .filter_map(|member| {
            let reference = &member["botRef"];
            let namespace = reference["namespace"].as_str().unwrap_or("default");
            let name = reference["name"].as_str().unwrap_or("");
            seen.insert((namespace, name)).then(|| resolution::BotRef {
                namespace: namespace.to_owned(),
                name: name.to_owned(),
            })
        })
        .collect();
    let mut rows = resolution::execution_bot_rows_with_ordinal(&state.mysql, team.user_id, &refs)
        .await
        .map_err(dependency)?
        .into_iter();
    refs.iter()
        .enumerate()
        .map(|(index, reference)| {
            rows.next()
                .filter(|(ordinal, _)| *ordinal == index + 1)
                .map(|(_, bot)| bot)
                .ok_or_else(|| {
                    FastApiError::detail(
                        StatusCode::BAD_REQUEST,
                        format!(
                            "Team member Bot '{}/{}' is unavailable",
                            reference.namespace, reference.name
                        ),
                    )
                })
        })
        .collect()
}
