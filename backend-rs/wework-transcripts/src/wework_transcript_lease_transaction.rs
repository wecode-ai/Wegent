// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Writer transactions for the Wework transcript lease APIs.
//!
//! `app.services.wework_transcript_service` runs every lease mutation in the
//! request-scoped SQLAlchemy session: `get_transcript(..., for_update=True)`
//! takes the row lock, the dirty flush updates the row, and `db.commit()` ends
//! the transaction, while a `WeworkTranscriptError` leaves the session to
//! `db.rollback()`. The locking read and its write stay on one transaction
//! connection. In a Replay build, `brz-mysql` rejects a pool-level locking read.
//!
//! `Mysql::with_transaction` commits on `Ok` and rolls back on `Err`, so a lease
//! rejection is carried out of the closure through
//! [`wegent_backend_persistence::transaction_outcome::Completion`], the same helper the other
//! source sessions with a non-database outcome use.

pub(crate) use wegent_backend_persistence::transaction_outcome::{Completion, run};

use crate::{http_compat::FastApiError, text_protocol, wework_transcripts::transcript_error};
use brz_mysql::FromMysqlRow;

/// The locked lookup result: only the fields `_require_lease` needs. The
/// decoder ignores the remaining labeled columns the statement selects.
#[derive(Debug, FromMysqlRow)]
struct LeaseRow {
    #[mysql(rename = "wework_transcripts_id")]
    id: i64,
    #[mysql(rename = "wework_transcripts_writer_client_id")]
    writer_client_id: String,
    #[mysql(rename = "wework_transcripts_writer_fencing_token")]
    writer_fencing_token: i64,
    #[mysql(rename = "wework_transcripts_writer_lease_expires_at")]
    writer_lease_expires_at: chrono::NaiveDateTime,
}

/// Both renewal and release require the current writer and fencing token.
/// Keep the lock on the authenticated user's row through the caller's update.
pub(super) async fn lock_current_lease(
    transaction: &mut impl brz_mysql::MysqlTransaction,
    user_id: i32,
    transcript_id: &str,
    client_id: &str,
    fencing_token: i64,
) -> Result<i64, FastApiError> {
    let lock_query =
        text_protocol::transcript_by_id_for_update_text_statement(user_id, transcript_id);
    let transcript: Option<LeaseRow> = transaction
        .fetch_optional(lock_query.as_str(), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, "wework_transcripts database dependency failure");
            FastApiError::unhandled()
        })?;
    let Some(transcript) = transcript else {
        return Err(transcript_error(
            brz_http_server::StatusCode::NOT_FOUND,
            "transcript_not_found",
            "Wework transcript not found",
        ));
    };

    // `_require_lease`: the caller's client id and fencing token must match the
    // stored writer and the lease must still be active.
    if transcript.writer_client_id != client_id
        || transcript.writer_fencing_token != fencing_token
        || transcript.writer_lease_expires_at <= chrono::Utc::now().naive_utc()
    {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "lease_invalid",
            "Wework transcript write lease is missing, expired, or stale",
        ));
    }

    Ok(transcript.id)
}
