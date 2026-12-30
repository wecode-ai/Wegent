// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) const TABLE: &str = "runtime_work_presentation_exceptions";

// Unicode White_Space, as used by Rust's str::trim in the transcript projection.
const WHITESPACE: &str = "char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)";

fn message_client_id(payload: &str) -> String {
    let field = |name| {
        let path = format!("CAST({payload} AS TEXT), '$.{name}'");
        format!(
            "CASE WHEN json_type({path}) = 'text'
             THEN NULLIF(trim(json_extract({path}), {WHITESPACE}), '') END"
        )
    };
    format!(
        "CASE WHEN json_valid(CAST({payload} AS TEXT)) THEN COALESCE({}, {}) END",
        field("clientUserMessageId"),
        field("client_user_message_id")
    )
}

fn unindexed_id() -> String {
    format!("(client_id IS NULL OR client_id = '' OR client_id <> trim(client_id, {WHITESPACE}))")
}

fn requires_message() -> String {
    let field = |name| {
        format!(
            "lower(trim(json_extract(CAST(payload AS TEXT), '$.{name}'), {WHITESPACE}))
             IN ('true', '1', 'yes')"
        )
    };
    format!(
        "(CASE WHEN json_valid(CAST(payload AS TEXT)) THEN ({} OR {}) END)",
        field("suppressUserMessage"),
        field("ensureVisible")
    )
}

// The cached projection matches physical messages before hiding revised turns.
// Count at most two matches. The presence and required-message probes each use
// an index even when legacy storage contains many presentations for one ID.
fn conflicting_key(task: &str, client: &str) -> String {
    let message_id = message_client_id("payload");
    let required = requires_message();
    let messages = format!(
        "SELECT 1 FROM runtime_work_messages WHERE task_id = {task}
         AND ({message_id}) = +{client}"
    );
    format!(
        "((SELECT count(*) FROM ({messages} LIMIT 2)) > 1
          OR (NOT EXISTS ({messages}) AND EXISTS (
              SELECT 1 FROM runtime_work_presentations
              INDEXED BY runtime_work_presentations_requiring_message WHERE task_id = {task}
              AND client_id = {client} AND {required})))"
    )
}

pub(super) fn ensure(db: &Connection) -> io::Result<()> {
    if table_exists(db, TABLE)? {
        return Ok(());
    }
    let message_id = message_client_id("payload");
    let unindexed = unindexed_id();
    let required = requires_message();
    let existing_conflict = conflicting_key("p.task_id", "p.client_id");
    db.execute_batch(&format!(
        "DROP INDEX IF EXISTS runtime_work_messages_by_client_id;
         CREATE INDEX runtime_work_messages_by_client_id
             ON runtime_work_messages(task_id, ({message_id}))
             WHERE ({message_id}) IS NOT NULL;
         CREATE INDEX runtime_work_presentations_unindexed_ids
             ON runtime_work_presentations(task_id) WHERE {unindexed};
         CREATE INDEX runtime_work_presentations_requiring_message
             ON runtime_work_presentations(task_id, client_id) WHERE {required};
         CREATE TABLE {TABLE} (
             task_id TEXT NOT NULL REFERENCES runtime_work_tasks(task_id)
                 ON UPDATE CASCADE ON DELETE CASCADE,
             client_id TEXT NOT NULL,
             PRIMARY KEY(task_id, client_id)
         ) STRICT, WITHOUT ROWID;
         INSERT INTO {TABLE}(task_id, client_id)
         SELECT p.task_id, p.client_id
         FROM (SELECT DISTINCT task_id, client_id FROM runtime_work_presentations
               WHERE client_id IS NOT NULL) AS p
         WHERE {existing_conflict};"
    ))
    .map_err(io::Error::other)?;
    for (kind, table) in [
        ("message", "runtime_work_messages"),
        ("presentation", "runtime_work_presentations"),
    ] {
        for (event, rows) in [
            ("INSERT", &["NEW"][..]),
            ("DELETE", &["OLD"][..]),
            ("UPDATE", &["OLD", "NEW"][..]),
        ] {
            let mut statements = String::new();
            for row in rows {
                let task = format!("{row}.task_id");
                let client = match kind {
                    "message" => format!("({})", message_client_id(&format!("{row}.payload"))),
                    _ => format!("{row}.client_id"),
                };
                let conflict = conflicting_key(&task, &client);
                statements.push_str(&format!(
                    "DELETE FROM {TABLE} WHERE task_id = {task} AND client_id = {client};
                     INSERT INTO {TABLE}(task_id, client_id)
                     SELECT {task}, {client}
                     WHERE EXISTS (SELECT 1 FROM runtime_work_tasks WHERE task_id = {task})
                     AND EXISTS (SELECT 1 FROM runtime_work_presentations
                                 WHERE task_id = {task} AND client_id = {client})
                     AND {conflict};"
                ));
            }
            db.execute_batch(&format!(
                "CREATE TRIGGER {TABLE}_{kind}_{event} AFTER {event} ON {table}
                 BEGIN {statements} END;"
            ))
            .map_err(io::Error::other)?;
        }
    }
    Ok(())
}

pub(super) fn has_exceptions(db: &Connection, task: &str) -> io::Result<bool> {
    let unindexed = unindexed_id();
    db.prepare_cached(&format!(
        "SELECT EXISTS (SELECT 1 FROM {TABLE} WHERE task_id = ?1)
             OR EXISTS (SELECT 1 FROM runtime_work_presentations
                        INDEXED BY runtime_work_presentations_unindexed_ids
                        WHERE task_id = ?1 AND {unindexed})"
    ))
    .and_then(|mut query| query.query_row([task], |row| row.get(0)))
    .map_err(io::Error::other)
}
