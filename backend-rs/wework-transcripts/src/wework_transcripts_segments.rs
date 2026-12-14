// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/wework-transcripts/{transcript_id}/segments` — commit one
//! encrypted transcript segment together with its finalized turn summary.
//!
//! Mirrors `app.api.endpoints.wework_transcripts.upload_segment_endpoint` and
//! `app.services.wework_transcript_service.upload_segment` (router prefix
//! `/wework-transcripts`, mounted under the app prefix `/api`): authenticate
//! the bearer token, bind the multipart `metadata` and `file` parts, validate
//! the manifest as `TranscriptSegmentCommitRequest`, load the owned transcript
//! under `SELECT ... FOR UPDATE`, enforce the write lease, detect an
//! idempotent re-upload, validate the sequence, verify the restorable
//! snapshot/delta chain in object storage, stage and store the segment object,
//! flush the transcript update plus the archive and turn inserts, commit,
//! refresh the row, and prune obsolete segments.
//!
//! SQLAlchemy commits the request-scoped transaction only on success and rolls
//! it back when the endpoint raises; the Target uses the shared MySQL transaction
//! adapter to keep the reads and writes on one connection. Dirty-column updates mirror the mapper (declaration) order.

use brz_http_server::Multipart;
use brz_mysql::{FromMysqlRow, Mysql, MysqlTransaction, RequestMysql};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::StatementArg;

use crate::http_compat::FastApiError;
use crate::json_compat::python_json_value;
use crate::text_protocol::transcript_refresh_text_statement;
use crate::wework_transcript_archive_storage::{self, ArchiveReadError};
use crate::wework_transcript_lease_transaction::{self as transaction, Completion};
use crate::wework_transcript_segment_manifest::{
    PORTABLE_FORMAT, SegmentRequest, parse_segment_request, pydantic_error,
};
use crate::wework_transcripts::{
    ARCHIVES_FLOOR_QUERY, ARCHIVES_QUERY, ArchiveRow, EPOCH_TIME, TRANSCRIPT_BY_ID_QUERY,
    TranscriptRow, internal_error, storage_unavailable, transcript_error, transcript_not_found,
};

/// `MAX_SEGMENTS_PRUNED_PER_COMMIT`
/// (`app.services.wework_transcript_service`).
const MAX_SEGMENTS_PRUNED_PER_COMMIT: i64 = 20;

/// `upload_segment`'s `existing_archive` lookup: the archive row already
/// committed at this transcript and `to_sequence`, with `query.first()`'s
/// `LIMIT 1`.
macro_rules! archive_select {
    ($predicate:literal) => {
        concat!("SELECT wework_transcript_archives.id AS wework_transcript_archives_id, \
     wework_transcript_archives.transcript_db_id AS wework_transcript_archives_transcript_db_id, \
     wework_transcript_archives.from_sequence AS wework_transcript_archives_from_sequence, \
     wework_transcript_archives.to_sequence AS wework_transcript_archives_to_sequence, \
     wework_transcript_archives.storage_key AS wework_transcript_archives_storage_key, \
     wework_transcript_archives.sha256 AS wework_transcript_archives_sha256, \
     wework_transcript_archives.size_bytes AS wework_transcript_archives_size_bytes, \
     wework_transcript_archives.format AS wework_transcript_archives_format, \
     wework_transcript_archives.created_at AS wework_transcript_archives_created_at \
     FROM wework_transcript_archives \
     WHERE wework_transcript_archives.transcript_db_id = ? AND wework_transcript_archives.to_sequence = ? \
     ", $predicate)
    };
}
const EXISTING_ARCHIVE_QUERY: &str = archive_select!("LIMIT 1");

/// `upload_segment`'s `existing_turn` lookup: the turn matched by sequence or
/// by turn identity, with `query.first()`'s `LIMIT 1`.
macro_rules! turn_select {
    ($predicate:literal) => {
        concat!(
            "SELECT wework_transcript_turns.id AS wework_transcript_turns_id, \
     wework_transcript_turns.transcript_db_id AS wework_transcript_turns_transcript_db_id, \
     wework_transcript_turns.sequence AS wework_transcript_turns_sequence, \
     wework_transcript_turns.turn_id AS wework_transcript_turns_turn_id, \
     wework_transcript_turns.payload AS wework_transcript_turns_payload, \
     wework_transcript_turns.created_at AS wework_transcript_turns_created_at \
     FROM wework_transcript_turns \
     WHERE wework_transcript_turns.transcript_db_id = ? \
     ",
            $predicate
        )
    };
}
const EXISTING_TURN_QUERY: &str = turn_select!(
    "AND (wework_transcript_turns.sequence = ? OR wework_transcript_turns.turn_id = ?) \
     LIMIT 1"
);

