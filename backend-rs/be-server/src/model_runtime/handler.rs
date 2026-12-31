// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/model-runtime/responses`
//! (`app/api/endpoints/adapter/model_runtime.create_stateless_response`).
//!
//! Account and model reads share a transaction. Roll it back before calling
//! chat-shell so its response never consumes the database deadline.

use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use brz_http_server::{
    AuthFailure, AuthRequest, Authenticator, EphemeralBytesArena, Response, ResponseStream,
    StatusCode,
};
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};

use wegent_identity::runtime_model_auth::{
    TransactionRuntimeModelUser, runtime_model_user_in_transaction,
};

use crate::auth::AppAuthenticator;
use crate::filters::source_cors;
use crate::http_compat::FastApiError;

use crate::transaction_outcome::{self, Completion as TransactionCompletion};

use super::chat_shell::{self, Completion};
use super::request::{self, CreateRequest, ModelReference};

/// Only account credentials can select a model here. Scoped grants require
/// the proxy's binding checks and must be rejected before reading the body.
struct StatelessAccount(TransactionRuntimeModelUser);

impl Authenticator<StatelessAccount> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: AuthRequest<'a>,
    ) -> Result<StatelessAccount, AuthFailure> {
        let principal =
            <Self as Authenticator<TransactionRuntimeModelUser>>::authenticate(self, request)
                .await?;
        match principal {
            TransactionRuntimeModelUser::Session(_)
            | TransactionRuntimeModelUser::PersonalKeyHash(_) => Ok(StatelessAccount(principal)),
            _ => Err(AuthFailure::invalid_credentials("Bearer")),
        }
    }

    fn api_log_id<'a>(
        &'a self,
        account: &'a StatelessAccount,
    ) -> Option<&'a dyn std::fmt::Display> {
        self.api_log_id(&account.0)
    }

    fn reject(
        &self,
        request: AuthRequest<'_>,
        failure: AuthFailure,
        arena: &EphemeralBytesArena,
    ) -> Response {
        <Self as Authenticator<TransactionRuntimeModelUser>>::reject(self, request, failure, arena)
    }
}

/// `/api/model-runtime/responses`: authenticate, run the request transaction,
/// and render the JSON completion (or the SSE stream).
#[brz_http_server::post("/api/model-runtime/responses")]
async fn create_stateless_response(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[header("origin")] origin: Option<&str>,
    #[auth] account: StatelessAccount,
    body: Value,
) -> Response {
    let result = run(
        ResourceLookup {
            mysql,
            redis: redis.as_ref(),
            entity_resolvers: resolvers,
        },
        account,
        body,
    )
    .await;
    source_cors(
        result.unwrap_or_else(|error| {
            error.into_owned_http_error(&EphemeralBytesArena::new(1024), Into::into)
        }),
        origin,
    )
}

async fn run(
    lookup: ResourceLookup<'_>,
    account: StatelessAccount,
    body: Value,
) -> Result<Response, FastApiError> {
    let request = transaction_outcome::run(
        lookup.mysql,
        async |transaction| {
            let (user, _, _) = runtime_model_user_in_transaction(transaction, account.0).await?;
            let mut request = request::parse(body)?;
            if let Some(reference) = &request.model_ref {
                let (model, config) = resolve_model(transaction, &lookup, &user, reference).await?;
                request.model = model;
                request.model_config = Some(config);
            }
            Ok(TransactionCompletion::Rollback(request))
        },
        FastApiError::unhandled,
    )
    .await?;
    complete(&request).await
}

async fn complete(request: &CreateRequest) -> Result<Response, FastApiError> {
    let completion = Completion {
        model: &request.model,
        input: &request.input,
        instructions: request.instructions.as_ref(),
        model_config: request.model_config.as_ref(),
        metadata: request.metadata.as_ref(),
        tools: request.tools.as_ref(),
    };
    if request.stream {
        let upstream = chat_shell::send(&completion, true).await?;
        let body = chat_shell::reemit(upstream);
        return Ok(Response::stream(StatusCode::OK, ResponseStream::new(body))
            .content_type(wegent_responses_streaming::streaming::SSE_CONTENT_TYPE));
    }
    let output_text = chat_shell::complete_text(&completion).await?;
    let created_at = pydantic_utc_datetime(Utc::now());
    let bytes = render_result(&output_text, &request.model, &created_at)?;
    Ok(Response::owned_bytes(StatusCode::OK, bytes).content_type("application/json"))
}

/// `resolve_llm_proxy_model_config` when `model_ref` is present.
async fn resolve_model(
    transaction: &mut brz_mysql::MysqlTransactionService,
    lookup: &ResourceLookup<'_>,
    user: &crate::auth::UserRow,
    reference: &ModelReference,
) -> Result<(String, Value), FastApiError> {
    let ModelReference {
        name,
        model_type,
        namespace,
        resource_user_id,
    } = reference;
    let spec = crate::llm_proxy::resolve_model_spec_in_transaction(
        transaction,
        lookup,
        user,
        name,
        model_type,
        namespace,
        *resource_user_id,
    )
    .await?;
    let config = crate::llm_proxy::model_config::processed_model_config(
        &spec,
        i64::from(user.id),
        &user.user_name,
    )?;
    let model = config
        .get("model_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if model.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Resolved model configuration has no model_id",
        ));
    }
    Ok((model, config))
}

/// `StatelessResponseCreateResult` in pydantic field order.
fn render_result(
    output_text: &str,
    model: &str,
    created_at: &str,
) -> Result<Vec<u8>, FastApiError> {
    let mut object = Map::new();
    object.insert(
        "output_text".to_string(),
        Value::String(output_text.to_string()),
    );
    object.insert("model".to_string(), Value::String(model.to_string()));
    object.insert(
        "created_at".to_string(),
        Value::String(created_at.to_string()),
    );
    serde_json::to_vec(&Value::Object(object)).map_err(|error| {
        tracing::error!(%error, "model runtime response serialization failed");
        FastApiError::unhandled()
    })
}

/// Pydantic v2 `datetime` serialization: `Z` for UTC, with the fraction only
/// when the microsecond component is non-zero and always six digits.
pub(super) fn pydantic_utc_datetime(timestamp: DateTime<Utc>) -> String {
    if timestamp.timestamp_subsec_micros() == 0 {
        timestamp.format("%Y-%m-%dT%H:%M:%SZ").to_string()
    } else {
        timestamp.format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string()
    }
}
