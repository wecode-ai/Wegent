// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Acquire a Wework transcript lease with POST or renew a fenced lease with PUT.
//!
//! Mirrors `app.api.endpoints.wework_transcripts.acquire_lease_endpoint` and
//! `app.services.wework_transcript_service.acquire_lease` (router prefix
//! `/wework-transcripts`, mounted under the app prefix `/api`):
//! authenticate the bearer token, validate the fork request, load the owned row
//! under `SELECT ... FOR UPDATE`, resolve an optional parent fork point,
//! create the transcript when it does not exist, enforce the fork-identity and
//! lease-holder rules, write only the columns SQLAlchemy marked dirty, commit,
//! and re-read the row with `db.refresh`. The response renders the refreshed
//! row as `TranscriptLeaseResponse` with `by_alias=True` (camelCase).
//!
//! SQLAlchemy holds the row lock from `get_transcript(for_update=True)` until
//! `db.commit()` and rolls the session back when the endpoint raises. The
//! target keeps those statements on one writer transaction for the same
//! reason: the lock must span the flush, and `brz-mysql` rejects a pool-level
//! `FOR UPDATE` read. The `db.refresh` re-read follows the commit on the shared
//! pool, exactly where the source issues it.

use brz_http_server::{EphemeralBytesArena, IntoHttpError, Response, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlTransaction, RequestMysql};
use chrono::{NaiveDateTime, Utc};
use serde_json::json;

use crate::http_compat::FastApiError;
use crate::text_protocol;
use crate::wework_transcript_lease_transaction::{self as transaction, Completion};
use crate::wework_transcript_segment_manifest::PORTABLE_FORMAT;
use crate::wework_transcripts::{
    EPOCH_TIME, TranscriptRow, format_datetime, transcript_error, transcript_not_found,
};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_http_compat::source_cors;

/// `TranscriptLeaseRequest.ttl_seconds` default (`Field(default=60, ...)`).
const DEFAULT_TTL_SECONDS: i64 = 60;
/// `TranscriptLeaseRequest.ttl_seconds` bounds (`ge=15, le=300`).
const MIN_TTL_SECONDS: i64 = 15;
const MAX_TTL_SECONDS: i64 = 300;
/// `TranscriptLeaseRequest.client_id` bounds (`min_length=1, max_length=100`)
/// and the `parent_transcript_id` bounds.
const MAX_CLIENT_ID_CHARS: usize = 100;
const MAX_PARENT_ID_CHARS: usize = 100;
/// `TranscriptLeaseRequest.title` bound (`max_length=512`).
const MAX_TITLE_CHARS: usize = 512;

/// Arena chunk size for the consumed `FastApiError` rendering. The lease
/// response itself is owned bytes; only the error body is arena-backed, and
/// the largest error this handler raises is well under a kilobyte.
const RESPONSE_ARENA_BYTES: usize = 1024;

/// `db.refresh(transcript)` — the ORM re-selects the row by primary key with
/// unaliased columns after the committed update. Recorded immediately after
/// `COMMIT` in the lease exchange.
pub(crate) const REFRESH_TRANSCRIPT_QUERY: &str = "SELECT wework_transcripts.id, wework_transcripts.user_id, \
     wework_transcripts.transcript_id, wework_transcripts.parent_transcript_id, \
     wework_transcripts.forked_at_sequence, wework_transcripts.title, \
     wework_transcripts.state, wework_transcripts.current_sequence, \
     wework_transcripts.archived_through_sequence, wework_transcripts.writer_client_id, \
     wework_transcripts.writer_fencing_token, wework_transcripts.writer_lease_expires_at, \
     wework_transcripts.archived_at, wework_transcripts.created_at, \
     wework_transcripts.updated_at \nFROM wework_transcripts \nWHERE wework_transcripts.id = ?";

