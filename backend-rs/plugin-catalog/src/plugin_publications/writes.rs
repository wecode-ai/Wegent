// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{complete, create, idempotency};
use crate::{CatalogState, http_compat::FastApiError};
use brz_http_server::{HttpResponse, StatusCode};
use serde_json::{Value, json};
use wegent_identity::flexible_auth::FlexibleUser;

#[brz_http_server::post("/api/plugins/publication-requests")]
async fn create_plugin_publication_request(
    #[inject(state)] state: &CatalogState,
    #[auth] user: FlexibleUser,
    #[header("idempotency-key")] header: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<Value>, FastApiError> {
    let response = create::create(state, user.id, header, body).await?;
    Ok(HttpResponse::new(response).status(StatusCode::CREATED))
}

#[brz_http_server::post(
    "/api/plugins/publication-requests/:request_id/revisions/:revision/complete"
)]
async fn complete_plugin_publication_revision(
    #[inject(state)] state: &CatalogState,
    #[auth] user: FlexibleUser,
    request_id: i64,
    revision: i64,
    #[header("idempotency-key")] header: Option<&str>,
) -> Result<Value, FastApiError> {
    idempotency::execute(
        &state.mysql,
        user.id,
        "publication_revision.complete",
        idempotency::key(header)?,
        &format!("request:{request_id}:revision:{revision}"),
        &json!({}),
        || complete::complete(state, user.id, request_id, revision),
    )
    .await
}
