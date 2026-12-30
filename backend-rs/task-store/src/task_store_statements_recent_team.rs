// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Recent-team picker statements: the owner's recent non-group tasks.

use super::quote_sql_literal;

/// `recent_owner_only_query`'s `mode` restriction
/// (`func.coalesce(func.nullif(<taskType>, ""), "chat") == mode`).
///
/// `<taskType>` is SQLAlchemy's JSON string extract, rendered as `CASE
/// JSON_EXTRACT(...) WHEN 'null' THEN NULL ELSE JSON_UNQUOTE(...) END`: a
/// missing label stays SQL `NULL`, an empty label collapses to `chat`, and the
/// validated `RecentTeamMode` literal only appears on the comparison side,
/// exactly as the source's `COM_QUERY` renders it.
pub fn recent_team_mode_predicate(table: &str, mode: &str) -> String {
    let mode = quote_sql_literal(mode);
    let task_type = format!("JSON_EXTRACT({table}.json, '$.\"metadata\".\"labels\".\"taskType\"')");
    format!(
        " AND coalesce(nullif(CASE {task_type} WHEN 'null' THEN NULL \
         ELSE JSON_UNQUOTE({task_type}) END, ''), 'chat') = {mode}"
    )
}

/// Both extracts and the optional mode test must read from the payload alias.
/// Keeping JSON off the ordering side lets MySQL sort narrow task keys and
/// fetch documents by primary key as it looks for enough matching rows.
pub const RECENT_TEAM_REF_COLUMNS: &str = "JSON_EXTRACT(payload.json, '$.\"metadata\".\"labels\".\"taskType\"') AS anon_1, \
     JSON_EXTRACT(payload.json, '$.\"spec\".\"teamRef\"') AS anon_2";

/// Owner-only task source with a bound owner and a trusted table name.
pub fn recent_team_source(table: &str, mode: Option<&str>) -> String {
    let mode = mode
        .map(|mode| recent_team_mode_predicate("payload", mode))
        .unwrap_or_default();
    format!(
        "FROM {table} AS recent JOIN {table} AS payload ON payload.id = recent.id \
         WHERE recent.kind = 'Task' AND recent.user_id = ? AND recent.is_active = 1 \
         AND recent.is_group_chat IS false \
         AND NOT EXISTS (SELECT 1 FROM resource_members \
         WHERE resource_members.resource_type = 'Task' \
         AND resource_members.resource_id = recent.id \
         AND resource_members.status = 'approved'){mode}"
    )
}

/// Filter before limiting the page. A rare mode can require older matches.
pub fn recent_task_team_refs_statement(table: &str, mode: Option<&str>) -> String {
    let source = recent_team_source(table, mode);
    format!(
        "SELECT {RECENT_TEAM_REF_COLUMNS} {source} \
         ORDER BY recent.updated_at DESC, recent.id DESC LIMIT ?"
    )
}