/// `TranscriptLeaseRequest` (`app.schemas.wework_transcript`), camelCase wire
/// names with the source defaults. `populate_by_name=True` only adds the
/// snake_case aliases, which the recording never sends.
#[derive(Debug, Clone, PartialEq)]
struct LeaseRequest {
    client_id: String,
    ttl_seconds: i64,
    title: Option<String>,
    parent_transcript_id: Option<String>,
    forked_at_sequence: Option<i64>,
}

/// `TranscriptLeaseResponse` (`app.schemas.wework_transcript`), rendered with
/// the source field order so the serialized bytes match the recording.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptLeaseResponse {
    transcript_id: String,
    client_id: String,
    fencing_token: i64,
    expires_at: String,
    current_sequence: i64,
    portable_turn_format: &'static str,
    portable_preview: bool,
}

/// The refreshed `wework_transcripts` row, decoded from
/// [`REFRESH_TRANSCRIPT_QUERY`]'s unaliased projection. Only the fields the
/// lease response renders are read.
#[derive(Debug, FromMysqlRow)]
struct RefreshedRow {
    #[mysql(rename = "transcript_id")]
    transcript_id: String,
    #[mysql(rename = "writer_client_id")]
    writer_client_id: String,
    #[mysql(rename = "writer_fencing_token")]
    writer_fencing_token: i64,
    #[mysql(rename = "writer_lease_expires_at")]
    writer_lease_expires_at: NaiveDateTime,
    #[mysql(rename = "current_sequence")]
    current_sequence: i64,
}

/// The loaded transcript state the lease rules branch on.
#[derive(Debug, Clone)]
struct StoredLease {
    row_id: i64,
    parent_transcript_id: String,
    forked_at_sequence: i64,
    title: String,
    writer_client_id: String,
    writer_fencing_token: i64,
    writer_lease_expires_at: NaiveDateTime,
}

/// The write SQLAlchemy would flush for this acquire: the dirty column list in
/// mapper order, already rendered as inline literals, plus the row id.
#[derive(Debug, PartialEq)]
struct UpdatePlan {
    set_clause: String,
    row_id: i64,
}

/// `WeworkTranscriptError` raised by `acquire_lease` before `db.commit()`.
#[derive(Debug, PartialEq)]
enum LeaseError {
    InvalidFork,
    ForkIdentityConflict,
    LeaseHeld,
}

impl LeaseError {
    fn into_http(self) -> FastApiError {
        match self {
            LeaseError::InvalidFork => transcript_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_fork",
                "Wework transcript parent and fork point must be provided together",
            ),
            LeaseError::ForkIdentityConflict => transcript_error(
                StatusCode::CONFLICT,
                "fork_identity_conflict",
                "Wework transcript already exists with a different parent",
            ),
            LeaseError::LeaseHeld => transcript_error(
                StatusCode::CONFLICT,
                "lease_held",
                "Wework transcript is being edited on another device",
            ),
        }
    }
}

/// POST /api/wework-transcripts/{transcript_id}/lease.
/// The injected MySQL handle carries the request context into the lease transaction.
#[brz_http_server::post("/api/wework-transcripts/:transcript_id/lease")]
async fn acquire_lease(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    transcript_id: &str,
    #[header("origin")] origin: Option<&str>,
    #[auth] user: crate::auth::TransactionSessionUser,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    let reply = acquire_lease_impl(&mysql, &user, transcript_id, &body).await;
    lease_response(reply, origin)
}

/// Renewal validates the same body as acquisition. It never creates a row,
/// changes the fork or title, or grants a new fencing token.
#[brz_http_server::put("/api/wework-transcripts/:transcript_id/lease/:fencing_token")]
async fn renew_lease(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    transcript_id: &str,
    fencing_token: &str,
    #[header("origin")] origin: Option<&str>,
    #[auth] user: crate::auth::TransactionSessionUser,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    let reply = renew_lease_impl(&mysql, &user, transcript_id, fencing_token, &body).await;
    lease_response(reply, origin)
}

