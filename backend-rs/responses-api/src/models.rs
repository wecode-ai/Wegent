// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::{Query, StatusCode};
use serde::{Deserialize, Serialize};
use wegent_http_compat::FastApiError;

use crate::{
    ResponsesState,
    auth::ResponsesUser,
    error::rate_limit_exceeded,
    rate_limit::{self, RateLimit},
};

const MODELS_PATH: &str = "/api/v1/agent-models";

#[derive(Deserialize)]
struct ModelsQuery {
    agent: Option<String>,
}

#[derive(Serialize)]
struct ModelsResponse {
    models: Vec<String>,
}

#[brz_http_server::get("/api/v1/agent-models")]
async fn list_models(
    #[inject(state)] state: &ResponsesState,
    #[auth] user: ResponsesUser,
    query: Query<ModelsQuery>,
) -> Result<ModelsResponse, FastApiError> {
    let (namespace, team_name) = parse_agent(query.agent.as_deref())?;
    let limit = RateLimit::get_response();
    let key = match user.api_key_id {
        Some(id) => format!("api-key-id:{id}"),
        None => format!("user:{}", user.id),
    };
    if !rate_limit::hit(state.redis.as_ref(), limit, &key, MODELS_PATH).await {
        let error = rate_limit_exceeded(limit);
        return Err(FastApiError::json_body(
            error.status,
            serde_json::json!({ "error": error.error }),
        ));
    }
    let models = state
        .commands
        .list_models(&user, namespace, team_name)
        .await?;
    Ok(ModelsResponse { models })
}

fn parse_agent(agent: Option<&str>) -> Result<(&str, &str), FastApiError> {
    let agent = agent
        .map(str::trim)
        .filter(|agent| !agent.is_empty())
        .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "agent is required"))?;
    agent
        .split_once('#')
        .map(|(namespace, name)| (namespace.trim(), name.trim()))
        .filter(|(namespace, name)| {
            !namespace.is_empty() && !name.is_empty() && !name.contains('#')
        })
        .ok_or_else(|| {
            FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "agent must use namespace#team_name",
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_an_agent_without_a_model_suffix() {
        assert_eq!(
            parse_agent(None).unwrap_err().detail_message(),
            Some("agent is required")
        );
        for agent in [
            None,
            Some(""),
            Some(" "),
            Some("agent"),
            Some("#agent"),
            Some("default#agent#model"),
        ] {
            assert_eq!(
                parse_agent(agent).unwrap_err().status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            parse_agent(Some("default#智能体")).unwrap(),
            ("default", "智能体")
        );
        assert_eq!(
            parse_agent(Some(" default # my assistant ")).unwrap(),
            ("default", "my assistant")
        );
    }

    #[test]
    fn success_contains_only_model_ids() {
        assert_eq!(
            serde_json::to_value(ModelsResponse {
                models: vec!["fast-model".into()]
            })
            .unwrap(),
            serde_json::json!({"models": ["fast-model"]}),
        );
        assert_eq!(
            serde_json::to_value(ModelsResponse { models: Vec::new() }).unwrap(),
            serde_json::json!({"models": []}),
        );
    }
}
