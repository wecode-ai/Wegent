// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::background_jobs::project::AutomationGateway;
use crate::user_reader::UserByIdReader;
use brz_http_server::{Response, StatusCode};
use serde_json::{Map, Value};
use std::sync::Arc;

use super::{CreateLoopIssue, FastApiError, SessionUser, create_loop_issue, invalid};
use crate::auth;

#[brz_http_server::post("/api/v1/loop-items", access = public)]
async fn create(
    #[inject(automation)] automation: &AutomationGateway,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(issue_notices)] issue_notices: &crate::cloud_projects::issue_creation::delivery::Queue,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    #[header("authorization")] authorization: Option<&str>,
    #[header("x-api-key")] api_key: Option<&str>,
    body: CreateLoopIssue<Map<String, Value>>,
) -> Result<Response, FastApiError> {
    let queue = &automation.queue;
    if let Some(project_id) = &body.project_id
        && body.request_id.is_none()
        && body.project_status.is_none()
    {
        let project_id = crate::cloud_projects::parse_project_id(project_id)?;
        let principal = wegent_identity::flexible_auth::DeferredFlexibleUser::from_headers(
            &queue.auth,
            &queue.mysql,
            authorization,
            api_key,
        )
        .await
        .map_err(|e| FastApiError::detail(e.status(), e.detail().to_string()))?;
        return crate::cloud_projects::issue_creation::create_board(
            automation,
            user_reader,
            issue_notices,
            &http,
            project_id,
            crate::cloud_projects::issue_creation::Creator::Deferred(principal),
            Value::Object(body.issue),
        )
        .await;
    }

    let user = auth::get_current_user(&queue.auth, &queue.mysql, authorization)
        .await
        .map_err(auth::session_auth_error)?;
    let issue = serde_json::from_value(Value::Object(body.issue))
        .map_err(|error| invalid(&error.to_string()))?;
    let created = create_loop_issue(
        &queue.mysql,
        queue.redis.as_ref(),
        queue.recipient.as_deref(),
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
