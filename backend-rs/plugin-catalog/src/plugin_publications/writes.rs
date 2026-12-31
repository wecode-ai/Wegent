// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{complete, create, idempotency};
use crate::transaction_outcome::{self, Completion};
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

#[brz_http_server::post("/api/plugins/publication-requests/:request_id/withdraw")]
async fn withdraw_plugin_publication_request(
    #[inject(state)] state: &CatalogState,
    #[auth] user: FlexibleUser,
    request_id: &str,
    #[header("idempotency-key")] header: Option<&str>,
) -> Result<Value, FastApiError> {
    let (id, _) = crate::http_compat::validation::path_id_and_body("request_id", request_id, None)?;
    idempotency::execute(
        &state.mysql,
        user.id,
        "publication_request.withdraw",
        idempotency::key(header)?,
        &format!("request:{id}"),
        &json!({}),
        || {
            transaction_outcome::run(
                &state.mysql,
                async |tx| {
                    create::change::withdraw(tx, user.id.into(), id)
                        .await
                        .map(Completion::Commit)
                },
                FastApiError::internal,
            )
        },
    )
    .await
}

#[brz_http_server::post("/api/plugins/publication-requests/:request_id/revisions")]
async fn create_plugin_publication_revision(
    #[inject(state)] state: &CatalogState,
    #[auth] user: FlexibleUser,
    request_id: &str,
    #[header("idempotency-key")] header: Option<&str>,
    body: &[u8],
) -> Result<HttpResponse<Value>, FastApiError> {
    let (id, payload, date) = create::revision(request_id, body)?;
    let response = idempotency::execute(
        &state.mysql,
        user.id,
        "publication_revision.create",
        idempotency::key(header)?,
        &format!("request:{id}"),
        &payload,
        || {
            transaction_outcome::run(
                &state.mysql,
                async |tx| {
                    create::change::revise(tx, user.id.into(), id, &payload, date)
                        .await
                        .map(Completion::Commit)
                },
                FastApiError::internal,
            )
        },
    )
    .await?;
    Ok(HttpResponse::new(response).status(StatusCode::CREATED))
}