fn parse_fencing_token(token: &str) -> Result<i64, FastApiError> {
    token.trim().parse().map_err(|_| {
        FastApiError::request_validation(json!([{
            "type":"int_parsing", "loc":["path","fencing_token"],
            "msg":"Input should be a valid integer, unable to parse string as an integer",
            "input":token,
        }]))
    })
}

async fn renew_lease_impl(
    mysql: &impl Mysql,
    session: &crate::auth::TransactionSessionUser,
    transcript_id: &str,
    fencing_token: &str,
    body: &serde_json::Value,
) -> Result<TranscriptLeaseResponse, FastApiError> {
    let row_id = transaction::run(
        mysql,
        async |tx| {
            let user = crate::auth::session_user_in_transaction(tx, session)
                .await
                .map_err(crate::auth::session_auth_error)?;
            let fencing_token = parse_fencing_token(fencing_token)?;
            let request = parse_lease_request(body)?;
            let row_id = transaction::lock_current_lease(
                tx,
                user.id,
                transcript_id,
                &request.client_id,
                fencing_token,
            )
            .await?;
            let renewed = Utc::now().naive_utc();
            let updated = Utc::now().naive_utc();
            let expiry = renewed + chrono::Duration::seconds(request.ttl_seconds);
            let update = text_protocol::lease_expiry_text_statement(
                &sql_datetime(expiry),
                &sql_datetime(updated),
                row_id,
            );
            tx.execute(update.as_str(), ()).await.map_err(|error| {
                tracing::error!(%error, "wework_transcripts renewal update failed");
                FastApiError::unhandled()
            })?;
            Ok(Completion::Commit(row_id))
        },
        FastApiError::unhandled,
    )
    .await?;
    refresh_lease(mysql, row_id).await
}

/// Renders the lease result inside the source's CORS boundary.
///
/// The source `CORSMiddleware` emits `Vary: Origin` only when the request
/// carries an `Origin`; its `409`/`404` errors pass through the same wrapper as
/// the `200` body, so both responses share one decision here.
fn lease_response(
    reply: Result<TranscriptLeaseResponse, FastApiError>,
    origin: Option<&str>,
) -> Result<Response, FastApiError> {
    let response = match reply {
        Ok(body) => serde_json::to_vec(&body)
            .map(|bytes| {
                Response::owned_bytes(StatusCode::OK, bytes).content_type("application/json")
            })
            .map_err(|error| {
                tracing::error!(%error, "wework_transcripts lease serialization failure");
                FastApiError::unhandled()
            })?,
        Err(error) => error.into_http_error(&EphemeralBytesArena::new(RESPONSE_ARENA_BYTES)),
    };
    Ok(source_cors(response, origin))
}

