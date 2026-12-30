// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::{Query, StatusCode};
use serde::{Deserialize, Serialize};
use wegent_http_compat::FastApiError;
use wegent_models::response_catalog;

use crate::{
    ResponsesState,
    auth::ResponsesUser,
    error::rate_limit_exceeded,
    rate_limit::{self, RateLimit},
};

const MODELS_PATH: &str = "/api/v1/shell-models";

#[derive(Deserialize)]
struct ModelsQuery {
    shell_type: Option<String>,
}

#[derive(Serialize)]
struct ModelsResponse {
    models: Vec<String>,
}

#[brz_http_server::get("/api/v1/shell-models")]
async fn list_models(
    #[inject(state)] state: &ResponsesState,
    #[auth] user: ResponsesUser,
    query: Query<ModelsQuery>,
) -> Result<ModelsResponse, FastApiError> {
    let shell_type = parse_shell_type(query.shell_type.as_deref())?;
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
    let models =
        response_catalog::list_candidates(&state.mysql, user.id, &user.user_name, shell_type)
            .await
            .map_err(|error| {
                tracing::error!(%error, "Responses model catalog lookup failed");
                FastApiError::internal()
            })?;
    Ok(ModelsResponse { models })
}

fn parse_shell_type(shell_type: Option<&str>) -> Result<&'static str, FastApiError> {
    let shell_type = shell_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "shell_type is required"))?;
    ["ClaudeCode", "Codex", "ACP", "Agno", "Dify", "Chat"]
        .into_iter()
        .find(|supported| supported.eq_ignore_ascii_case(shell_type))
        .ok_or_else(|| FastApiError::detail(StatusCode::BAD_REQUEST, "unsupported shell_type"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_shell_models_without_the_old_agent_route() {
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;
        let routes = crate::registered_routes();
        assert_eq!(
            routes
                .iter()
                .filter(|(path, methods)| *path == MODELS_PATH && methods & GET != 0)
                .count(),
            1
        );
        assert!(!routes.iter().any(|(path, methods)| {
            *path == "/api/v1/agent-models" || (*path == MODELS_PATH && methods & POST != 0)
        }));
    }

    #[test]
    fn requires_a_supported_shell_type() {
        for input in [None, Some(""), Some(" ")] {
            let error = parse_shell_type(input).unwrap_err();
            assert_eq!(error.status(), StatusCode::BAD_REQUEST);
            assert_eq!(error.detail_message(), Some("shell_type is required"));
        }
        let error = parse_shell_type(Some("unknown")).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert_eq!(error.detail_message(), Some("unsupported shell_type"));
        assert_eq!(parse_shell_type(Some(" codex ")).unwrap(), "Codex");
        assert_eq!(parse_shell_type(Some("ClaudeCode")).unwrap(), "ClaudeCode");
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