/// `_prune_obsolete_segments`' snapshot list: every snapshot archive ordered
/// newest first. Unlike the retained-floor query this one has no `LIMIT`.
const PRUNE_SNAPSHOTS_QUERY: &str = "SELECT wework_transcript_archives.id AS wework_transcript_archives_id, \
     wework_transcript_archives.transcript_db_id AS wework_transcript_archives_transcript_db_id, \
     wework_transcript_archives.from_sequence AS wework_transcript_archives_from_sequence, \
     wework_transcript_archives.to_sequence AS wework_transcript_archives_to_sequence, \
     wework_transcript_archives.storage_key AS wework_transcript_archives_storage_key, \
     wework_transcript_archives.sha256 AS wework_transcript_archives_sha256, \
     wework_transcript_archives.size_bytes AS wework_transcript_archives_size_bytes, \
     wework_transcript_archives.format AS wework_transcript_archives_format, \
     wework_transcript_archives.created_at AS wework_transcript_archives_created_at \
     FROM wework_transcript_archives \
     WHERE wework_transcript_archives.transcript_db_id = ? AND wework_transcript_archives.from_sequence = 0 \
     ORDER BY wework_transcript_archives.to_sequence DESC";

/// `_prune_obsolete_segments`' bounded obsolete list: segments below the
/// retained snapshot floor, oldest first.
const PRUNE_OBSOLETE_QUERY: &str = "SELECT wework_transcript_archives.id AS wework_transcript_archives_id, \
     wework_transcript_archives.transcript_db_id AS wework_transcript_archives_transcript_db_id, \
     wework_transcript_archives.from_sequence AS wework_transcript_archives_from_sequence, \
     wework_transcript_archives.to_sequence AS wework_transcript_archives_to_sequence, \
     wework_transcript_archives.storage_key AS wework_transcript_archives_storage_key, \
     wework_transcript_archives.sha256 AS wework_transcript_archives_sha256, \
     wework_transcript_archives.size_bytes AS wework_transcript_archives_size_bytes, \
     wework_transcript_archives.format AS wework_transcript_archives_format, \
     wework_transcript_archives.created_at AS wework_transcript_archives_created_at \
     FROM wework_transcript_archives \
     WHERE wework_transcript_archives.transcript_db_id = ? AND wework_transcript_archives.to_sequence < ? \
     ORDER BY wework_transcript_archives.to_sequence \
     LIMIT 20";

/// `db.delete(segment)` for one pruned archive row.
const DELETE_ARCHIVE_QUERY: &str =
    "DELETE FROM wework_transcript_archives WHERE wework_transcript_archives.id = ?";

const INSERT_ARCHIVE_QUERY: &str = "INSERT INTO wework_transcript_archives \
     (transcript_db_id, from_sequence, to_sequence, storage_key, sha256, size_bytes, format, created_at) \
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

const INSERT_TURN_QUERY: &str = "INSERT INTO wework_transcript_turns \
     (transcript_db_id, sequence, turn_id, payload, created_at) VALUES (?, ?, ?, ?, ?)";

/// `TranscriptAppendResponse` (`app.schemas.wework_transcript`) rendered with
/// `by_alias=True`: `currentSequence` and the int-cast `appended` flag.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptAppendResponse {
    current_sequence: i64,
    appended: i64,
}

/// One `wework_transcript_turns` row matched by sequence or turn identity.
#[derive(Debug, FromMysqlRow)]
struct TurnRow {
    #[mysql(rename = "wework_transcript_turns_sequence")]
    sequence: i64,
    #[mysql(rename = "wework_transcript_turns_turn_id")]
    turn_id: String,
    #[mysql(rename = "wework_transcript_turns_payload")]
    payload: Value,
}

/// The refreshed `wework_transcripts` row (unlabeled projection by primary
/// key); only `current_sequence` feeds the response.
#[derive(Debug, FromMysqlRow)]
struct RefreshedRow {
    #[mysql(rename = "current_sequence")]
    current_sequence: i64,
}