/// Handler body for `POST /api/wework-transcripts/{transcript_id}/lease`.
///
/// The source endpoint and `get_current_user` share one `Depends(get_db)`
/// session, so `get_current_user`'s user read opens the very transaction the
/// lease write commits: `SELECT users`, `SELECT ... FOR UPDATE`, `UPDATE`,
/// `COMMIT` all run on the request's connection. The session lookup therefore
/// runs inside this transaction, before the fork validation and the row lock.
async fn acquire_lease_impl(
    mysql: &impl Mysql,
    session: &crate::auth::TransactionSessionUser,
    transcript_id: &str,
    body: &serde_json::Value,
) -> Result<TranscriptLeaseResponse, FastApiError> {
    let (user_id, request, first) = transaction::run(
        mysql,
        async |transaction| {
            let user = crate::auth::session_user_in_transaction(transaction, session)
                .await
                .map_err(crate::auth::session_auth_error)?;
            // `_validate_fork_request`: a parent without a fork point (or the
            // reverse) is rejected after authentication and before the lock.
            let request = parse_lease_request(body)?;
            if request.parent_transcript_id.is_some() != request.forked_at_sequence.is_some() {
                return Err(LeaseError::InvalidFork.into_http());
            }

            let attempt =
                acquire_lease_on(transaction, user.id, transcript_id, &request, None).await?;
            Ok(match attempt {
                LeaseAttempt::Granted(_) => Completion::Commit((user.id, request, attempt)),
                LeaseAttempt::ConcurrentCreation(_) => {
                    Completion::Rollback((user.id, request, attempt))
                }
            })
        },
        FastApiError::unhandled,
    )
    .await?;

    let row_id = match first {
        LeaseAttempt::Granted(row_id) => row_id,
        // `except IntegrityError: db.rollback()`: the aborted transaction is
        // gone, so the concurrently created row is locked again in a new one.
        LeaseAttempt::ConcurrentCreation(context) => {
            transaction::run(
                mysql,
                async |transaction| {
                    let attempt = acquire_lease_on(
                        transaction,
                        user_id,
                        transcript_id,
                        &request,
                        Some(context),
                    )
                    .await?;
                    match attempt {
                        LeaseAttempt::Granted(row_id) => Ok(Completion::Commit(row_id)),
                        // `query.one()` raises `NoResultFound` when the row is
                        // removed again before the re-lock.
                        LeaseAttempt::ConcurrentCreation(_) => Err(FastApiError::unhandled()),
                    }
                },
                FastApiError::unhandled,
            )
            .await?
        }
    };

    refresh_lease(mysql, row_id).await
}

async fn refresh_lease(
    mysql: &impl Mysql,
    row_id: i64,
) -> Result<TranscriptLeaseResponse, FastApiError> {
    // `db.refresh(transcript)`: after the commit SQLAlchemy re-selects the
    // committed row by primary key in a new implicit read transaction. The
    // source driver renders it as one text `COM_QUERY` with the id inlined.
    let refresh_query = text_protocol::transcript_refresh_text_statement(row_id);
    let refreshed: Option<RefreshedRow> = mysql
        .fetch_optional(refresh_query.as_str(), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, "wework_transcripts database dependency failure");
            FastApiError::unhandled()
        })?;
    let Some(refreshed) = refreshed else {
        return Err(FastApiError::unhandled());
    };

    Ok(TranscriptLeaseResponse {
        transcript_id: refreshed.transcript_id,
        client_id: refreshed.writer_client_id,
        fencing_token: refreshed.writer_fencing_token,
        expires_at: format_datetime(&refreshed.writer_lease_expires_at),
        current_sequence: refreshed.current_sequence,
        portable_turn_format: PORTABLE_FORMAT,
        portable_preview: false,
    })
}

/// One locked attempt at acquiring the lease: everything `acquire_lease` runs
/// between `get_transcript(..., for_update=True)` and `db.commit()`.
enum LeaseAttempt {
    /// The flush is written and the transaction commits the row id.
    Granted(i64),
    /// The INSERT hit the transcript uniqueness constraint; the source rolls
    /// back and re-locks the concurrently created row with `context`.
    ConcurrentCreation(LeaseContext),
}

/// The values `acquire_lease` computes once, before it can lose the creation
/// race, and reuses for the retried attempt.
struct LeaseContext {
    now: NaiveDateTime,
    parent_transcript_id: String,
    forked_at_sequence: i64,
}

