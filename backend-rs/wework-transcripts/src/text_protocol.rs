// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Text-protocol renderings of the transcript lease and release statements.
//!
//! The source's PyMySQL driver renders every lease statement as a single
//! `COM_QUERY` with the values inlined. Binding them would make the driver
//! prepend a `COM_STMT_PREPARE` that the recorded session does not contain, so
//! these renderers inline the literals the way the Python driver does and leave
//! no placeholders behind. Generated timestamps keep their recorded
//! `%Y-%m-%d %H:%M:%S.%f` form; the engine infers the clock.

use wegent_backend_persistence::sql_support::quote_sql_literal;

use crate::wework_transcripts::TRANSCRIPT_BY_ID_QUERY;
use crate::wework_transcripts_lease::REFRESH_TRANSCRIPT_QUERY;

/// `get_transcript(..., for_update=True)`: the labeled lookup with the user and
/// transcript ids inlined, the source's `query.first()` row lock.
pub(super) fn transcript_by_id_for_update_text_statement(
    user_id: i32,
    transcript_id: &str,
) -> String {
    format!(
        "{} FOR UPDATE",
        TRANSCRIPT_BY_ID_QUERY
            .replacen('?', &user_id.to_string(), 1)
            .replacen('?', &quote_sql_literal(transcript_id), 1)
    )
}

/// PyMySQL renders both unset datetimes without a fractional part.
pub(super) fn transcript_insert_text_statement(
    user_id: i32,
    transcript_id: &str,
    parent_id: &str,
    fork: i64,
    title: &str,
    created_at: &str,
    updated_at: &str,
) -> String {
    format!(
        "INSERT INTO wework_transcripts \
         (user_id, transcript_id, parent_transcript_id, forked_at_sequence, title, state, \
         current_sequence, archived_through_sequence, writer_client_id, writer_fencing_token, \
         writer_lease_expires_at, archived_at, created_at, updated_at) \
         VALUES ({user_id}, {}, {}, {fork}, {}, 'active', 0, 0, '', 0, '1970-01-01 00:00:00', \
         '1970-01-01 00:00:00', {}, {})",
        quote_sql_literal(transcript_id),
        quote_sql_literal(parent_id),
        quote_sql_literal(title),
        quote_sql_literal(created_at),
        quote_sql_literal(updated_at),
    )
}

/// `db.refresh(transcript)`: the primary-key re-read with the id inlined.
pub(super) fn transcript_refresh_text_statement(row_id: i64) -> String {
    REFRESH_TRANSCRIPT_QUERY.replacen('?', &row_id.to_string(), 1)
}

/// `release_lease`'s `writer_lease_expires_at = EPOCH_TIME; updated_at = now`
/// flush with both values and the row id inlined.
pub(super) fn lease_released_text_statement(epoch: &str, updated_at: &str, row_id: i64) -> String {
    format!(
        "UPDATE wework_transcripts SET writer_lease_expires_at={}, updated_at={} \
         WHERE wework_transcripts.id = {row_id}",
        quote_sql_literal(epoch),
        quote_sql_literal(updated_at),
    )
}

/// `acquire_lease`'s dirty-column flush: the mapper-order set clause already
/// carries inline literals; append the primary key.
pub(super) fn lease_update_text_statement(set_clause: &str, row_id: i64) -> String {
    format!("UPDATE wework_transcripts SET {set_clause} WHERE wework_transcripts.id = {row_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The recorded lock statement is one text `COM_QUERY` with both filter
    /// values inlined and no placeholders.
    #[test]
    fn lock_statement_inlines_the_user_and_transcript() {
        let sql = transcript_by_id_for_update_text_statement(7, "runtime-479382081");
        assert!(sql.ends_with(
            "WHERE wework_transcripts.user_id = 7 \
             AND wework_transcripts.transcript_id = 'runtime-479382081' \
             LIMIT 1 FOR UPDATE"
        ));
        assert!(!sql.contains('?'), "text protocol statement has no binds");
    }

    /// The driver escapes inlined strings; a quote in the transcript id stays
    /// inside one literal.
    #[test]
    fn lock_statement_escapes_the_source_driver_quoting() {
        let sql = transcript_by_id_for_update_text_statement(3, "fork-it's-a\\path");
        assert!(
            sql.contains("transcript_id = 'fork-it\\'s-a\\\\path'"),
            "{sql}"
        );
    }

    /// `db.refresh` keeps the full unaliased projection and inlines the id.
    #[test]
    fn refresh_statement_inlines_the_primary_key() {
        let sql = transcript_refresh_text_statement(2045);
        assert!(sql.starts_with("SELECT wework_transcripts.id,"));
        assert!(sql.ends_with("WHERE wework_transcripts.id = 2045"), "{sql}");
        assert!(!sql.contains('?'));
    }

    /// The recorded release flush: epoch sentinel and audit time are quoted,
    /// the primary key stays bare.
    #[test]
    fn release_statement_matches_the_recorded_shape() {
        let sql = lease_released_text_statement(
            "1970-01-01 00:00:00",
            "2026-11-26 10:55:26.005945",
            2045,
        );
        assert_eq!(
            sql,
            "UPDATE wework_transcripts SET \
             writer_lease_expires_at='1970-01-01 00:00:00', \
             updated_at='2026-11-26 10:55:26.005945' \
             WHERE wework_transcripts.id = 2045"
        );
        assert!(!sql.contains('?'));
    }

    /// The recorded acquire flush inlines the mapper-order dirty columns.
    #[test]
    fn acquire_statement_matches_the_recorded_shape() {
        let sql = lease_update_text_statement(
            "writer_fencing_token=16767, \
             writer_lease_expires_at='2026-11-26 11:00:47.513168', \
             updated_at='2026-11-26 10:55:47.513168'",
            1989,
        );
        assert_eq!(
            sql,
            "UPDATE wework_transcripts SET writer_fencing_token=16767, \
             writer_lease_expires_at='2026-11-26 11:00:47.513168', \
             updated_at='2026-11-26 10:55:47.513168' \
             WHERE wework_transcripts.id = 1989"
        );
        assert!(!sql.contains('?'));
    }
}
