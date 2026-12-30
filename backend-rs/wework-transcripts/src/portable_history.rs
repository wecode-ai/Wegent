// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::{Query, StatusCode};
use brz_mysql::FromMysqlRow;
use serde::{Deserialize, Serialize};

use crate::TranscriptState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::wework_transcripts::internal_error;

const PAGE_QUERY: &str = "SELECT id, transcript_id, current_sequence, updated_at, NULL AS encrypted_preview \
    FROM wework_transcripts \
    WHERE user_id = ? AND state = 'active' AND id <= ? AND EXISTS (SELECT 1 FROM wework_transcript_archives AS a WHERE a.transcript_db_id = wework_transcripts.id AND a.from_sequence = 1 AND a.to_sequence = 1 AND a.format = 'history-turn.v1.json.aes256gcm') \
    ORDER BY id DESC LIMIT ?";

#[derive(Debug, Deserialize)]
struct HistoryQuery {
    before: Option<i64>,
    limit: Option<u32>,
}

impl HistoryQuery {
    fn bounds(&self) -> Result<(i64, u32), FastApiError> {
        let limit = self.limit.unwrap_or(25);
        if !(1..=50).contains(&limit) {
            return Err(FastApiError::detail(
                StatusCode::BAD_REQUEST,
                "History page size must be between 1 and 50",
            ));
        }
        let upper_bound = match self.before {
            None => i64::MAX,
            Some(before) if before > 0 => before - 1,
            Some(_) => {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "History cursor must be positive",
                ));
            }
        };
        Ok((upper_bound, limit))
    }
}

#[derive(FromMysqlRow)]
struct HistoryRow {
    id: i64,
    transcript_id: String,
    current_sequence: i64,
    updated_at: chrono::NaiveDateTime,
    encrypted_preview: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryItem {
    transcript_id: String,
    current_sequence: i64,
    updated_at: String,
    encrypted_preview: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryPage {
    items: Vec<HistoryItem>,
    next_cursor: Option<String>,
}

#[brz_http_server::get("/api/wework-transcripts/portable-history/page")]
async fn list_portable_history(
    #[inject(state)] state: &TranscriptState,
    #[auth] user: SessionUser,
    query: Query<HistoryQuery>,
) -> Result<HistoryPage, FastApiError> {
    let (upper_bound, limit) = query.bounds()?;
    let rows = state
        .mysql
        .fetch_all(PAGE_QUERY, (user.id, upper_bound, limit + 1))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Portable history listing failed");
            internal_error()
        })?;
    Ok(history_page(rows, limit as usize))
}

fn history_page(mut rows: Vec<HistoryRow>, limit: usize) -> HistoryPage {
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|row| row.id.to_string());
    let items = rows
        .into_iter()
        .map(|row| HistoryItem {
            transcript_id: row.transcript_id,
            current_sequence: row.current_sequence,
            updated_at: row
                .updated_at
                .and_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
            encrypted_preview: row.encrypted_preview.filter(|preview| !preview.is_empty()),
        })
        .collect();
    HistoryPage { items, next_cursor }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wework_transcripts::EPOCH_TIME;

    #[test]
    fn cursor_is_an_exclusive_upper_bound_and_page_size_is_bounded() {
        assert_eq!(
            HistoryQuery {
                before: None,
                limit: None
            }
            .bounds()
            .unwrap(),
            (i64::MAX, 25)
        );
        assert_eq!(
            HistoryQuery {
                before: Some(102),
                limit: Some(50)
            }
            .bounds()
            .unwrap(),
            (101, 50)
        );
        for (before, limit) in [(Some(0), 25), (None, 0), (None, 51)] {
            assert!(
                HistoryQuery {
                    before,
                    limit: Some(limit)
                }
                .bounds()
                .is_err()
            );
        }
    }

    #[test]
    fn page_uses_the_last_returned_row_and_hides_storage_metadata() {
        let row = |id| HistoryRow {
            id,
            transcript_id: format!("task-{id}"),
            current_sequence: 3,
            updated_at: EPOCH_TIME,
            encrypted_preview: Some(if id == 8 { "encrypted-value" } else { "" }.to_string()),
        };
        let page = history_page(vec![row(8), row(5), row(2)], 2);
        assert_eq!(
            serde_json::to_value(page).unwrap(),
            serde_json::json!({
                "items": [
                    {"transcriptId": "task-8", "currentSequence": 3, "updatedAt": "1970-01-01T00:00:00Z", "encryptedPreview": "encrypted-value"},
                    {"transcriptId": "task-5", "currentSequence": 3, "updatedAt": "1970-01-01T00:00:00Z", "encryptedPreview": null}
                ],
                "nextCursor": "5"
            })
        );
        assert!(history_page(vec![row(2)], 2).next_cursor.is_none());
    }
}