async fn acquire_lease_on<T: MysqlTransaction>(
    transaction: &mut T,
    user_id: i32,
    transcript_id: &str,
    request: &LeaseRequest,
    context: Option<LeaseContext>,
) -> Result<LeaseAttempt, FastApiError> {
    let lock_query =
        text_protocol::transcript_by_id_for_update_text_statement(user_id, transcript_id);
    let stored: Option<TranscriptRow> = transaction
        .fetch_optional(lock_query.as_str(), ())
        .await
        .map_err(|error| {
        tracing::error!(%error, "wework_transcripts database dependency failure");
        FastApiError::unhandled()
    })?;

    let allow_create = context.is_none();
    let context = match context {
        Some(context) => context,
        None => {
            // `now = utcnow()` — computed after the lock read and before the
            // parent read, and reused for the lease expiry and update time.
            let now = Utc::now().naive_utc();

            let parent_transcript_id = request.parent_transcript_id.clone().unwrap_or_default();
            let mut forked_at_sequence = request.forked_at_sequence.unwrap_or(0);
            if let Some(parent_id) = request.parent_transcript_id.as_deref() {
                let parent_lock_query =
                    text_protocol::transcript_by_id_for_update_text_statement(user_id, parent_id);
                let parent: Option<TranscriptRow> = transaction
                    .fetch_optional(parent_lock_query.as_str(), ())
                    .await
                    .map_err(|error| {
                        tracing::error!(%error, "wework_transcripts database dependency failure");
                        FastApiError::unhandled()
                    })?;
                let Some(parent) = parent else {
                    // `get_transcript` raises `transcript_not_found`; the
                    // request-scoped session rolls the locked transaction back.
                    return Err(transcript_not_found());
                };
                forked_at_sequence = forked_at_sequence.min(parent.current_sequence);
            }

            LeaseContext {
                now,
                parent_transcript_id,
                forked_at_sequence,
            }
        }
    };
    let LeaseContext {
        now,
        parent_transcript_id,
        forked_at_sequence,
    } = context;

    let stored = match stored {
        Some(row) => StoredLease {
            row_id: row.id,
            parent_transcript_id: row.parent_transcript_id.clone(),
            forked_at_sequence: row.forked_at_sequence,
            title: row.title.clone(),
            writer_client_id: row.writer_client_id.clone(),
            writer_fencing_token: row.writer_fencing_token,
            writer_lease_expires_at: row.writer_lease_expires_at,
        },
        None if !allow_create => return Err(FastApiError::unhandled()),
        None => {
            let created_at = Utc::now().naive_utc();
            let updated_at = Utc::now().naive_utc();
            let title = request.title.clone().unwrap_or_default();
            let insert = text_protocol::transcript_insert_text_statement(
                user_id,
                transcript_id,
                &parent_transcript_id,
                forked_at_sequence,
                &title,
                &sql_datetime(created_at),
                &sql_datetime(updated_at),
            );
            let inserted = match transaction.execute(insert.as_str(), ()).await {
                Ok(execution) => execution,
                // `except IntegrityError: db.rollback()` — another request
                // created the transcript first.
                Err(error) if error.is_duplicate_key() => {
                    return Ok(LeaseAttempt::ConcurrentCreation(LeaseContext {
                        now,
                        parent_transcript_id,
                        forked_at_sequence,
                    }));
                }
                Err(error) => {
                    tracing::error!(%error, "wework_transcripts database dependency failure");
                    return Err(FastApiError::unhandled());
                }
            };
            StoredLease {
                row_id: i64::try_from(inserted.last_insert_id).unwrap_or(0),
                parent_transcript_id: parent_transcript_id.clone(),
                forked_at_sequence,
                title,
                writer_client_id: String::new(),
                writer_fencing_token: 0,
                writer_lease_expires_at: EPOCH_TIME,
            }
        }
    };

    let plan = apply_lease_rules(
        &stored,
        request,
        &parent_transcript_id,
        forked_at_sequence,
        now,
    )
    .map_err(LeaseError::into_http)?;

    let update_query = text_protocol::lease_update_text_statement(&plan.set_clause, plan.row_id);
    transaction
        .execute(update_query.as_str(), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, "wework_transcripts database dependency failure");
            FastApiError::unhandled()
        })?;
    Ok(LeaseAttempt::Granted(plan.row_id))
}

