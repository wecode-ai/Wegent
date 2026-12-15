// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Independent Issue routing never delegates the owner's execution resources.
use super::authorization::agent_access;
use crate::{
    auth::SessionUser, cloud_projects::internal_error, http_compat::FastApiError, state::AppState,
};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_teams::{ExecutionPolicy, ModelPolicy};

#[cfg(test)]
#[path = "routing_tests.rs"]
pub(super) mod tests;

#[derive(Deserialize, Serialize)]
struct OwnerPolicies {
    execution_policy: Option<ExecutionPolicy>,
    model_policy: Option<ModelPolicy>,
}

#[derive(Serialize)]
struct Selection {
    mode: &'static str,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Routing {
    Owner(Box<OwnerPolicies>),
    Recipient {
        execution_policy: Selection,
        model_policy: Selection,
    },
}

async fn routing(
    tx: &mut impl MysqlTransaction,
    team_id: i64,
    actor: i32,
) -> MysqlResult<Option<Routing>> {
    let access = agent_access(actor, false);
    // Select the same leader as the editor. A recipient needs no Bot lookup.
    let team: Option<(i32, Option<Json<Value>>)> = tx
        .fetch_optional(
            format!(
                "SELECT k.user_id, IF(k.user_id=?, JSON_EXTRACT(k.json, CONCAT(
                    COALESCE(SUBSTRING_INDEX(JSON_UNQUOTE(
                        JSON_SEARCH(k.json,'one','leader',NULL,'$.spec.members[*].role')
                    ),'.role',1),'$.spec.members[0]'),'.botRef')), NULL)
                 FROM kinds k JOIN users u ON u.id=k.user_id AND u.is_active=TRUE
                 WHERE k.id=? AND {access} FOR SHARE"
            ),
            (actor, team_id),
        )
        .await?;
    let Some((owner, leader)) = team else {
        return Ok(None);
    };
    if actor != owner {
        const SELECT: Selection = Selection {
            mode: "user_select",
        };
        return Ok(Some(Routing::Recipient {
            execution_policy: SELECT,
            model_policy: SELECT,
        }));
    }
    let Some(Json(reference)) = leader else {
        return Ok(None);
    };
    let namespace = reference
        .get("namespace")
        .map_or(Some("default"), Value::as_str);
    let (Some(namespace), Some(name)) = (namespace, reference["name"].as_str()) else {
        return Ok(None);
    };
    let bot: Option<(Json<Box<OwnerPolicies>>,)> = tx
        .fetch_optional(
            "SELECT JSON_OBJECT('execution_policy',json->'$.spec.execution_policy',
                                'model_policy',json->'$.spec.model_policy')
             FROM kinds WHERE kind='Bot' AND user_id=? AND namespace=? AND name=?
                   AND is_active=TRUE FOR SHARE",
            (owner, namespace, name),
        )
        .await?;
    Ok(bot.map(|(Json(policies),)| Routing::Owner(policies)))
}

#[brz_http_server::get("/api/v1/collaboration-agents/:team_id/routing", api_log = false)]
async fn read_routing(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    team_id: i64,
) -> Result<Routing, FastApiError> {
    state
        .mysql
        .with_transaction(async |tx| routing(tx, team_id, user.id).await)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::not_found("Agent routing unavailable"))
}
