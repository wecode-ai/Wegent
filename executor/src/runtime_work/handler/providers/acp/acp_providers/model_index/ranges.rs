// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) fn unavailable(db: &Connection, id: &str) -> Result<bool, AppIpcError> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM invalidated_providers WHERE provider_id=?1)",
        [id],
        |row| row.get(0),
    )
    .map_err(store_error)
}

// The upper bound is exclusive. SQLite sorts the empty blob used for an
// unbounded end after every TEXT provider ID.
type ExactRange<'a> = (&'a str, i64, Option<&'static str>);

pub(super) fn exact_ranges<'a>(
    db: &Connection,
    after: &'a str,
    ordinal: i64,
) -> Result<impl Iterator<Item = ExactRange<'a>>, AppIpcError> {
    let split = after <= app_key::ID && unavailable(db, app_key::ID)?;
    let first = (after, ordinal, split.then_some(app_key::ID));
    let second = split.then_some((app_key::ID, i64::MAX, None));
    Ok(std::iter::once(first).chain(second))
}

// Provider replacement appends all search keys in ordinal order under one
// SQLite write transaction. Cleanup only deletes a prefix. Seek over the
// remaining rowid interval in FTS instead of joining every discarded match.
pub(super) fn fuzzy_ranges(db: &Connection, after: i64) -> Result<[(i64, i64); 2], AppIpcError> {
    let gap = db
        .query_row(
            "SELECT lo.rowid, hi.rowid FROM provider_inventory i
         CROSS JOIN provider_model_search_keys lo ON lo.provider_id=i.provider_id
         CROSS JOIN provider_model_search_keys hi ON hi.provider_id=i.provider_id
         WHERE i.provider_id=?1 AND i.invalidated_generation IS NOT NULL
           AND lo.ordinal=(SELECT min(ordinal) FROM provider_model_search_keys WHERE provider_id=?1)
           AND hi.ordinal=(SELECT max(ordinal) FROM provider_model_search_keys WHERE provider_id=?1)
           AND hi.rowid-lo.rowid=hi.ordinal-lo.ordinal AND hi.rowid>?2",
            params![app_key::ID, after],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(store_error)?;
    Ok(match gap {
        Some((lo, hi)) => [(after, lo - 1), (hi, i64::MAX)],
        None => [(after, i64::MAX), (0, 0)],
    })
}
