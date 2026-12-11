// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Dispatch one committed collaboration-group automation run through Rust.

use brz_http_server::StatusCode;
use serde_json::{Value, json};

use crate::{background_jobs::project, http_compat::FastApiError, state::AppState};

#[brz_http_server::post("/api/internal/project-automation/dispatch-group")]
async fn dispatch_group(
    #[inject(state)] state: &AppState,
    #[auth] _service: crate::internal_auth::InternalService,
    body: Value,
) -> Result<Value, FastApiError> {
    let run_id = body["run_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "run_id is required")
        })?;
    project::dispatch_group_run(state, run_id)
        .await
        .map_err(|error| {
            tracing::error!(run_id, %error, "Collaboration-group automation dispatch failed");
            FastApiError::internal()
        })?;
    Ok(json!({"status":"ok"}))
}
