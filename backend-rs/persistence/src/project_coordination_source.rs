// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Transaction-owned project change keys. Visibility and entity hydration are
//! the responsibility of the coordination reader.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};

use crate::mysql_query::MysqlQuery;

const LOCK_CLOCK: &str = "INSERT INTO project_coordination_clock(project_id,last_seq) VALUES (?,0)
    ON DUPLICATE KEY UPDATE last_seq=last_seq";
const ADVANCE_CLOCK: &str =
    "INSERT INTO project_coordination_clock(project_id,last_seq) VALUES (?,1)
    ON DUPLICATE KEY UPDATE last_seq=last_seq+1";
const WRITE_CHANGE: &str = "INSERT INTO project_coordination_changes
    (project_id,source_kind,entity_id,issue_id,seq,removed)
    SELECT project_id,?,?,?,last_seq,? FROM project_coordination_clock WHERE project_id=?
    ON DUPLICATE KEY UPDATE issue_id=?,seq=last_seq,removed=?";
const WRITE_ISSUE_PROJECTION: &str = "INSERT INTO project_coordination_changes
    (project_id,source_kind,entity_id,issue_id,seq,removed)
    SELECT project_id,'issue',?,?,last_seq,0 FROM project_coordination_clock WHERE project_id=?
    ON DUPLICATE KEY UPDATE seq=last_seq";
const ADVANCE_BATCH: &str = "INSERT INTO project_coordination_clock
    (project_id,last_seq) VALUES (?,?) ON DUPLICATE KEY UPDATE last_seq=last_seq+?";
const WRITE_BATCH: &str = "INSERT INTO project_coordination_changes
    (project_id,source_kind,entity_id,issue_id,seq,removed)
    SELECT clock.project_id,item.kind,item.entity_id,item.issue_id,
        clock.last_seq-?+item.ordinal,item.removed
    FROM project_coordination_clock AS clock CROSS JOIN JSON_TABLE(?, '$[*]' COLUMNS(
        ordinal FOR ORDINALITY,kind VARCHAR(16) PATH '$[0]',
        entity_id VARCHAR(64) PATH '$[1]',issue_id VARCHAR(64) PATH '$[2]',
        removed TINYINT PATH '$[3]'
    )) AS item WHERE clock.project_id=?
    ON DUPLICATE KEY UPDATE issue_id=item.issue_id,seq=clock.last_seq-?+item.ordinal,
        removed=item.removed";
const PAGE_QUERY: &str = "SELECT
    CAST(source_kind AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS source_kind,
    CAST(entity_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS entity_id,
    CAST(issue_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci AS issue_id,
    seq,removed
    FROM project_coordination_changes
    WHERE project_id=? AND seq>?
    ORDER BY seq LIMIT 100";

#[derive(FromMysqlRow)]
struct Clock {
    last_seq: i64,
}

#[derive(Debug, Clone, Copy)]
pub enum SourceKind {
    Issue,
    Comment,
    ChatComment,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Issue => "issue",
            Self::Comment => "comment",
            Self::ChatComment => "chat_comment",
        }
    }
}

pub struct ChangedKey<'a> {
    pub kind: SourceKind,
    pub entity_id: &'a str,
    pub issue_id: &'a str,
    pub removed: bool,
}

#[derive(Debug, FromMysqlRow)]
pub struct SourceChange {
    pub source_kind: String,
    pub entity_id: String,
    pub issue_id: String,
    pub seq: i64,
    pub removed: bool,
}

/// Capture the start of a binding while serializing with committed writes.
/// Use the same transaction for the returned watermark and the binding.
pub async fn lock_watermark(tx: &mut impl MysqlTransaction, project_id: &str) -> MysqlResult<i64> {
    tx.execute(LOCK_CLOCK, (project_id,)).await?;
    let clock: Clock = tx
        .fetch_one(
            "SELECT last_seq FROM project_coordination_clock WHERE project_id=? FOR UPDATE",
            (project_id,),
        )
        .await?;
    Ok(clock.last_seq)
}

/// Call in the transaction that publishes the source mutation and after
/// taking its row locks. When touching two projects, order the clock locks by
/// project ID. An independent Issue has no project clock. A transaction that
/// rolls back never advances the source.
pub async fn record_change(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    change: ChangedKey<'_>,
) -> MysqlResult<()> {
    if project_id.is_empty() {
        return Ok(());
    }
    tx.execute(ADVANCE_CLOCK, (project_id,)).await?;
    tx.execute(
        WRITE_CHANGE,
        (
            change.kind.as_str(),
            change.entity_id,
            change.issue_id,
            change.removed,
            project_id,
            change.issue_id,
            change.removed,
        ),
    )
    .await?;
    Ok(())
}

/// Mark a native Issue's currently visible projection as changed.
pub async fn record_issue_change(
    tx: &mut impl MysqlTransaction,
    project_id: Option<&str>,
    issue_id: Option<&str>,
) -> MysqlResult<()> {
    let Some((project_id, issue_id)) = project_id
        .filter(|id| !id.is_empty())
        .zip(issue_id.filter(|id| !id.is_empty()))
    else {
        return Ok(());
    };
    // A cancellation or late runtime outcome must preserve an existing archive tombstone.
    tx.execute(ADVANCE_CLOCK, (project_id,)).await?;
    tx.execute(WRITE_ISSUE_PROJECTION, (issue_id, issue_id, project_id))
        .await?;
    Ok(())
}

/// Publish an already-written batch in two statements. The caller encodes
/// each key as [source kind, entity ID, issue ID, removed] and supplies its count.
pub async fn record_batch(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    keys_json: &str,
    count: i64,
) -> MysqlResult<()> {
    if count == 0 {
        return Ok(());
    }
    tx.execute(ADVANCE_BATCH, (project_id, count, count))
        .await?;
    tx.execute(WRITE_BATCH, (count, keys_json, project_id, count))
        .await?;
    Ok(())
}

/// Internal dirty-key read. A page contains at most 100 current keys even
/// when a project has many historical mutations or when the cursor is old.
pub async fn read_page(
    query: &mut impl MysqlQuery,
    project_id: &str,
    after_seq: i64,
) -> MysqlResult<Vec<SourceChange>> {
    query.fetch_all(PAGE_QUERY, (project_id, after_seq)).await
}
