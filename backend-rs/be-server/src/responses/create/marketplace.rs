// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlService, MysqlTransactionService};
use serde_json::Value;
use wegent_backend_persistence::transaction_view::TransactionView;
use wegent_execution_preparation::{dependency, model::ModelString, resolution::KindRow};
use wegent_http_compat::FastApiError;
use wegent_resource_library::marketplace_execution;

pub(super) const TEAM_LABEL: &str = "responsesMarketplaceTeamId";

pub(super) async fn resolve(
    transaction: &mut MysqlTransactionService,
    pool: &MysqlService,
    model: &ModelString,
    ordinary_team: Option<KindRow>,
    previous: Option<&Value>,
    personal_key: bool,
) -> Result<(KindRow, bool), FastApiError> {
    let binding = previous.and_then(bound_team_id);
    if let Some(team) = ordinary_team
        && binding.is_none_or(|id| {
            id == team.id
                && previous.is_some_and(|task| {
                    matches_request(task, model) && matches_reference(task, &team)
                })
        })
    {
        return Ok((team, false));
    }
    if !personal_key {
        return Err(unavailable(model));
    }
    let mysql = &TransactionView::new(transaction, pool);
    let team = match previous {
        Some(task) => resolve_continuation(mysql, model, task, binding).await?,
        None => {
            let matches =
                marketplace_execution::by_name(mysql, &model.namespace, &model.team_name, None)
                    .await
                    .map_err(dependency)?;
            unique(matches)?
        }
    };
    team.map(|team| (team, true))
        .ok_or_else(|| unavailable(model))
}

async fn resolve_continuation<M: Mysql>(
    mysql: &M,
    model: &ModelString,
    task: &Value,
    binding: Option<i64>,
) -> Result<Option<KindRow>, FastApiError> {
    let labels = &task["metadata"]["labels"];
    if labels["is_api_call"] != "true"
        || labels.get("projectRobotExecutionId").is_some()
        || !matches_request(task, model)
    {
        return Ok(None);
    }
    let team = match binding {
        Some(id) => marketplace_execution::by_id(mysql, id).await,
        None => {
            let Some(owner) = task["spec"]["teamRef"]["user_id"].as_i64() else {
                return Ok(None);
            };
            let rows = marketplace_execution::by_name(
                mysql,
                &model.namespace,
                &model.team_name,
                Some(owner),
            )
            .await
            .map_err(dependency)?;
            return unique(rows).map(|team| team.filter(|row| matches_reference(task, row)));
        }
    }
    .map_err(dependency)?;
    Ok(team.filter(|row| matches_reference(task, row)))
}

pub(crate) fn bound_team_id(task: &Value) -> Option<i64> {
    task["metadata"]["labels"][TEAM_LABEL]
        .as_str()?
        .parse()
        .ok()
}

fn matches_request(task: &Value, model: &ModelString) -> bool {
    let reference = &task["spec"]["teamRef"];
    reference["namespace"] == model.namespace && reference["name"] == model.team_name
}

fn unique(mut matches: Vec<KindRow>) -> Result<Option<KindRow>, FastApiError> {
    if matches.len() > 1 {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Multiple public marketplace agents match the requested model",
        ));
    }
    Ok(matches.pop())
}

pub(crate) fn matches_reference(task: &Value, team: &KindRow) -> bool {
    let reference = &task["spec"]["teamRef"];
    reference["name"] == team.name
        && reference["namespace"] == team.namespace
        && reference["user_id"] == team.user_id
}

pub(super) fn unavailable(model: &ModelString) -> FastApiError {
    FastApiError::detail(
        StatusCode::NOT_FOUND,
        format!(
            "Team '{}#{}' not found or not accessible",
            model.namespace, model.team_name
        ),
    )
}