/// POST /api/wework-transcripts/{transcript_id}/segments: bind the multipart
/// manifest and file, then commit the segment for the authenticated user.
#[brz_http_server::post("/api/wework-transcripts/:transcript_id/segments")]
async fn upload_segment(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[inject(archive_http)] http: brz_http::RequestHttp<'_>,
    transcript_id: &str,
    #[auth] user: crate::auth::TransactionSessionUser,
    multipart: Multipart,
) -> Result<TranscriptAppendResponse, FastApiError> {
    let (metadata, file_bytes) = bind_multipart(&multipart)?;
    let request = parse_segment_request(metadata)?;
    upload_segment_impl(
        &mysql,
        &http,
        &user.user_name,
        transcript_id,
        &request,
        file_bytes,
    )
    .await
}

/// FastAPI's `Form(...)`/`File(...)` binding: both parts are required and a
/// missing part renders the 422 `{"type": "missing"}` entry before the handler
/// body runs.
fn bind_multipart(multipart: &Multipart) -> Result<(&str, &[u8]), FastApiError> {
    let mut errors: Vec<Value> = Vec::with_capacity(2);
    let metadata = multipart.get("metadata");
    let file = multipart.get("file");
    if metadata.is_none() {
        errors.push(json!({
            "type": "missing",
            "loc": ["body", "metadata"],
            "msg": "Field required",
            "input": Value::Null,
        }));
    }
    if file.is_none() {
        errors.push(json!({
            "type": "missing",
            "loc": ["body", "file"],
            "msg": "Field required",
            "input": Value::Null,
        }));
    }
    if !errors.is_empty() {
        return Err(FastApiError::validation(errors));
    }
    let metadata = metadata.expect("checked above");
    let file = file.expect("checked above");
    let Ok(metadata) = metadata.text() else {
        return Err(FastApiError::validation(vec![pydantic_error(
            "string_type",
            &["metadata"],
            "Input should be a valid string",
            None,
        )]));
    };
    Ok((metadata, &file.bytes))
}

enum SegmentWrite {
    Committed(i64),
    AlreadyCommitted(TranscriptAppendResponse),
}

/// Keep authentication, the row lock, and all writes on the request transaction.
async fn upload_segment_impl(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    user_name: &str,
    transcript_id: &str,
    request: &SegmentRequest,
    file_bytes: &[u8],
) -> Result<TranscriptAppendResponse, FastApiError> {
    let mut staged = None;
    let write = transaction::run(
        mysql,
        async |tx| {
            let user = crate::auth::session_user_in_transaction(tx, user_name)
                .await
                .map_err(crate::auth::session_auth_error)?;
            write_segment_on(
                tx,
                http,
                user.id,
                transcript_id,
                request,
                file_bytes,
                &mut staged,
            )
            .await
        },
        internal_error,
    )
    .await;
    let row_id = match write {
        Ok(SegmentWrite::Committed(row_id)) => row_id,
        Ok(SegmentWrite::AlreadyCommitted(reply)) => return Ok(reply),
        Err(error) => {
            if let Some((user_id, key)) = staged
                && cleanup_uncommitted(mysql, http, user_id, transcript_id, &key)
                    .await
                    .is_err()
            {
                tracing::warn!(
                    sequence = request.sequence,
                    "Failed to clean up uncommitted transcript segment"
                );
            }
            return Err(error);
        }
    };
    // `db.refresh(transcript)` reads the committed row before the response and
    // the prune pass re-read the archive table.
    let refreshed: Option<RefreshedRow> = match mysql
        .fetch_optional(transcript_refresh_text_statement(row_id), ())
        .await
    {
        Ok(row) => row,
        Err(error) => {
            tracing::error!(%error, "wework_transcripts database dependency failure");
            return Err(internal_error());
        }
    };
    let Some(refreshed) = refreshed else {
        return Err(internal_error());
    };

    if request.format != PORTABLE_FORMAT
        && let Err(error) = prune_obsolete_segments(mysql, http, row_id).await
    {
        tracing::error!(
            ?error,
            "wework_transcript_archives database dependency failure"
        );
        return Err(internal_error());
    }

    Ok(TranscriptAppendResponse {
        current_sequence: refreshed.current_sequence,
        appended: 1,
    })
}

