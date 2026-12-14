// SPDX-License-Identifier: Apache-2.0

//! Persist the Issue and Project comment streams within the publication transaction.

use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction};

use super::repository::mysql_literal;
use crate::stand_in_comment_events::{event_id, stream_id};

const TIMESTAMP: &str = "convert_tz(utc_timestamp(6), '+00:00', '+08:00')";
const LEGACY_UNSET: &str = "'1970-01-01 00:00:01'";
const STREAM_COLUMNS: &str = "id, resource_type, project_space, description, next_item_number, \
    due_at, sort_order, assignee_agent_id, metadata, version, created_at, updated_at, deleted_at";

fn unset_datetime(ddl: &str, column: &str) -> &'static str {
    let constraints = ddl
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix('`')?.split_once('`'))
        .find_map(|(name, definition)| (name == column).then_some(definition));
    if constraints.is_some_and(|definition| {
        let definition = definition.split(" COMMENT ").next().unwrap_or(definition);
        definition.contains(" NOT NULL")
    }) {
        LEGACY_UNSET
    } else {
        "NULL"
    }
}

fn stream_upsert(stream: &str, due_at: &str, deleted_at: &str, depth: Option<bool>) -> String {
    let metadata = if depth == Some(true) {
        r#"{"automationDepth": 1}"#
    } else if depth.is_some() {
        r#"{"automationDepth": 0}"#
    } else {
        "{}"
    };
    let stream = mysql_literal(stream);
    let metadata = mysql_literal(metadata);
    let mut statement = format!(
        "INSERT INTO loop_items ({STREAM_COLUMNS}) VALUES \
         ({stream}, 'stand_in_comment_stream', 'default', '', 2, {due_at}, 0, '', {metadata}, 1, \
         {TIMESTAMP}, {TIMESTAMP}, {deleted_at}) AS new ON DUPLICATE KEY UPDATE \
         next_item_number = (loop_items.next_item_number + 1)"
    );
    if let Some(increment) = depth {
        let previous = "coalesce(CAST(json_unquote(json_extract(loop_items.metadata, '$.automationDepth')) AS SIGNED INTEGER), 0)";
        let value = if increment {
            format!("least(4, {previous} + 1)")
        } else {
            previous.into()
        };
        statement.push_str(&format!(
            ", metadata = json_set(coalesce(loop_items.metadata, json_object()), '$.automationDepth', {value}), updated_at = {TIMESTAMP}"
        ));
    }
    statement
}

fn event_insert(
    issue_stream: &str,
    project_stream: &str,
    message_id: &str,
    due_at: &str,
    deleted_at: &str,
) -> String {
    let issue_event = mysql_literal(&event_id(issue_stream, message_id));
    let project_event = mysql_literal(&event_id(project_stream, message_id));
    let issue_stream = mysql_literal(issue_stream);
    let project_stream = mysql_literal(project_stream);
    let comment = mysql_literal(message_id);
    format!(
        "INSERT INTO loop_items (id, resource_type, parent_id, metadata, sort_order, created_at, \
         updated_at, due_at, deleted_at, project_space, description, next_item_number, assignee_agent_id, version) \
         SELECT CASE WHEN (s.id = i.id) THEN {issue_event} ELSE {project_event} END AS anon_1, \
         'stand_in_comment_event' AS anon_2, s.id, json_object('commentId', {comment}, 'automationDepth', \
         coalesce(CAST(json_unquote(json_extract(i.metadata, '$.automationDepth')) AS SIGNED INTEGER), 0)) \
         AS json_object_1, s.next_item_number - 1 AS anon_3, {TIMESTAMP} AS convert_tz_1, \
         {TIMESTAMP} AS convert_tz__1, {due_at} AS anon_4, {deleted_at} AS anon_5, \
         'default' AS anon_6, '' AS anon_7, 1 AS anon_8, '' AS anon_9, 1 AS anon_10 \
         FROM loop_items AS s INNER JOIN loop_items AS i ON i.id = {issue_stream} \
         WHERE s.id IN ({issue_stream}, {project_stream}) AND s.resource_type = 'stand_in_comment_stream' \
         AND i.resource_type = 'stand_in_comment_stream' ON DUPLICATE KEY UPDATE id = loop_items.id"
    )
}

/// The caller holds the Issue lock. Advance its automation chain and journal
/// the same publication in both streams before the message is committed.
pub(super) async fn enqueue_on<T: MysqlTransaction>(
    tx: &mut T,
    project_id: &str,
    item_id: &str,
    message_id: &str,
    increment: bool,
) -> MysqlResult<()> {
    let schema: MysqlRow = tx.fetch_one("SHOW CREATE TABLE `loop_items`", ()).await?;
    let ddl: String = schema.get_at(1)?;
    let due_at = unset_datetime(&ddl, "due_at");
    let deleted_at = unset_datetime(&ddl, "deleted_at");
    let issue_stream = stream_id("issue", item_id);
    let project_stream = stream_id("project", project_id);
    tx.execute(
        stream_upsert(&issue_stream, due_at, deleted_at, Some(increment)),
        (),
    )
    .await?;
    tx.execute(stream_upsert(&project_stream, due_at, deleted_at, None), ())
        .await?;
    tx.execute(
        event_insert(
            &issue_stream,
            &project_stream,
            message_id,
            due_at,
            deleted_at,
        ),
        (),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_connected_schema_for_unset_dates() {
        let ddl = "CREATE TABLE `loop_items` (\n  `due_at` datetime(6) DEFAULT NULL,\n  `deleted_at` datetime(6) NOT NULL,\n)";
        assert_eq!(unset_datetime(ddl, "due_at"), "NULL");
        assert_eq!(unset_datetime(ddl, "deleted_at"), LEGACY_UNSET);
    }
}