/// `acquire_lease`'s in-memory branch after the row is loaded or created:
/// the fork-identity check, the lease-holder check, and the exact dirty-column
/// set SQLAlchemy would flush. Mirrors
/// `app.services.wework_transcript_service.acquire_lease`.
fn apply_lease_rules(
    stored: &StoredLease,
    request: &LeaseRequest,
    parent_transcript_id: &str,
    forked_at_sequence: i64,
    now: NaiveDateTime,
) -> Result<UpdatePlan, LeaseError> {
    if stored.parent_transcript_id != parent_transcript_id
        || stored.forked_at_sequence != forked_at_sequence
    {
        return Err(LeaseError::ForkIdentityConflict);
    }

    let lease_active = stored.writer_lease_expires_at > now;
    if lease_active && stored.writer_client_id != request.client_id {
        return Err(LeaseError::LeaseHeld);
    }

    let expiry = now + chrono::Duration::seconds(request.ttl_seconds);
    let mut columns: Vec<String> = Vec::with_capacity(5);
    // SQLAlchemy emits the dirty attributes in mapper (declaration) order; the
    // source driver inlines each literal into one text statement.
    if let Some(title) = request.title.as_ref()
        && title != &stored.title
    {
        columns.push(format!("title={}", quote_sql_literal(title)));
    }
    if stored.writer_client_id != request.client_id {
        columns.push(format!(
            "writer_client_id={}",
            quote_sql_literal(&request.client_id)
        ));
    }
    if stored.writer_client_id != request.client_id || !lease_active {
        columns.push(format!(
            "writer_fencing_token={}",
            stored.writer_fencing_token + 1
        ));
    }
    columns.push(format!(
        "writer_lease_expires_at={}",
        quote_sql_literal(&sql_datetime(expiry))
    ));
    columns.push(format!(
        "updated_at={}",
        quote_sql_literal(&sql_datetime(now))
    ));

    Ok(UpdatePlan {
        set_clause: columns.join(", "),
        row_id: stored.row_id,
    })
}

/// `WEWORK_TRANSCRIPT` naive-UTC binding, matching the source
/// `utcnow()` value and the `DATETIME(6)` columns.
pub(super) fn sql_datetime(value: NaiveDateTime) -> String {
    let pattern = if value.and_utc().timestamp_subsec_micros() == 0 {
        "%Y-%m-%d %H:%M:%S"
    } else {
        "%Y-%m-%d %H:%M:%S%.6f"
    };
    value.format(pattern).to_string()
}

/// FastAPI validates the JSON body against `TranscriptLeaseRequest` before the
/// endpoint body runs; failures render the application's
/// `validation_exception_handler` body (`app/core/exceptions.py`), which
/// replaces FastAPI's default `detail` array with
/// `{"error_code":422,"detail":"Request parameter validation failed",
/// "errors":[...]}`.
fn parse_lease_request(body: &serde_json::Value) -> Result<LeaseRequest, FastApiError> {
    let Some(object) = body.as_object() else {
        return Err(FastApiError::request_validation(json!([
            {
                "type": "model_attributes_type",
                "loc": ["body"],
                "msg": "Input should be a valid dictionary or object to extract fields from",
                "input": body,
            }
        ])));
    };

    let key = |alias: &'static str, name: &'static str| {
        if object.contains_key(alias) || !object.contains_key(name) {
            alias
        } else {
            name
        }
    };
    let forked_at_sequence_key = key("forkedAtSequence", "forked_at_sequence");
    let parent_transcript_id_key = key("parentTranscriptId", "parent_transcript_id");
    let ttl_seconds_key = key("ttlSeconds", "ttl_seconds");
    let client_id_key = key("clientId", "client_id");
    let client_id = required_string(object, client_id_key, body, 1, MAX_CLIENT_ID_CHARS)?;
    // `ttl_seconds: int = Field(default=60, ...)` is not optional, so a present
    // `null` is a type error while an absent field takes the default.
    let ttl_seconds = match object.get(ttl_seconds_key) {
        None => DEFAULT_TTL_SECONDS,
        Some(value) => lease_int(ttl_seconds_key, value)?,
    };
    if ttl_seconds < MIN_TTL_SECONDS {
        return Err(field_error(
            "greater_than_equal",
            ttl_seconds_key,
            format!("Input should be greater than or equal to {MIN_TTL_SECONDS}"),
            object
                .get(ttl_seconds_key)
                .unwrap_or(&serde_json::Value::Null),
        ));
    }
    if ttl_seconds > MAX_TTL_SECONDS {
        return Err(field_error(
            "less_than_equal",
            ttl_seconds_key,
            format!("Input should be less than or equal to {MAX_TTL_SECONDS}"),
            object
                .get(ttl_seconds_key)
                .unwrap_or(&serde_json::Value::Null),
        ));
    }
    let title = optional_string(object, "title", 0, MAX_TITLE_CHARS)?;
    let parent_transcript_id =
        optional_string(object, parent_transcript_id_key, 1, MAX_PARENT_ID_CHARS)?;
    // `forked_at_sequence: int | None = Field(default=None, ge=0)` accepts an
    // explicit `null` as absent.
    let forked_at_sequence = match object.get(forked_at_sequence_key) {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => {
            let parsed = lease_int(forked_at_sequence_key, value)?;
            if parsed < 0 {
                return Err(field_error(
                    "greater_than_equal",
                    forked_at_sequence_key,
                    "Input should be greater than or equal to 0".to_string(),
                    value,
                ));
            }
            Some(parsed)
        }
    };

    Ok(LeaseRequest {
        client_id,
        ttl_seconds,
        title,
        parent_transcript_id,
        forked_at_sequence,
    })
}