/// A retry may already have committed the same content-addressed object.
/// Reacquire the writer lock and confirm it has no archive reference before deletion.
async fn cleanup_uncommitted(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    user_id: i32,
    transcript_id: &str,
    key: &str,
) -> Result<(), FastApiError> {
    transaction::run(
        mysql,
        async |tx| {
            let row: Option<TranscriptRow> = tx
                .fetch_optional(
                    format!("{TRANSCRIPT_BY_ID_QUERY} FOR UPDATE"),
                    (user_id, transcript_id),
                )
                .await
                .map_err(internal_error_for)?;
            let Some(row) = row else {
                return Err(internal_error());
            };
            let referenced: Option<brz_mysql::MysqlRow> = tx
                .fetch_optional(
                    "SELECT id FROM wework_transcript_archives \
                     WHERE transcript_db_id = ? AND storage_key = ? LIMIT 1",
                    (row.id, key),
                )
                .await
                .map_err(internal_error_for)?;
            if referenced.is_none() {
                let config = wework_transcript_archive_storage::config_from_env()
                    .ok_or_else(storage_unavailable)?;
                wework_transcript_archive_storage::delete_object(http, &config, key)
                    .await
                    .map_err(|_| storage_unavailable())?;
            }
            Ok(Completion::Rollback(()))
        },
        internal_error,
    )
    .await
}

async fn write_segment_on(
    tx: &mut impl MysqlTransaction,
    http: &brz_http::RequestHttp<'_>,
    user_id: i32,
    transcript_id: &str,
    request: &SegmentRequest,
    file_bytes: &[u8],
    staged: &mut Option<(i32, String)>,
) -> Result<Completion<SegmentWrite>, FastApiError> {
    let lock_query = format!("{TRANSCRIPT_BY_ID_QUERY} FOR UPDATE");
    let transcript: Option<TranscriptRow> = match tx
        .fetch_optional(lock_query.as_str(), (user_id, transcript_id))
        .await
    {
        Ok(row) => row,
        Err(error) => {
            tracing::error!(%error, "wework_transcripts database dependency failure");
            return Err(internal_error());
        }
    };
    let Some(transcript) = transcript else {
        return Err(transcript_not_found());
    };

    // `_require_lease`: the caller must hold the active write lease.
    if !lease_valid(&transcript, request, utcnow()) {
        return Err(lease_invalid());
    }

    validate_metadata(request)?;
    let portable = request.format == PORTABLE_FORMAT;
    let existing_archive = find_archive(tx, transcript.id, request.sequence, portable).await?;
    let existing_turn = if portable {
        let by_sequence = turn_select!("AND wework_transcript_turns.sequence = ? LIMIT 1");
        match tx
            .fetch_optional(by_sequence, (transcript.id, request.sequence))
            .await
            .map_err(internal_error_for)?
        {
            Some(turn) => Some(turn),
            None => tx
                .fetch_optional(
                    turn_select!("AND wework_transcript_turns.turn_id = ? LIMIT 1"),
                    (transcript.id, request.turn_id.as_str()),
                )
                .await
                .map_err(internal_error_for)?,
        }
    } else {
        tx.fetch_optional(
            EXISTING_TURN_QUERY,
            (transcript.id, request.sequence, request.turn_id.as_str()),
        )
        .await
        .map_err(internal_error_for)?
    };

    let from_sequence = if is_snapshot(request) {
        0
    } else {
        request.sequence
    };
    let object_key = segment_object_key(user_id, transcript_id, request);

    if existing_archive.is_some() || existing_turn.is_some() {
        return finish_idempotent(
            http,
            &transcript,
            request,
            existing_archive.as_ref(),
            existing_turn.as_ref(),
            from_sequence,
            &object_key,
            file_bytes,
        )
        .await
        .map(|reply| Completion::Rollback(SegmentWrite::AlreadyCommitted(reply)));
    }

    // `_validate_segment_write`: the segment advances exactly one sequence.
    if request.base_sequence.checked_add(1) != Some(request.sequence) {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_sequence",
            "A transcript segment must advance exactly one sequence",
        ));
    }
    if transcript.current_sequence != request.base_sequence {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "sequence_conflict",
            "Transcript sequence has changed; create a full snapshot branch",
        ));
    }

    // `_require_restorable_base`: a delta needs a complete snapshot chain.
    if portable && !transcript.parent_transcript_id.is_empty() {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "portable_fork_unsupported",
            "Portable transcript turns require a standalone transcript",
        ));
    }
    if transcript.current_sequence != 0 {
        let head = find_archive(tx, transcript.id, transcript.current_sequence, portable).await?;
        validate_family(portable, head.as_ref().map(|row| row.format.as_str()))?;
    }
    if !portable {
        require_restorable_base(tx, http, &transcript, request).await?;
    }

    // `_store_segment`: stage, verify the manifest, then store the object.
    store_segment(http, &object_key, request, file_bytes).await?;
    *staged = Some((user_id, object_key.clone()));

    // `transcript.current_sequence = ...` and the audit columns, then the
    // archive and turn inserts; SQLAlchemy flushes updates before inserts.
    let (update, args) = transcript_update_statement(&transcript, request, from_sequence, utcnow());
    if let Err(error) = tx.execute(update, args).await {
        tracing::error!(%error, "wework_transcripts database dependency failure");
        return Err(internal_error());
    }

    let archive = archive_insert_args(transcript.id, from_sequence, object_key, request, utcnow());
    if let Err(error) = tx.execute(INSERT_ARCHIVE_QUERY, archive).await {
        tracing::error!(%error, "wework_transcript_archives database dependency failure");
        return Err(internal_error());
    }

    let turn = turn_insert_args(transcript.id, request, utcnow());
    if let Err(error) = tx.execute(INSERT_TURN_QUERY, turn).await {
        tracing::error!(%error, "wework_transcript_turns database dependency failure");
        return Err(internal_error());
    }

    Ok(Completion::Commit(SegmentWrite::Committed(transcript.id)))
}

