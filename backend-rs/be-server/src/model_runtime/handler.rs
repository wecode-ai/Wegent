// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/model-runtime/responses`
//! (`app/api/endpoints/adapter/model_runtime.create_stateless_response`).
//!
//! `get_runtime_account` shares the request transaction with the optional
//! Model CRD read and the chat-shell call. [`run_until_response`] rolls it
//! back after the response is released.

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

use crate::transaction_outcome::{
    Completion as TransactionCompletion, ResponseBodyLease, run_until_response,
};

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
    let (result, lease) = run(
        ResourceLookup {
            mysql,
            redis: redis.as_ref(),
            entity_resolvers: resolvers,
        },
        account,
        body,
    )
    .await;
    match result {
        Ok(Outcome::Json(bytes)) => source_cors(
            Response::owned_bytes(StatusCode::OK, lease.hold(bytes))
                .content_type("application/json"),
            origin,
        ),
        Ok(Outcome::Stream(upstream)) => {
            let body = chat_shell::reemit(upstream, lease);
            source_cors(
                Response::stream(StatusCode::OK, ResponseStream::new(body))
                    .content_type(wegent_responses_streaming::streaming::SSE_CONTENT_TYPE),
                origin,
            )
        }
        Err(error) => source_cors(
            error.into_owned_http_error(&EphemeralBytesArena::new(1024), |bytes| lease.hold(bytes)),
            origin,
        ),
    }
}

/// The rendered outcome held until the response body is released.
enum Outcome {
    Json(Vec<u8>),
    Stream(brz_http::Response),
}

/// Run the source endpoint body on the request-scoped transaction.
async fn run(
    lookup: ResourceLookup<'_>,
    account: StatelessAccount,
    body: Value,
) -> (Result<Outcome, FastApiError>, ResponseBodyLease) {
    let mysql = lookup.mysql.clone();
    let redis = lookup.redis.cloned();
    let entity_resolvers = lookup.entity_resolvers.clone();
    run_until_response(
        lookup.mysql,
        move |transaction| {
            Box::pin(async move {
                let (user, _, _) =
                    runtime_model_user_in_transaction(transaction, account.0).await?;
                let request = request::parse(body)?;
                let (model, model_config) = resolve_model(
                    transaction,
                    &mysql,
                    redis.as_ref(),
                    &entity_resolvers,
                    &user,
                    &request,
                )
                .await?;
                let completion = Completion {
                    model: &model,
                    input: &request.input,
                    instructions: request.instructions.as_ref(),
                    model_config: model_config.as_ref(),
                    metadata: request.metadata.as_ref(),
                    tools: request.tools.as_ref(),
                };
                let outcome = if request.stream {
                    Outcome::Stream(chat_shell::send(&completion, true).await?)
                } else {
                    let output_text = chat_shell::complete_text(&completion).await?;
                    let created_at = pydantic_utc_datetime(Utc::now());
                    Outcome::Json(render_result(&output_text, &model, &created_at)?)
                };
                Ok(TransactionCompletion::Rollback(outcome))
            })
        },
        FastApiError::unhandled,
    )
    .await
}

/// `resolve_llm_proxy_model_config` when `model_ref` is present, else the
/// caller's `model`/`model_config` passthrough.
async fn resolve_model(
    transaction: &mut brz_mysql::MysqlTransactionService,
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    entity_resolvers: &EntityResolvers,
    user: &crate::auth::UserRow,
    request: &CreateRequest,
) -> Result<(String, Option<Value>), FastApiError> {
    let Some(reference) = &request.model_ref else {
        return Ok((request.model.clone(), request.model_config.clone()));
    };
    let ModelReference {
        name,
        model_type,
        namespace,
        resource_user_id,
    } = reference;
    let lookup = crate::llm_proxy::ModelLookup {
        mysql,
        redis,
        entity_resolvers,
    };
    let spec = crate::llm_proxy::resolve_model_spec_in_transaction(
        transaction,
        &lookup,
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
    Ok((model, Some(config)))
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
