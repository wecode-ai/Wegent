// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Verify the release pointer before publication can rely on it for SemVer checks.

use std::collections::BTreeSet;

use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};
use semver::Version;

const PAGE: usize = 512;

fn invalid(app: i64, reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: format!("Smart app release audit failed for smart_app_id={app}: {reason}"),
    }
}

pub(super) async fn validate_precreated(
    tx: &mut impl MysqlTransaction,
    existing: &BTreeSet<String>,
) -> MysqlResult<()> {
    // A partial bootstrap may contain only one table. Empty tables and drafts are safe.
    let sql = match (
        existing.contains("smart_apps"),
        existing.contains("smart_app_releases"),
    ) {
        (false, false) => return Ok(()),
        (true, true) => return validate(tx).await,
        (true, false) => "SELECT id FROM smart_apps WHERE latest_release_id<>0 LIMIT 1",
        (false, true) => "SELECT smart_app_id FROM smart_app_releases LIMIT 1",
    };
    if let Some(app) = tx.fetch_optional(sql, ()).await? {
        return Err(invalid(app, "incomplete Smart app release history"));
    }
    Ok(())
}

pub(super) async fn validate(tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
    // A dangling pointer can exist even if the app has no release rows to scan.
    let dangling: Option<i64> = tx
        .fetch_optional(
            "SELECT a.id FROM smart_apps a WHERE a.latest_release_id <> 0 AND NOT EXISTS \
             (SELECT 1 FROM smart_app_releases r WHERE r.id=a.latest_release_id \
              AND r.smart_app_id=a.id) LIMIT 1",
            (),
        )
        .await?;
    if let Some(app) = dangling {
        return Err(invalid(app, "missing or mismatched latest release"));
    }

    // Page by primary key, never by semantic precedence or OFFSET. One indexed lookup
    // of the selected version per release keeps the result bounded even for a large app.
    let sql = format!(
        "SELECT r.id, r.smart_app_id, r.version, \
            (SELECT p.version FROM smart_apps a JOIN smart_app_releases p \
             ON p.id=a.latest_release_id AND p.smart_app_id=a.id \
             WHERE a.id=r.smart_app_id AND a.latest_release_id<>0) \
         FROM smart_app_releases r WHERE r.id >= ? ORDER BY r.id LIMIT {PAGE}"
    );
    let mut start = i64::MIN;
    loop {
        let rows: Vec<(i64, i64, String, Option<String>)> = tx.fetch_all(&sql, (start,)).await?;
        let done = rows.len() < PAGE;
        for (id, app, version, selected) in rows {
            let selected =
                selected.ok_or_else(|| invalid(app, "history without a latest release"))?;
            let latest =
                Version::parse(&selected).map_err(|_| invalid(app, "invalid latest SemVer"))?;
            let existing = Version::parse(&version)
                .map_err(|_| invalid(app, &format!("invalid SemVer at release_id={id}")))?;
            if existing.cmp_precedence(&latest).is_gt() {
                return Err(invalid(
                    app,
                    &format!("latest {latest} is below historical {existing}"),
                ));
            }
            let Some(next) = id.checked_add(1) else {
                return Ok(());
            };
            start = next;
        }
        if done {
            return Ok(());
        }
    }
}