fn validate_metadata(request: &SegmentRequest) -> Result<(), FastApiError> {
    if request.format == PORTABLE_FORMAT
        && (request.title.is_some()
            || request
                .summary
                .as_object()
                .is_some_and(|summary| !summary.is_empty()))
    {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "portable_plaintext_metadata",
            "Portable transcript content must stay inside the encrypted segment",
        ));
    }
    if request.has_preview {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "portable_preview_unavailable",
            "Encrypted transcript previews are unavailable",
        ));
    }
    Ok(())
}

fn validate_family(portable: bool, head: Option<&str>) -> Result<(), FastApiError> {
    // A native snapshot may repair a chain with a missing head.
    if portable != (head == Some(PORTABLE_FORMAT)) {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "segment_format_conflict",
            "Native and portable transcript segments cannot share a transcript",
        ));
    }
    Ok(())
}

async fn find_archive(
    tx: &mut impl MysqlTransaction,
    id: i64,
    sequence: i64,
    portable: bool,
) -> Result<Option<ArchiveRow>, FastApiError> {
    if portable {
        let query = archive_select!("AND wework_transcript_archives.from_sequence = ? LIMIT 1");
        tx.fetch_optional(query, (id, sequence, sequence)).await
    } else {
        tx.fetch_optional(EXISTING_ARCHIVE_QUERY, (id, sequence))
            .await
    }
    .map_err(internal_error_for)
}

/// The `existing_archive`/`existing_turn` branch: a re-upload is accepted only
/// when the segment and turn metadata both match the committed rows; it stores
/// the object again and reports `appended: 0` without touching the database.
#[allow(clippy::too_many_arguments)]
async fn finish_idempotent(
    http: &brz_http::RequestHttp<'_>,
    transcript: &TranscriptRow,
    request: &SegmentRequest,
    existing_archive: Option<&ArchiveRow>,
    existing_turn: Option<&TurnRow>,
    from_sequence: i64,
    object_key: &str,
    file_bytes: &[u8],
) -> Result<TranscriptAppendResponse, FastApiError> {
    let archive_matches = existing_archive
        .is_some_and(|archive| segment_matches(archive, from_sequence, object_key, request));
    if existing_archive.is_some() && !archive_matches {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "segment_conflict",
            "A different native segment already exists at this sequence",
        ));
    }
    let turn_matches = existing_turn.is_some_and(|turn| {
        turn.sequence == request.sequence
            && turn.turn_id == request.turn_id
            && turn.payload == request.summary
    });
    if existing_archive.is_none() || !turn_matches {
        return Err(transcript_error(
            brz_http_server::StatusCode::CONFLICT,
            "turn_conflict",
            "A different transcript summary already exists for this turn or sequence",
        ));
    }
    store_segment(http, object_key, request, file_bytes).await?;
    // The source returns without committing; the request-scoped session rolls
    // the lock transaction back at teardown.
    Ok(TranscriptAppendResponse {
        current_sequence: transcript.current_sequence,
        appended: 0,
    })
}

