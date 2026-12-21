// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Match load_summary_data's four reads, preserving CPython set order for
//! each IN list and the original page order in the response.
use super::{
    sql::*,
    summary::{PluginPublicationRequestSummary, summary_from},
};
use brz_collections::BrzHashSet;
use brz_mysql::{Mysql, MysqlResult};

fn ids(items: impl Iterator<Item = i64>) -> String {
    let mut set = BrzHashSet::new();
    for id in items {
        set.insert(id);
    }
    set.into_iter()
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join(", ")
}
pub(super) async fn summaries<M: Mysql>(
    db: &M,
    rows: &[RequestRow],
) -> MysqlResult<Vec<PluginPublicationRequestSummary>> {
    if rows.is_empty() {
        return Ok(vec![]);
    }
    let plugin_ids = ids(rows.iter().map(|r| r.source_plugin_id));
    let submitters = ids(rows.iter().map(|r| r.submitter_user_id));
    let pointers = ids(rows.iter().map(|r| r.current_revision_id));
    let plugins: Vec<PluginRow> = db
        .fetch_all(
            format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE plugins.id IN ({plugin_ids})"),
            (),
        )
        .await?;
    let users: Vec<UserRow> = db
        .fetch_all(
            format!("SELECT {USER_COLUMNS} FROM users WHERE users.id IN ({submitters})"),
            (),
        )
        .await?;
    let revisions: Vec<RevisionRow> = db
        .fetch_all(
            format!(
                "SELECT {REVISION_COLUMNS} FROM plugin_publication_revisions WHERE \
             plugin_publication_revisions.id IN ({pointers})"
            ),
            (),
        )
        .await?;
    let lookup = |r: &RequestRow| {
        revisions
            .iter()
            .find(|rev| rev.id == r.current_revision_id && rev.request_id == r.id)
    };
    let valid = ids(rows.iter().filter_map(|r| lookup(r).map(|rev| rev.id)));
    let checks: Vec<CheckRow> = if valid.is_empty() {
        vec![]
    } else {
        db.fetch_all(
            format!(
                "SELECT {CHECK_COLUMNS} FROM plugin_publication_checks WHERE \
             plugin_publication_checks.revision_id IN ({valid}) ORDER BY \
             plugin_publication_checks.id"
            ),
            (),
        )
        .await?
    };
    let mut groups = std::collections::BTreeMap::<i64, Vec<CheckRow>>::new();
    for c in checks {
        groups.entry(c.revision_id).or_default().push(c);
    }
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let now = if super::TERMINAL_PUBLICATION_STATUSES.contains(&r.aggregate_status.as_str()) {
            r.updated_at
        } else {
            chrono::Utc::now().naive_utc()
        };
        let revision = lookup(r);
        let cs = revision
            .and_then(|rev| groups.get(&rev.id))
            .map_or(&[][..], Vec::as_slice);
        items.push(summary_from(
            r,
            plugins.iter().find(|p| p.id == r.source_plugin_id),
            revision,
            users.iter().find(|u| u.id == r.submitter_user_id),
            cs,
            now,
        ));
    }
    Ok(items)
}
#[test]
fn summary_ids_deduplicate_and_follow_integer_set_slots() {
    assert_eq!(ids([7, 3, 5, 3].into_iter()), "3, 5, 7");
}
