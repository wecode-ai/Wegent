// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    ArchiveRow, TRANSCRIPT_BY_ID_QUERY, TranscriptListQuery, TranscriptRow, internal_error,
    transcript_not_found, transcript_response,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Mysql};
use serde_json::{Value, json};

const NATIVE_PAGE: &str = "SELECT id, transcript_id, current_sequence, archived_through_sequence
    FROM wework_transcripts
    WHERE user_id = ? AND state = 'active' AND id < ?
      AND NOT EXISTS (SELECT 1 FROM wework_transcript_archives AS a WHERE a.transcript_db_id = wework_transcripts.id AND a.from_sequence = 1 AND a.to_sequence = 1 AND a.format = 'history-turn.v1.json.aes256gcm')
    ORDER BY id DESC LIMIT ?";
const ARCHIVE_COLUMNS: &str = "id AS wework_transcript_archives_id,
    from_sequence AS wework_transcript_archives_from_sequence,
    to_sequence AS wework_transcript_archives_to_sequence,
    storage_key AS wework_transcript_archives_storage_key,
    sha256 AS wework_transcript_archives_sha256,
    size_bytes AS wework_transcript_archives_size_bytes,
    format AS wework_transcript_archives_format,
    created_at AS wework_transcript_archives_created_at";
const SNAPSHOT: &str = "codex-snapshot.v1.tgz.aes256gcm";
const DELTA: &str = "codex-delta.v1.tgz.aes256gcm";
// The writer takes a full snapshot on the first turn and every ten turns.
const MAX_DELTAS: i64 = 64;

#[derive(FromMysqlRow)]
struct Candidate {
    id: i64,
    transcript_id: String,
    current_sequence: i64,
    archived_through_sequence: i64,
}

type ApiError = crate::http_compat::FastApiError;

pub(super) async fn list(
    mysql: &impl Mysql,
    user_id: i32,
    query: &TranscriptListQuery,
) -> Result<Value, ApiError> {
    if let Some(id) = query.transcript_id.as_deref() {
        return descriptor(mysql, user_id, id).await;
    }
    let limit = query.limit.unwrap_or(25);
    let before = query.before.unwrap_or(i64::MAX);
    if before <= 0 || !(1..=50).contains(&limit) {
        return Err(ApiError::detail(
            StatusCode::BAD_REQUEST,
            "Native archive cursor must be positive and page size must be between 1 and 50",
        ));
    }
    let rows: Vec<Candidate> = mysql
        .fetch_all(NATIVE_PAGE, (user_id, before, limit + 1))
        .await
        .map_err(|_| internal_error())?;
    Ok(candidate_page(rows, limit as usize))
}

fn candidate_page(mut rows: Vec<Candidate>, limit: usize) -> Value {
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|row| row.id.to_string());
    let items: Vec<_> = rows
        .into_iter()
        .filter(|row| row.archived_through_sequence > 0)
        .map(|row| json!({"transcriptId": row.transcript_id, "currentSequence": row.current_sequence}))
        .collect();
    json!({"items": items, "nextCursor": next_cursor})
}

async fn descriptor(mysql: &impl Mysql, user_id: i32, id: &str) -> Result<Value, ApiError> {
    let row: TranscriptRow = mysql
        .fetch_optional(TRANSCRIPT_BY_ID_QUERY, (user_id, id))
        .await
        .map_err(|_| internal_error())?
        .ok_or_else(transcript_not_found)?;
    let start = row.archived_through_sequence;
    let end = row.current_sequence;
    if row.state != "active" || start < 1 || end < start || end - start > MAX_DELTAS {
        return Err(transcript_not_found());
    }

    let snapshot_sql = format!(
        "SELECT {ARCHIVE_COLUMNS} FROM wework_transcript_archives
         WHERE transcript_db_id = ? AND from_sequence = 0 AND to_sequence = ?"
    );
    let snapshot: ArchiveRow = mysql
        .fetch_optional(snapshot_sql, (row.id, start))
        .await
        .map_err(|_| internal_error())?
        .filter(|archive: &ArchiveRow| archive.format == SNAPSHOT)
        .ok_or_else(transcript_not_found)?;
    let mut archives = vec![snapshot];
    if start < end {
        let deltas_sql = format!(
            "SELECT {ARCHIVE_COLUMNS} FROM wework_transcript_archives
             WHERE transcript_db_id = ? AND from_sequence BETWEEN ? AND ?
             ORDER BY from_sequence LIMIT 65"
        );
        let deltas: Vec<ArchiveRow> = mysql
            .fetch_all(deltas_sql, (row.id, start + 1, end))
            .await
            .map_err(|_| internal_error())?;
        if !contiguous_deltas(&deltas, start, end) {
            return Err(transcript_not_found());
        }
        archives.extend(deltas);
    }
    Ok(json!({"items": [transcript_response(&row, &archives)]}))
}

fn contiguous_deltas(deltas: &[ArchiveRow], start: i64, end: i64) -> bool {
    deltas.len() as i64 == end - start
        && (start + 1..=end).zip(deltas).all(|(sequence, archive)| {
            archive.from_sequence == sequence
                && archive.to_sequence == sequence
                && archive.format == DELTA
        })
}

#[cfg(test)]
mod tests {
    use super::super::EPOCH_TIME;
    use super::*;

    #[test]
    fn page_advances_across_uncommitted_lease_rows() {
        let candidate = |id, seq| Candidate {
            id,
            transcript_id: format!("task-{id}"),
            current_sequence: seq,
            archived_through_sequence: seq,
        };
        assert_eq!(
            candidate_page(vec![candidate(7, 0), candidate(5, 1), candidate(4, 1)], 2),
            json!({"items":[{"transcriptId":"task-5","currentSequence":1}],"nextCursor":"5"})
        );
    }

    #[test]
    fn descriptor_rejects_incomplete_or_portable_chains() {
        let archive = |sequence, format: &str| ArchiveRow {
            id: sequence,
            from_sequence: sequence,
            to_sequence: sequence,
            sha256: "checksum".to_owned(),
            storage_key: "private".to_owned(),
            size_bytes: 32,
            format: format.to_owned(),
            created_at: EPOCH_TIME,
        };
        assert!(contiguous_deltas(
            &[archive(3, DELTA), archive(4, DELTA)],
            2,
            4
        ));
        assert!(!contiguous_deltas(&[archive(4, DELTA)], 2, 4));
        assert!(!contiguous_deltas(
            &[archive(3, "portable-history.v1"), archive(4, DELTA)],
            2,
            4
        ));
    }
}