/// `_require_restorable_base`: a delta segment is accepted only when the
/// stored snapshot plus every following archive up to the current sequence is
/// present in object storage. A snapshot upload always restarts the chain.
async fn require_restorable_base(
    tx: &mut impl MysqlTransaction,
    http: &brz_http::RequestHttp<'_>,
    transcript: &TranscriptRow,
    request: &SegmentRequest,
) -> Result<(), FastApiError> {
    if is_snapshot(request) || transcript.current_sequence == 0 {
        return Ok(());
    }
    let snapshots: Vec<(i64,)> = tx
        .fetch_all(ARCHIVES_FLOOR_QUERY, (transcript.id,))
        .await
        .map_err(internal_error_for)?;
    let floor = snapshots.get(1).map_or(0, |(sequence,)| *sequence);
    let archives: Vec<ArchiveRow> = tx
        .fetch_all(ARCHIVES_QUERY, (transcript.id, floor))
        .await
        .map_err(internal_error_for)?;
    let snapshot = archives
        .iter()
        .filter(|archive| {
            archive.from_sequence == 0 && archive.to_sequence <= transcript.current_sequence
        })
        .max_by_key(|archive| archive.to_sequence);
    let Some(snapshot) = snapshot else {
        return Err(snapshot_required());
    };
    let chain: Vec<&ArchiveRow> = archives
        .iter()
        .filter(|archive| {
            snapshot.to_sequence <= archive.to_sequence
                && archive.to_sequence <= transcript.current_sequence
        })
        .collect();
    let mut expected_sequence = snapshot.to_sequence;
    for archive in chain {
        if archive.to_sequence != expected_sequence {
            break;
        }
        match object_exists(http, &archive.storage_key).await {
            Ok(true) => expected_sequence += 1,
            Ok(false) => break,
            Err(error) => return Err(error),
        }
    }
    if expected_sequence <= transcript.current_sequence {
        return Err(snapshot_required());
    }
    Ok(())
}

/// `wework_transcript_storage.exists(archive.storage_key)` with the storage
/// error mapping `_translate` applies.
async fn object_exists(
    http: &brz_http::RequestHttp<'_>,
    object_key: &str,
) -> Result<bool, FastApiError> {
    let Some(config) = wework_transcript_archive_storage::config_from_env() else {
        return Err(storage_unavailable());
    };
    match wework_transcript_archive_storage::object_exists(http, &config, object_key).await {
        Ok(exists) => Ok(exists),
        Err(ArchiveReadError::NotFound | ArchiveReadError::Unavailable) => {
            Err(storage_unavailable())
        }
    }
}

/// `_store_segment`: verify the uploaded bytes against the manifest and store
/// the object. A size or digest mismatch is the source's 422; a storage
/// failure is its 503.
async fn store_segment(
    http: &brz_http::RequestHttp<'_>,
    object_key: &str,
    request: &SegmentRequest,
    file_bytes: &[u8],
) -> Result<(), FastApiError> {
    verify_segment(request, file_bytes)?;
    let Some(config) = wework_transcript_archive_storage::config_from_env() else {
        return Err(storage_unavailable());
    };
    wework_transcript_archive_storage::put_object(http, &config, object_key, file_bytes)
        .await
        .map_err(|_| storage_unavailable())
}

fn verify_segment(request: &SegmentRequest, file_bytes: &[u8]) -> Result<(), FastApiError> {
    if file_bytes.len() as i64 != request.size_bytes {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "segment_size_mismatch",
            "Uploaded transcript segment size does not match its manifest",
        ));
    }
    let digest = wegent_storage::s3_signing::hex_sha256(file_bytes);
    if digest != request.sha256 {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "segment_digest_mismatch",
            "Uploaded transcript segment digest does not match its manifest",
        ));
    }
    if request.format == PORTABLE_FORMAT
        && (file_bytes.len() <= 33 || !file_bytes.starts_with(b"WTRN\x01"))
    {
        return Err(transcript_error(
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_portable_envelope",
            "Portable transcript segments must use the version 1 encrypted envelope",
        ));
    }
    Ok(())
}

