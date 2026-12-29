// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve the public chat agent's base capabilities for Bot creation and updates.
use serde_json::{Value, json};
use wegent_resource_store::owned_kind::{KIND_COLUMNS, OwnedKindRow};

use super::update::{bad, db};
use crate::{TeamsState, http_compat::FastApiError, sql_support::quote_sql_literal};

async fn public(
    state: &TeamsState,
    kind: &str,
    name: &str,
    scope: &str,
) -> Result<Option<OwnedKindRow>, FastApiError> {
    let kind = quote_sql_literal(kind);
    let name = quote_sql_literal(name);
    let scope = quote_sql_literal(scope);
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = {kind} \
         AND kinds.name = {name} AND kinds.namespace = {scope} AND kinds.is_active IS true LIMIT 1"
    );
    state.mysql.fetch_optional(sql, ()).await.map_err(db)
}

pub(super) async fn base_ghost(state: &TeamsState) -> Result<Value, FastApiError> {
    let (_, name, scope) = crate::config::DefaultTeamsConfig::from_env()
        .parsed()
        .into_iter()
        .find(|(mode, _, _)| *mode == "chat")
        .ok_or_else(|| bad("Default chat agent is not configured"))?;
    let team = public(state, "Team", &name, &scope)
        .await?
        .ok_or_else(|| bad("Default chat agent is unavailable"))?;
    let members = team.json.0["spec"]["members"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let leader = members
        .iter()
        .find(|m| m["role"] == "leader")
        .or_else(|| members.first())
        .ok_or_else(|| bad("Default chat agent has no bot"))?;
    let bot = &leader["botRef"];
    let row = public(
        state,
        "Bot",
        bot["name"].as_str().ok_or_else(FastApiError::internal)?,
        bot["namespace"].as_str().unwrap_or("default"),
    )
    .await?
    .ok_or_else(|| bad("Default chat agent bot is unavailable"))?;
    let ghost = &row.json.0["spec"]["ghostRef"];
    Ok(
        json!({"name":ghost["name"].as_str().ok_or_else(FastApiError::internal)?,"namespace":ghost["namespace"].as_str().unwrap_or("default"),"user_id":0}),
    )
}
