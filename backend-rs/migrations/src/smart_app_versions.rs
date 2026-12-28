// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Derive publication bounds without changing the release selected for installation.

use brz_mysql::{MysqlResult, MysqlTransaction};
use semver::Version;
use wegent_backend_persistence::sql_support::StatementArg::{self, Int, Str};

const PAGE: usize = 512;

#[derive(Default)]
struct History {
    app: i64,
    highest: Option<Version>,
    selected: Option<Version>,
    invalid: bool,
}

impl History {
    fn observe(&mut self, version: &str, selected: bool) {
        let Ok(version) = Version::parse(version) else {
            self.invalid = true;
            return;
        };
        if selected {
            self.selected = Some(version.clone());
        }
        if self
            .highest
            .as_ref()
            .is_none_or(|v| version.cmp_precedence(v).is_gt())
        {
            self.highest = Some(version);
        }
    }
}

#[derive(Default)]
struct Audit {
    behind_or_missing: usize,
    invalid: usize,
}

impl Audit {
    fn finish(&mut self, history: History, args: &mut Vec<Option<StatementArg>>) {
        args.push(Some(Int(history.app)));
        if history.invalid {
            // A NULL bound blocks only this app until its history has been repaired.
            self.invalid += 1;
            args.push(None);
            return;
        }
        let highest = history.highest.expect("nonempty valid release history");
        if history
            .selected
            .is_none_or(|v| highest.cmp_precedence(&v).is_gt())
        {
            self.behind_or_missing += 1;
        }
        args.push(Some(Str(highest.to_string())));
    }
}

pub(super) async fn backfill(tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
    // The unique (smart_app_id, version) index provides a stable cursor, not SemVer order.
    // Keep the app lookup in the projection. A hash join can sort the entire remaining
    // release range before applying LIMIT, even with the covering release index.
    let sql = format!(
        "SELECT r.smart_app_id, r.version, r.id, \
                (SELECT latest_release_id FROM smart_apps WHERE id = r.smart_app_id) \
         FROM smart_app_releases r \
         WHERE r.smart_app_id > ? OR (r.smart_app_id = ? AND r.version > ?) \
         ORDER BY r.smart_app_id, r.version LIMIT {PAGE}"
    );
    let mut cursor = (i64::MIN, String::new());
    let mut pending: Option<History> = None;
    let mut audit = Audit::default();
    loop {
        let rows: Vec<(i64, String, i64, Option<i64>)> = tx
            .fetch_all(&sql, (cursor.0, cursor.0, cursor.1.as_str()))
            .await?;
        let done = rows.len() < PAGE;
        let mut args = Vec::new();
        for (app, version, id, selected) in rows {
            if let Some(previous) = pending.take_if(|h| h.app != app) {
                audit.finish(previous, &mut args);
            }
            let history = pending.get_or_insert_with(|| History {
                app,
                ..Default::default()
            });
            history.observe(&version, selected == Some(id));
            cursor = (app, version);
        }
        // Carry a single unfinished app across page boundaries, even on an exact page multiple.
        if done && let Some(last) = pending.take() {
            audit.finish(last, &mut args);
        }
        if !args.is_empty() {
            let values = vec!["(?, ?)"; args.len() / 2].join(",");
            tx.execute(format!(
                "INSERT INTO smart_app_version_floors (smart_app_id, max_version) \
                 VALUES {values} AS incoming ON DUPLICATE KEY UPDATE max_version=incoming.max_version"
            ), args).await?;
        }
        if done {
            tracing::info!(
                behind_or_missing = audit.behind_or_missing,
                invalid = audit.invalid,
                "checked Smart app release histories"
            );
            return Ok(());
        }
    }
}