/// `_prune_obsolete_segments`: once a second snapshot exists, remove the
/// segments below the retainable snapshot floor (bounded per commit), deleting
/// the stored object before its metadata row.
async fn prune_obsolete_segments(
    mysql: &RequestMysql<'_>,
    http: &brz_http::RequestHttp<'_>,
    transcript_db_id: i64,
) -> Result<(), FastApiError> {
    let snapshots_query = PRUNE_SNAPSHOTS_QUERY.replacen('?', &transcript_db_id.to_string(), 1);
    let snapshots: Vec<ArchiveRow> = match mysql.fetch_all(snapshots_query, ()).await {
        Ok(rows) => rows,
        Err(error) => return Err(internal_error_for(error)),
    };
    if snapshots.len() < 2 {
        return Ok(());
    }
    let retained_snapshot_sequence = snapshots[1].to_sequence;
    let obsolete: Vec<ArchiveRow> = match mysql
        .fetch_all(
            PRUNE_OBSOLETE_QUERY,
            (transcript_db_id, retained_snapshot_sequence),
        )
        .await
    {
        Ok(rows) => rows,
        Err(error) => return Err(internal_error_for(error)),
    };
    debug_assert!(obsolete.len() as i64 <= MAX_SEGMENTS_PRUNED_PER_COMMIT);
    for segment in obsolete {
        let Some(config) = wework_transcript_archive_storage::config_from_env() else {
            tracing::warn!(
                transcript_db_id,
                sequence = segment.to_sequence,
                "Failed to prune obsolete Wework transcript segment"
            );
            continue;
        };
        if wework_transcript_archive_storage::delete_object(http, &config, &segment.storage_key)
            .await
            .is_err()
        {
            tracing::warn!(
                transcript_db_id,
                sequence = segment.to_sequence,
                "Failed to prune obsolete Wework transcript segment"
            );
            continue;
        }
        let deletion = transaction::run(
            mysql,
            async |tx| {
                tx.execute(DELETE_ARCHIVE_QUERY, (segment.id,))
                    .await
                    .map_err(internal_error_for)?;
                Ok(Completion::Commit(()))
            },
            internal_error,
        )
        .await;
        if let Err(error) = deletion {
            tracing::warn!(
                ?error,
                transcript_db_id,
                sequence = segment.to_sequence,
                "Failed to remove pruned Wework transcript metadata"
            );
        }
    }
    Ok(())
}

fn internal_error_for(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "wework_transcript_archives database dependency failure");
    internal_error()
}

/// `_segment_matches`: the committed archive row carries exactly this
/// segment's range, object key, digest, size, and format.
fn segment_matches(
    archive: &ArchiveRow,
    from_sequence: i64,
    object_key: &str,
    request: &SegmentRequest,
) -> bool {
    archive.from_sequence == from_sequence
        && archive.storage_key == object_key
        && archive.sha256 == request.sha256
        && archive.size_bytes == request.size_bytes
        && archive.format == request.format
}

/// `_validate_segment_write`'s in-memory lease predicate (also
/// `_require_lease`).
fn lease_valid(transcript: &TranscriptRow, request: &SegmentRequest, now: NaiveDateTime) -> bool {
    transcript.writer_client_id == request.client_id
        && transcript.writer_fencing_token == request.fencing_token
        && transcript.writer_lease_expires_at > now
}

/// `"snapshot" in request.format`.
fn is_snapshot(request: &SegmentRequest) -> bool {
    request.format.contains("snapshot")
}

/// `_segment_object_key`: the per-user, per-transcript content-addressed key.
fn segment_object_key(user_id: i32, transcript_id: &str, request: &SegmentRequest) -> String {
    let transcript_key = wegent_storage::s3_signing::hex_sha256(transcript_id.as_bytes());
    if request.format == PORTABLE_FORMAT {
        return format!(
            "users/{user_id}/transcripts/{transcript_key}/{}-history-turn-{}.json.aes256gcm",
            request.sequence, request.sha256
        );
    }
    let kind = if is_snapshot(request) {
        "snapshot"
    } else {
        "delta"
    };
    format!(
        "users/{user_id}/transcripts/{transcript_key}/\
         {sequence}-{kind}-{sha256}.tgz.aes256gcm",
        sequence = request.sequence,
        sha256 = request.sha256,
    )
}

