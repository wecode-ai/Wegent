// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::sync::Arc;

use brz_http_server::{Response, StatusCode};
use serde_json::{Map, Value};

use super::{CreateLoopIssue, FastApiError, SessionUser, create_loop_issue, invalid};
use crate::{auth, state::AppState};

#[brz_http_server::post("/api/v1/loop-items", access = public)]
async fn create(
    #[inject(state)] state: &Arc<AppState>,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-api-key")] api_key: Option<&str>,
    body: CreateLoopIssue<Map<String, Value>>,
) -> Result<Response, FastApiError> {
    if let Some(project_id) = &body.project_id
        && body.request_id.is_none()
        && body.project_status.is_none()
    {
        let project_id = crate::cloud_projects::parse_project_id(project_id)?;
        let mut headers = std::collections::HashMap::new();
        if let Some(token) = authorization {
            headers.insert("authorization".to_owned(), token.to_owned());
        }
        if let Some(key) = api_key {
            headers.insert("x-api-key".to_owned(), key.to_owned());
        }
        let user =
            wegent_identity::flexible_auth::get_current_user(&state.auth, &state.mysql, &headers)
                .await
                .map_err(|e| FastApiError::detail(e.status(), e.detail().to_string()))?;
        return crate::cloud_projects::issue_creation::create_board(
            state,
            &http,
            project_id,
            crate::cloud_projects::issue_creation::Creator::User(Arc::new(user)),
            Value::Object(body.issue),
        )
        .await;
    }

    let user = auth::get_current_user(&state.auth, &state.mysql, authorization)
        .await
        .map_err(auth::session_auth_error)?;
    let issue = serde_json::from_value(Value::Object(body.issue))
        .map_err(|error| invalid(&error.to_string()))?;
    let created = create_loop_issue(
        state,
        SessionUser(user),
        CreateLoopIssue {
            issue,
            project_id: body.project_id,
            project_status: body.project_status,
            request_id: body.request_id,
        },
    )
    .await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&created).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}