/// A required camelCase string field with `min_length`/`max_length` bounds.
fn required_string(
    object: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    body: &serde_json::Value,
    min: usize,
    max: usize,
) -> Result<String, FastApiError> {
    let Some(value) = object.get(field) else {
        return Err(field_error(
            "missing",
            field,
            "Field required".to_string(),
            body,
        ));
    };
    let Some(text) = value.as_str() else {
        return Err(field_error(
            "string_type",
            field,
            "Input should be a valid string".to_string(),
            value,
        ));
    };
    string_bounds(field, text, min, max)
}

/// An optional camelCase string field that accepts an explicit `null`.
fn optional_string(
    object: &serde_json::Map<String, serde_json::Value>,
    field: &str,
    min: usize,
    max: usize,
) -> Result<Option<String>, FastApiError> {
    match object.get(field) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(value) => {
            let Some(text) = value.as_str() else {
                return Err(field_error(
                    "string_type",
                    field,
                    "Input should be a valid string".to_string(),
                    value,
                ));
            };
            string_bounds(field, text, min, max).map(Some)
        }
    }
}

fn string_bounds(field: &str, text: &str, min: usize, max: usize) -> Result<String, FastApiError> {
    let length = text.chars().count();
    if length < min {
        return Err(field_error(
            "string_too_short",
            field,
            format!("String should have at least {min} character{}", plural(min)),
            &json!(text),
        ));
    }
    if length > max {
        return Err(field_error(
            "string_too_long",
            field,
            format!("String should have at most {max} character{}", plural(max)),
            &json!(text),
        ));
    }
    Ok(text.to_string())
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

fn lease_int(field: &str, value: &serde_json::Value) -> Result<i64, FastApiError> {
    crate::wework_transcript_segment_manifest::parse_int(value)
        .map_err(|(kind, message)| field_error(kind, field, message.to_owned(), value))
}

/// One pydantic v2 validation entry inside the application's 422 body.
fn field_error(
    kind: &str,
    field: &str,
    message: String,
    input: &serde_json::Value,
) -> FastApiError {
    FastApiError::request_validation(json!([
        {"type": kind, "loc": ["body", field], "msg": message, "input": input}
    ]))
}

#[cfg(test)]
#[path = "wework_transcripts_lease_tests.rs"]
mod tests;