/// The dirty-column UPDATE for `upload_segment`'s transcript mutations,
/// in mapper (declaration) order. SQLAlchemy omits columns whose assigned
/// value equals the stored one.
fn transcript_update_statement(
    transcript: &TranscriptRow,
    request: &SegmentRequest,
    from_sequence: i64,
    now: NaiveDateTime,
) -> (String, Vec<StatementArg>) {
    let mut columns = Vec::with_capacity(6);
    let mut args = Vec::with_capacity(7);
    if let Some(title) = request.title.as_ref()
        && title != &transcript.title
    {
        columns.push("title=?");
        args.push(StatementArg::Str(title.clone()));
    }
    if transcript.state != "active" {
        columns.push("state=?");
        args.push(StatementArg::Str("active".into()));
    }
    if transcript.current_sequence != request.sequence {
        columns.push("current_sequence=?");
        args.push(StatementArg::Int(request.sequence));
    }
    if from_sequence == 0 && transcript.archived_through_sequence != request.sequence {
        columns.push("archived_through_sequence=?");
        args.push(StatementArg::Int(request.sequence));
    }
    if transcript.archived_at != EPOCH_TIME {
        columns.push("archived_at=?");
        args.push(StatementArg::Str(sql_datetime(EPOCH_TIME)));
    }
    // `updated_at = utcnow()` marks the column dirty whenever any other
    // column is dirty, so the `onupdate=utcnow` value appears once in mapper
    // order even when it equals the stored timestamp.
    if !columns.is_empty() {
        columns.push("updated_at=?");
        args.push(StatementArg::Str(sql_datetime(now)));
    }
    debug_assert!(!columns.is_empty());
    args.push(StatementArg::Int(transcript.id));
    let sql = format!(
        "UPDATE wework_transcripts SET {} WHERE wework_transcripts.id = ?",
        columns.join(", "),
    );
    (sql, args)
}

fn archive_insert_args(
    transcript_db_id: i64,
    from_sequence: i64,
    object_key: String,
    request: &SegmentRequest,
    created_at: NaiveDateTime,
) -> Vec<StatementArg> {
    vec![
        StatementArg::Int(transcript_db_id),
        StatementArg::Int(from_sequence),
        StatementArg::Int(request.sequence),
        StatementArg::Str(object_key),
        StatementArg::Str(request.sha256.clone()),
        StatementArg::Int(request.size_bytes),
        StatementArg::Str(request.format.clone()),
        StatementArg::Str(sql_datetime(created_at)),
    ]
}

fn turn_insert_args(
    transcript_db_id: i64,
    request: &SegmentRequest,
    created_at: NaiveDateTime,
) -> Vec<StatementArg> {
    vec![
        StatementArg::Int(transcript_db_id),
        StatementArg::Int(request.sequence),
        StatementArg::Str(request.turn_id.clone()),
        StatementArg::Str(python_json_value(&request.summary)),
        StatementArg::Str(sql_datetime(created_at)),
    ]
}

/// `_require_lease`'s error body: 409 `lease_invalid`.
fn lease_invalid() -> FastApiError {
    transcript_error(
        brz_http_server::StatusCode::CONFLICT,
        "lease_invalid",
        "Wework transcript write lease is missing, expired, or stale",
    )
}

/// `_require_restorable_base`'s error body: 409 `snapshot_required`.
fn snapshot_required() -> FastApiError {
    transcript_error(
        brz_http_server::StatusCode::CONFLICT,
        "snapshot_required",
        "The cloud transcript recovery chain is incomplete; upload a full snapshot",
    )
}

/// The request-scoped session rolls back when the endpoint raises.
/// `wework_transcript_service.utcnow`: the current naive UTC timestamp every
/// write and lease comparison derives from.
fn utcnow() -> NaiveDateTime {
    chrono::Utc::now().naive_utc()
}

/// SQLAlchemy's `DATETIME(6)` literal rendering.
fn sql_datetime(value: NaiveDateTime) -> String {
    value.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
}

#[cfg(test)]
#[path = "wework_transcripts_segments_tests.rs"]
mod tests;
