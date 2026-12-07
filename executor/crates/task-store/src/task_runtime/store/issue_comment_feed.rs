//! Committed local Issue comments are observed independently of the activity UI.
use super::*;

const STREAM: &str = "stand_in_comment_stream:local";
const EVENT_PREFIX: &str = "stand_in_comment_event:local:";
const EVENTS: &str = "e.resource_type='stand_in_comment_event' AND json_valid(e.metadata)";
const RETIRED_PUBLICATION: &str = "stand_in_retired_publication";

fn scope_checkpoint(kind: &str, id: &str) -> String {
    format!("{STREAM}:{kind}:{id}")
}

pub(super) fn ensure_schema(connection: &Connection) -> rusqlite::Result<()> {
    if schema_is_current(connection)? {
        return Ok(());
    }
    let transaction =
        rusqlite::Transaction::new_unchecked(connection, TransactionBehavior::Immediate)?;
    transaction.execute_batch(
        "DROP TRIGGER IF EXISTS local_issue_comment_published;
         DROP TRIGGER IF EXISTS local_issue_comment_completed;",
    )?;
    migrate_local_comment_events(&transaction)?;
    // A streaming comment can finish after later comments were created. Allocate
    // its cursor at publication. SQLite serializes all writers, so one durable
    // counter suffices for the project and Issue views of each event.
    let publish = format!("INSERT INTO loop_items(id,resource_type,next_item_number,created_at,updated_at)
        VALUES('{STREAM}','stand_in_comment_stream',2,NEW.updated_at,NEW.updated_at)
        ON CONFLICT(id) DO UPDATE SET next_item_number=loop_items.next_item_number+1;
        INSERT INTO loop_items(id,resource_type,parent_id,sort_order,metadata,created_at,updated_at)
        SELECT '{EVENT_PREFIX}' || NEW.message_id,'stand_in_comment_event',id,next_item_number-1,
            json_object('projectId',NEW.project_id,'issueId',NEW.task_id,'commentId',NEW.message_id,'automationDepth',
            CASE WHEN NEW.sender_type='user'
                AND COALESCE(json_extract(NEW.metadata,'$.assistant_publication.verified'),0)!=1
                AND json_extract(NEW.metadata,'$.assistant_source') IS NULL
            THEN 0
            ELSE MIN(4,COALESCE((SELECT json_extract(e.metadata,'$.automationDepth') FROM loop_items e
                WHERE {EVENTS} AND json_extract(e.metadata,'$.issueId')=NEW.task_id
                ORDER BY e.sort_order DESC LIMIT 1),
                (SELECT json_extract(metadata,'$.automationDepth') FROM loop_items
                 WHERE id='{STREAM}:issue:' || NEW.task_id AND resource_type='stand_in_comment_stream'),0)
                + CASE WHEN NEW.sender_type='agent' OR
                    (NEW.sender_type='system' AND json_extract(NEW.metadata,'$.activity_type')='mcp_comment')
                    OR json_extract(NEW.metadata,'$.assistant_publication.published_by')='ai'
                THEN 1 ELSE 0 END)
            END), NEW.updated_at,NEW.updated_at
        FROM loop_items WHERE id='{STREAM}';");
    let is_live = format!(
        "NEW.status='completed' AND NEW.task_id!='' AND NEW.deleted_at IS NULL
        AND json_extract(NEW.metadata,'$.history_import') IS NULL
        AND json_extract(NEW.metadata,'$.imported_from') IS NULL
        AND json_extract(NEW.metadata,'$.{RETIRED_PUBLICATION}') IS NULL
        AND NOT EXISTS(SELECT 1 FROM loop_items WHERE id='{EVENT_PREFIX}' || NEW.message_id)"
    );
    transaction.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS ix_stand_in_comment_events_project
            ON loop_items(json_extract(metadata,'$.projectId'),sort_order)
            WHERE resource_type='stand_in_comment_event' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_stand_in_comment_events_issue
            ON loop_items(json_extract(metadata,'$.issueId'),sort_order)
            WHERE resource_type='stand_in_comment_event' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_stand_in_comment_events_project_time
            ON loop_items(json_extract(metadata,'$.projectId'),created_at,sort_order)
            WHERE resource_type='stand_in_comment_event' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_stand_in_comment_events_issue_time
            ON loop_items(json_extract(metadata,'$.issueId'),created_at,sort_order)
            WHERE resource_type='stand_in_comment_event' AND json_valid(metadata);
         CREATE INDEX IF NOT EXISTS ix_local_issue_comment_participant
            ON loop_items(loop_item_id,user_id)
            WHERE resource_type='collaborator' AND deleted_at IS NULL;
         CREATE TRIGGER IF NOT EXISTS local_issue_comment_published
         AFTER INSERT ON loop_item_comments
         WHEN {is_live}
         BEGIN
           {publish}
         END;
         CREATE TRIGGER IF NOT EXISTS local_issue_comment_completed
         AFTER UPDATE OF status ON loop_item_comments
         WHEN {is_live} AND OLD.status!='completed'
         BEGIN
           {publish}
         END;",
    ))?;
    transaction.commit()
}

fn migrate_local_comment_events(connection: &Connection) -> rusqlite::Result<()> {
    let legacy_table: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_issue_comment_events')",
        [],
        |row| row.get(0),
    )?;
    if !legacy_table {
        return Ok(());
    }
    // Preserve the activation cursors even on installations that tested the
    // separate event table. AUTOINCREMENT may have advanced beyond retained rows.
    connection.execute(&format!(
        "INSERT INTO loop_items(id,resource_type,next_item_number,created_at,updated_at)
         SELECT '{STREAM}','stand_in_comment_stream',MAX(COALESCE(MAX(sequence),0),
            COALESCE((SELECT seq FROM sqlite_sequence WHERE name='local_issue_comment_events'),0))+1,?1,?1
         FROM local_issue_comment_events WHERE true
         ON CONFLICT(id) DO UPDATE SET next_item_number=MAX(loop_items.next_item_number,excluded.next_item_number)"
    ), [now()])?;
    connection.execute_batch(&format!(
        "INSERT INTO loop_items(id,resource_type,parent_id,sort_order,metadata,created_at,updated_at)
         SELECT '{EVENT_PREFIX}' || comment_id,'stand_in_comment_event','{STREAM}',sequence,
            json_object('projectId',project_id,'issueId',issue_id,'commentId',comment_id,'automationDepth',automation_depth),
            published_at,published_at
         FROM local_issue_comment_events WHERE true ON CONFLICT(id) DO NOTHING;
         DROP TABLE local_issue_comment_events;"
    ))
}

pub(super) const SCHEMA_IS_CURRENT_SQL: &str = "SELECT count(*)=7 AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE name='local_issue_comment_events')
         AND EXISTS(SELECT 1 FROM sqlite_master WHERE name='local_issue_comment_completed'
             AND instr(sql,'stand_in_retired_publication')>0)
         FROM sqlite_master WHERE name IN (
           'ix_stand_in_comment_events_project','ix_stand_in_comment_events_issue',
           'ix_stand_in_comment_events_issue_time','ix_stand_in_comment_events_project_time',
           'ix_local_issue_comment_participant','local_issue_comment_published','local_issue_comment_completed')";

pub(super) fn schema_is_current(connection: &Connection) -> rusqlite::Result<bool> {
    connection.query_row(SCHEMA_IS_CURRENT_SQL, [], |row| row.get(0))
}

/// The existing history maintenance worker removes at most one small global
/// sequence prefix. Preserve a checkpoint only for scopes present in that
/// prefix, including an Issue's last automation depth.
pub(super) fn prune_expired_prefix(
    connection: &Connection,
    at: DateTime<Utc>,
) -> Result<usize, TaskRuntimeError> {
    if !schema_is_current(connection)? {
        return Ok(0);
    }
    const BATCH: usize = 25;
    let cutoff = at - chrono::Duration::days(30);
    let tx = rusqlite::Transaction::new_unchecked(connection, TransactionBehavior::Deferred)?;
    let rows = {
        let mut query = tx.prepare(
            "SELECT sort_order,created_at,metadata FROM loop_items
             WHERE parent_id=?1 AND resource_type='stand_in_comment_event'
             ORDER BY sort_order LIMIT ?2",
        )?;
        let rows = query
            .query_map(params![STREAM, BATCH], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let mut checkpoints: std::collections::BTreeMap<String, (i64, DateTime<Utc>, i64)> =
        std::collections::BTreeMap::new();
    let mut through = None;
    for (sequence, created, metadata) in rows {
        let Ok(created) = DateTime::parse_from_rfc3339(&created) else {
            // Unknown timestamps are not eligible for destructive maintenance.
            break;
        };
        let created = created.with_timezone(&Utc);
        if created >= cutoff {
            break;
        }
        let value: Value = serde_json::from_str(&metadata)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        let project = value["projectId"]
            .as_str()
            .ok_or_else(|| TaskRuntimeError::Invalid("Missing comment project".into()))?;
        let issue = value["issueId"]
            .as_str()
            .ok_or_else(|| TaskRuntimeError::Invalid("Missing comment Issue".into()))?;
        let depth = value["automationDepth"].as_i64().unwrap_or(4);
        for (kind, id) in [("project", project), ("issue", issue)] {
            let record = checkpoints
                .entry(scope_checkpoint(kind, id))
                .or_insert((sequence, created, depth));
            *record = (sequence, record.1.max(created), depth);
        }
        through = Some(sequence);
    }
    let Some(through) = through else {
        return Ok(0);
    };
    for (id, (sequence, created, depth)) in checkpoints {
        let metadata = json!({"retentionGap":{"throughCursor":sequence,
            "throughCreatedAt":created.to_rfc3339()},"automationDepth":depth});
        tx.execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES(?1,'stand_in_comment_stream',?2,?3,?3)
             ON CONFLICT(id) DO UPDATE SET metadata=json_set(excluded.metadata,
                 '$.retentionGap.throughCreatedAt',
                 CASE WHEN julianday(json_extract(loop_items.metadata,'$.retentionGap.throughCreatedAt'))
                       > julianday(json_extract(excluded.metadata,'$.retentionGap.throughCreatedAt'))
                      THEN json_extract(loop_items.metadata,'$.retentionGap.throughCreatedAt')
                      ELSE json_extract(excluded.metadata,'$.retentionGap.throughCreatedAt') END),
                 updated_at=excluded.updated_at",
            params![id,metadata.to_string(),at.to_rfc3339()],
        )?;
    }
    // A completed local comment can change status again during execution
    // recovery. Retain its publication identity in the original comment's
    // metadata before deleting the journal row; it must not become new intake.
    tx.execute(
        &format!(
            "UPDATE loop_item_comments SET metadata=json_set(metadata,'$.{RETIRED_PUBLICATION}',1)
         WHERE message_id IN (SELECT json_extract(metadata,'$.commentId') FROM loop_items
             WHERE parent_id=?1 AND resource_type='stand_in_comment_event' AND sort_order<=?2)"
        ),
        params![STREAM, through],
    )?;
    let removed = tx.execute(
        "DELETE FROM loop_items WHERE parent_id=?1 AND resource_type='stand_in_comment_event' AND sort_order<=?2",
        params![STREAM,through],
    )?;
    tx.commit()?;
    Ok(removed)
}

struct FeedSource<'a> {
    kind: &'a str,
    id: &'a str,
    after: Option<i64>,
    since: Option<String>,
}

impl<'a> FeedSource<'a> {
    fn parse(input: &'a Value) -> Result<Self, TaskRuntimeError> {
        let invalid = || TaskRuntimeError::Invalid("Invalid Issue comment source".into());
        let kind = input["kind"]
            .as_str()
            .filter(|kind| matches!(*kind, "project" | "issue"))
            .ok_or_else(invalid)?;
        let id = input["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(invalid)?;
        let after = match input.get("after") {
            Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_i64()
                    .filter(|after| *after >= 0)
                    .ok_or_else(invalid)?,
            ),
            None => return Err(invalid()),
        };
        let since = input
            .get("since")
            .filter(|value| !value.is_null())
            .map(|value| {
                let time = value.as_str().ok_or_else(invalid)?;
                DateTime::parse_from_rfc3339(time)
                    .map(|time| time.with_timezone(&Utc).to_rfc3339())
                    .map_err(|_| invalid())
            })
            .transpose()?;
        Ok(Self {
            kind,
            id,
            after,
            since,
        })
    }

    fn source_status(
        &self,
        connection: &Connection,
        user: i64,
    ) -> rusqlite::Result<Option<(Option<String>, Value)>> {
        // Local project records are device-owned. The Executor verifies the
        // connected account and role before requesting this local feed.
        if self.kind == "project" {
            return connection
                .query_row(
                    "SELECT 1 FROM loop_items p WHERE p.resource_type='project' AND p.id=?1
                    AND p.deleted_at IS NULL
                    AND COALESCE(json_extract(p.metadata,'$.task_provider'),'local')='local'",
                    [self.id],
                    |_| Ok((None, Value::Null)),
                )
                .optional();
        }
        let query = "SELECT i.status,i.cloud_project_id,i.assignee_user_id,
                    json_extract(i.metadata,'$.status_history'),
                    EXISTS(SELECT 1 FROM loop_items participant
                        WHERE participant.resource_type='collaborator'
                        AND participant.loop_item_id=i.id AND participant.deleted_at IS NULL
                        AND participant.user_id IN (0,?2)),
                    COALESCE(p.status='active',false)
                FROM loop_items i JOIN loop_items p ON p.id=i.cloud_project_id
                WHERE i.id=?1 AND i.resource_type='task' AND i.deleted_at IS NULL
                AND p.resource_type='project' AND p.deleted_at IS NULL
                AND COALESCE(json_extract(p.metadata,'$.task_provider'),'local')='local'";
        connection
            .query_row(query, params![self.id, user], |row| {
                let status = row.get::<_, Option<String>>(0)?;
                let assignee = row.get::<_, Option<i64>>(2)?;
                let following = if assignee == Some(user) && row.get::<_, bool>(5)? {
                    let history = row
                        .get::<_, Option<String>>(3)?
                        .and_then(|history| serde_json::from_str::<Value>(&history).ok())
                        .unwrap_or(Value::Null);
                    json!({"projectId":row.get::<_, Option<String>>(1)?,
                        "projectVisible":true,"isParticipant":row.get::<_, bool>(4)?,
                        "terminalAt":following_transition_at(&history,true),
                        "reopenedAt":following_transition_at(&history,false)})
                } else {
                    Value::Null
                };
                Ok((status, following))
            })
            .optional()
    }

    fn page(
        &self,
        connection: &Connection,
        user: i64,
        limit: usize,
    ) -> Result<Value, TaskRuntimeError> {
        let Some((issue_status, following)) = self.source_status(connection, user)? else {
            return Ok(json!({"kind":self.kind,"id":self.id,"events":[],
                "cursor":self.after.unwrap_or_default(),"hasMore":false,
                "error":"source_removed","unavailable":true}));
        };
        let scope = if self.kind == "project" {
            "json_extract(e.metadata,'$.projectId')"
        } else {
            "json_extract(e.metadata,'$.issueId')"
        };
        let checkpoint = scope_checkpoint(self.kind, self.id);
        let (newest, metadata): (i64, Option<String>) = connection.query_row(
            &format!("SELECT COALESCE(MAX(e.sort_order),0),
                        (SELECT metadata FROM loop_items WHERE id=?2 AND resource_type='stand_in_comment_stream')
                      FROM loop_items e WHERE {EVENTS} AND {scope}=?1"),
            params![self.id,checkpoint], |row| Ok((row.get(0)?,row.get(1)?)),
        )?;
        let metadata = metadata.and_then(|data| serde_json::from_str::<Value>(&data).ok());
        let gap = metadata.as_ref().map(|metadata| &metadata["retentionGap"]);
        let through = gap
            .and_then(|gap| gap["throughCursor"].as_i64())
            .unwrap_or(0);
        let newest = newest.max(through);
        let gap = gap.filter(|gap| {
            self.after.is_some_and(|after| after < through)
                || self.since.as_ref().is_some_and(|since| {
                    let since = DateTime::parse_from_rfc3339(since).ok();
                    let expired = gap["throughCreatedAt"]
                        .as_str()
                        .and_then(|date| DateTime::parse_from_rfc3339(date).ok());
                    since
                        .zip(expired)
                        .is_some_and(|(since, expired)| since <= expired)
                })
        });
        let Some(after) = self.after else {
            let cursor = if let Some(since) = &self.since {
                let first: Option<i64> = connection.query_row(
                    &format!("SELECT MIN(e.sort_order) FROM loop_items e WHERE {EVENTS} AND {scope}=?1 AND e.created_at>=?2"),
                    params![self.id,since], |row| row.get(0),
                )?;
                first.map_or(newest, |sequence| sequence - 1)
            } else {
                newest
            };
            let mut page = json!({"kind": self.kind,"id":self.id,"events":[],"cursor":cursor,"hasMore":false,"issueStatus":issue_status});
            if self.kind == "issue" {
                page["following"] = following;
            }
            if let Some(gap) = gap {
                page["retentionGap"] = gap.clone();
            }
            return Ok(page);
        };
        // A published comment can briefly revert to pending/streaming during
        // execution recovery. Hold the feed cursor before it so later comments
        // cannot advance past it before it completes again.
        let blocked_at: Option<i64> = connection.query_row(
            &format!(
                "SELECT MIN(e.sort_order)
                 FROM loop_items e
                 JOIN loop_item_comments c ON c.message_id=json_extract(e.metadata,'$.commentId')
                    AND c.project_id=json_extract(e.metadata,'$.projectId') AND c.task_id=json_extract(e.metadata,'$.issueId')
                    AND c.deleted_at IS NULL AND c.status IN ('pending','streaming')
                 JOIN loop_items i ON i.id=c.task_id AND i.cloud_project_id=c.project_id
                    AND i.resource_type='task' AND i.deleted_at IS NULL
                 WHERE {EVENTS} AND {scope}=?1 AND e.sort_order>?2"
            ),
            params![self.id, after],
            |row| row.get(0),
        )?;
        let upper_exclusive = blocked_at.unwrap_or(i64::MAX);
        let effective_newest = blocked_at.map_or(newest, |seq| newest.min(seq - 1));
        let mut statement = connection.prepare(&format!(
            "SELECT c.id,c.message_id,c.client_message_id,c.project_id,c.task_id,
                c.sender_type,c.sender_id,c.sender_name,c.message_type,c.content,
                c.metadata,c.trigger_message_id,c.reply_to_message_id,c.thread_root_message_id,
                c.status,c.sequence_number,c.created_at,c.updated_at,e.sort_order,
                parent.sender_type,parent.sender_id,parent.metadata,e.created_at,json_extract(e.metadata,'$.automationDepth'),
                i.status,COALESCE(json_extract(i.metadata,'$.tags'),'[]'),i.assignee_user_id,
                EXISTS(SELECT 1 FROM loop_items participant WHERE participant.loop_item_id=i.id
                     AND participant.resource_type='collaborator' AND participant.deleted_at IS NULL
                     AND participant.user_id IN (0,?4))
             FROM loop_items e
             JOIN loop_item_comments c ON c.message_id=json_extract(e.metadata,'$.commentId')
                AND c.project_id=json_extract(e.metadata,'$.projectId') AND c.task_id=json_extract(e.metadata,'$.issueId')
                AND c.deleted_at IS NULL AND c.status='completed'
             JOIN loop_items i ON i.id=c.task_id AND i.cloud_project_id=c.project_id
                AND i.resource_type='task' AND i.deleted_at IS NULL
             LEFT JOIN loop_item_comments parent ON parent.message_id=c.reply_to_message_id
                AND parent.project_id=c.project_id AND parent.task_id=c.task_id
                AND parent.deleted_at IS NULL
             WHERE {EVENTS} AND {scope}=?1 AND e.sort_order>?2 AND e.sort_order<?5
             ORDER BY e.sort_order LIMIT ?3"
        ))?;
        let mut events = statement.query_map(params![self.id, after, limit as i64+1,user, upper_exclusive], |row| {
            let comment = map_comment(row)?;
            let sequence: i64 = row.get(18)?;
            let parent_type: Option<String> = row.get(19)?;
            let parent_sender: Option<String> = row.get(20)?;
            let parent_metadata: Option<String> = row.get(21)?;
            let published_at: String = row.get(22)?;
            let automation_depth: i64 = row.get(23)?;
            let issue_status: Option<String> = row.get(24)?;
            let issue_tags = serde_json::from_str::<Value>(&row.get::<_,String>(25)?).unwrap_or_default();
            let assignee_user_id: Option<i64> = row.get(26)?;
            let is_participant: bool = row.get(27)?;
            let mentions = comment.metadata["mentions"].as_array().cloned().unwrap_or_default();
            let stand_in = stand_in_origin(&comment.sender_type,&comment.sender_id,&comment.metadata,user);
            let reply_to_stand_in = if mentions.is_empty() {
                parent_metadata.as_deref().and_then(|metadata| serde_json::from_str(metadata).ok())
                    .and_then(|metadata| stand_in_origin(parent_type.as_deref()?,parent_sender.as_deref()?,&metadata,user))
            } else {
                None
            };
            // MCP comments without a stand-in role are still generated by an execution.
            let mcp_system = comment.sender_type == "system" && comment.metadata["activity_type"] == "mcp_comment";
            let unverified = comment.sender_type == "user"
                && !comment.metadata["assistant_source"].is_null()
                && comment.metadata["assistant_publication"]["verified"] != true;
            let (generation, publication) = if mcp_system {
                ("ai", "ai")
            } else if unverified {
                ("system", "system")
            } else {
                (comment.generation_source.as_str(), comment.publication_source.as_str())
            };
            Ok(json!({"sequence":sequence,"projectStore":"local","projectId":comment.project_id,
                "issueId":comment.task_id,"issueStatus":issue_status,"issueTags":issue_tags.as_array().cloned().unwrap_or_default(),
                "assigneeUserId":assignee_user_id,"isParticipant":is_participant,"commentId":comment.message_id,"replyToCommentId":comment.reply_to_message_id,
                "generationSource":generation,"publicationSource":publication,"automationDepth":automation_depth,
                "actorUserId":comment.actor_user_id,"mentions":mentions,"standIn":stand_in,
                "replyToStandIn":reply_to_stand_in,"createdAt":published_at,"commentCreatedAt":comment.created_at,"body":comment.content}))
        })?.collect::<Result<Vec<_>,_>>()?;
        let has_more = events.len() > limit;
        events.truncate(limit);
        // Advance past deleted or otherwise invisible events only after consuming
        // every visible event in this same snapshot.
        let cursor = if has_more {
            events
                .last()
                .and_then(|event| event["sequence"].as_i64())
                .unwrap_or(after)
        } else {
            effective_newest.max(after)
        };
        let mut page = json!({"kind":self.kind,"id":self.id,"events":events,"cursor":cursor,"hasMore":has_more,"issueStatus":issue_status});
        if self.kind == "issue" {
            page["following"] = following;
        }
        if let Some(gap) = gap {
            page["retentionGap"] = gap.clone();
        }
        Ok(page)
    }
}

fn following_transition_at(history: &Value, terminal: bool) -> Value {
    let is_terminal = |status: &Value| matches!(status.as_str(), Some("completed" | "cancelled"));
    history
        .as_array()
        .and_then(|entries| {
            entries.iter().rev().find(|entry| {
                if terminal {
                    is_terminal(&entry["to_status"])
                } else {
                    is_terminal(&entry["from_status"])
                        && entry["to_status"].is_string()
                        && !is_terminal(&entry["to_status"])
                }
            })
        })
        .map(|entry| entry["at"].clone())
        .unwrap_or(Value::Null)
}

fn stand_in_origin(
    sender_type: &str,
    sender_id: &str,
    metadata: &Value,
    user: i64,
) -> Option<Value> {
    let identity = &metadata["stand_in"];
    let owner = identity["user_id"].as_i64()?;
    let role = identity["role_id"]
        .as_str()
        .filter(|role| !role.is_empty())?;
    if sender_type != "agent" || sender_id != format!("stand-in:{owner}:{role}") {
        return None;
    }
    let mut result = json!({"userId":owner,"roleId":role});
    if user == owner {
        for (field, stored) in [("taskId", "task_id"), ("deviceId", "device_id")] {
            if let Some(value) = metadata["stand_in_origin"][stored].as_str() {
                result[field] = json!(value);
            }
        }
    }
    Some(result)
}

impl LocalTaskStore {
    pub fn stand_in_issue_comment_events(
        &self,
        user: i64,
        sources: &[Value],
        limit: usize,
    ) -> Result<Value, TaskRuntimeError> {
        if user < 0 || !(1..=500).contains(&limit) || sources.len() > 100 {
            return Err(TaskRuntimeError::Invalid(
                "Invalid Issue comment query".into(),
            ));
        }
        let mut connection = self.connection()?;
        let snapshot = connection.transaction()?;
        let sources = sources
            .iter()
            .map(FeedSource::parse)
            .map(|source| source?.page(&snapshot, user, limit))
            .collect::<Result<Vec<_>, _>>()?;
        snapshot.commit()?;
        Ok(json!({"sources":sources}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_comment_prefix_preserves_scope_cursor_depth_and_publication_identity() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comments.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(serde_json::from_value(json!({"name":"Retention"})).unwrap())
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Issue"})).unwrap(),
            )
            .unwrap();
        let other = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Other"})).unwrap(),
            )
            .unwrap();
        let input = LocalCommentCreate {
            project_id: project.id.clone(),
            task_id: issue.id.clone(),
            client_message_id: None,
            sender_type: "user".into(),
            sender_id: "7".into(),
            sender_name: "Human".into(),
            content: "Comment".into(),
            metadata: json!({}),
            reply_to_message_id: None,
        };
        let origin = json!({"user_id":7,"role_id":"role","device_id":"mac","task_id":"task"});
        let first = store
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        let second = store
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        let at = Utc::now();
        let old = (at - chrono::Duration::days(31)).to_rfc3339();
        let connection = Connection::open(&path).unwrap();
        connection
            .execute(
                "UPDATE loop_items SET created_at=?1 WHERE id=?2",
                params![old, format!("{EVENT_PREFIX}{}", first.message_id)],
            )
            .unwrap();
        assert_eq!(prune_expired_prefix(&connection, at).unwrap(), 1);
        let query = |id: &str, after| json!({"kind":"issue","id":id,"after":after});
        let feed = |sources: &[Value]| store.stand_in_issue_comment_events(7, sources, 10).unwrap();
        let page = feed(&[query(&issue.id, json!(0)), query(&other.id, json!(0))]);
        let gap = page["sources"][0]["retentionGap"].clone();
        assert_eq!(gap["throughCursor"], 1);
        assert_eq!(gap["throughCreatedAt"], old);
        assert_eq!(
            page["sources"][0]["events"][0]["commentId"],
            second.message_id
        );
        assert_eq!(page["sources"][0]["cursor"], 2);
        assert!(page["sources"][1].get("retentionGap").is_none());
        let project_page = feed(&[json!({"kind":"project","id":project.id,"after":0})]);
        assert_eq!(project_page["sources"][0]["retentionGap"], gap);
        assert!(feed(&[query(&issue.id, json!(1))])["sources"][0]
            .get("retentionGap")
            .is_none());
        let activation = feed(&[json!({"kind":"issue","id":issue.id,"after":null,"since":old})]);
        assert_eq!(activation["sources"][0]["retentionGap"], gap);
        assert_eq!(activation["sources"][0]["cursor"], 1);
        assert!(feed(&[query(&issue.id, Value::Null)])["sources"][0]
            .get("retentionGap")
            .is_none());
        connection
            .execute(
                "UPDATE loop_items SET created_at=?1 WHERE id=?2",
                params![old, format!("{EVENT_PREFIX}{}", second.message_id)],
            )
            .unwrap();
        assert_eq!(prune_expired_prefix(&connection, at).unwrap(), 1);
        let empty = feed(&[query(&issue.id, json!(0))]);
        assert_eq!(empty["sources"][0]["retentionGap"]["throughCursor"], 2);
        assert_eq!(empty["sources"][0]["cursor"], 2);
        assert_eq!(empty["sources"][0]["events"], json!([]));
        connection
            .execute(
                "UPDATE loop_item_comments SET status='streaming' WHERE message_id=?1",
                [&first.message_id],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE loop_item_comments SET status='completed' WHERE message_id=?1",
                [&first.message_id],
            )
            .unwrap();
        assert_eq!(
            feed(&[query(&issue.id, json!(2))])["sources"][0]["events"],
            json!([])
        );
        let third = store
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        let resumed = feed(&[query(&issue.id, json!(2))]);
        assert_eq!(resumed["sources"][0]["cursor"], 3);
        assert_eq!(
            resumed["sources"][0]["events"][0]["commentId"],
            third.message_id
        );
        assert_eq!(resumed["sources"][0]["events"][0]["automationDepth"], 3);
        let preserved: i64 = connection
            .query_row(
                "SELECT count(*) FROM loop_item_comments WHERE task_id=?1",
                [&issue.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preserved, 3);
    }

    #[test]
    fn completed_publications_are_ordered_and_replay_safe() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comments.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(serde_json::from_value(json!({"name":"Project"})).unwrap())
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(
                    json!({"title":"Issue","tags":["review"],"assignee_user_id":7}),
                )
                .unwrap(),
            )
            .unwrap();
        store.connection().unwrap().execute(
            "INSERT INTO loop_items(id,resource_type,loop_item_id,user_id,created_at,updated_at)
             VALUES('participation','collaborator',?1,7,?2,?2)",params![issue.id,now()],
        ).unwrap();
        let other = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Other"})).unwrap(),
            )
            .unwrap();
        assert!(store
            .is_participating_issue(&project.id, &issue.id, &[0, 7])
            .unwrap());
        assert!(!store
            .is_participating_issue(&project.id, &other.id, &[0, 7])
            .unwrap());
        assert!(!store
            .is_participating_issue(&project.id, &issue.id, &[8])
            .unwrap());
        assert!(!store
            .is_participating_issue("unrelated", &issue.id, &[0, 7])
            .unwrap());
        let create = |body: &str| LocalCommentCreate {
            project_id: project.id.clone(),
            task_id: issue.id.clone(),
            client_message_id: None,
            sender_type: "user".into(),
            sender_id: "7".into(),
            sender_name: "Human".into(),
            content: body.into(),
            metadata: json!({}),
            reply_to_message_id: None,
        };
        let initial = store.create_comment(&create("Historical")).unwrap();
        let boundary = now();
        let sources = [
            json!({"kind":"project","id":project.id,"after":null}),
            json!({"kind":"issue","id":issue.id,"after":null}),
        ];
        let baseline = store
            .stand_in_issue_comment_events(7, &sources, 10)
            .unwrap();
        let first_cursor = baseline["sources"][0]["cursor"].as_i64().unwrap();
        assert_eq!(baseline["sources"][1]["cursor"], first_cursor);
        assert_eq!(baseline["sources"][0]["events"], json!([]));
        assert_eq!(store.list_tasks(&project.id).unwrap().len(), 2);
        let agent = store
            .create_chat_agent(
                &project.id,
                serde_json::from_value(json!({"name":"Robot"})).unwrap(),
            )
            .unwrap();
        let streaming = store
            .start_runtime_comment(&LocalRuntimeCommentStart {
                project_id: &project.id,
                task_id: &issue.id,
                agent_id: &agent.id,
                trigger_message_id: &initial.message_id,
                runtime_device_id: "device",
                runtime_task_id: "robot-turn",
                prompt: None,
                model: None,
            })
            .unwrap();
        let feedback = store.create_comment(&create("Human update")).unwrap();
        let mut cross_issue = create("Wrong thread");
        cross_issue.task_id = other.id;
        cross_issue.reply_to_message_id = Some(initial.message_id.clone());
        assert!(store.create_comment(&cross_issue).is_err());
        cross_issue.reply_to_message_id = None;
        let other_feedback = store.create_comment(&cross_issue).unwrap();
        let project_page = store
            .stand_in_issue_comment_events(
                7,
                &[json!({"kind":"project","id":project.id,"after":first_cursor})],
                10,
            )
            .unwrap();
        let project_events = project_page["sources"][0]["events"].as_array().unwrap();
        assert_eq!(project_events.len(), 2);
        assert_eq!(project_events[0]["commentId"], feedback.message_id);
        assert_eq!(project_events[1]["commentId"], other_feedback.message_id);
        assert!(
            project_events[0]["sequence"].as_i64().unwrap()
                < project_events[1]["sequence"].as_i64().unwrap()
        );
        let query = |after| json!({"kind":"issue","id":issue.id,"after":after});
        let page = store
            .stand_in_issue_comment_events(7, &[query(first_cursor)], 1)
            .unwrap();
        let first = &page["sources"][0];
        assert_eq!(first["events"][0]["commentId"], feedback.message_id);
        assert_eq!(first["events"][0]["automationDepth"], 0);
        assert_eq!(first["events"][0]["issueStatus"], "in_progress");
        assert_eq!(first["events"][0]["issueTags"], json!(["review"]));
        assert_eq!(first["events"][0]["assigneeUserId"], 7);
        assert_eq!(first["events"][0]["isParticipant"], true);
        assert_eq!(
            store
                .stand_in_issue_comment_events(8, &[query(first_cursor)], 10)
                .unwrap()["sources"][0]["events"][0]["isParticipant"],
            false
        );
        assert_eq!(first["hasMore"], false);
        store
            .finish_runtime_comment("robot-turn", "completed", "Robot result")
            .unwrap();
        let reopened = LocalTaskStore::open(&path).unwrap();
        let page = reopened
            .stand_in_issue_comment_events(7, &[query(first["cursor"].as_i64().unwrap())], 1)
            .unwrap();
        let next = &page["sources"][0];
        assert_eq!(next["events"][0]["commentId"], streaming.message_id);
        assert_eq!(next["events"][0]["body"], "Robot result");
        assert_eq!(next["events"][0]["generationSource"], "ai");
        assert_eq!(next["events"][0]["automationDepth"], 1);
        assert!(next["cursor"].as_i64().unwrap() > first["cursor"].as_i64().unwrap());
        let late_baseline = reopened
            .stand_in_issue_comment_events(
                7,
                &[json!({"kind":"project","id":project.id,"after":null,"since":boundary})],
                10,
            )
            .unwrap();
        assert_eq!(late_baseline["sources"][0]["cursor"], first_cursor);
        let no_replay = reopened
            .stand_in_issue_comment_events(7, &[query(next["cursor"].as_i64().unwrap())], 10)
            .unwrap();
        assert_eq!(no_replay["sources"][0]["events"], json!([]));
        // Distinct logical conversations and roles share one autonomous chain
        // until a genuine human publication intervenes.
        for role in ["first", "second", "third", "fourth"] {
            reopened
                .create_mcp_comment(
                    &create("Automated feedback"),
                    None,
                    Some(&json!({
                        "user_id":7,"role_id":role,"device_id":"device","task_id":role,
                    })),
                )
                .unwrap();
        }
        let mut forwarded = create("Unverified forwarded draft");
        forwarded.metadata["assistant_source"] = json!({"taskId":"older-client"});
        reopened.create_comment(&forwarded).unwrap();
        forwarded.metadata["assistant_source"]["deviceId"] = json!("older-device");
        reopened.create_comment(&forwarded).unwrap();
        reopened.create_comment(&create("Human feedback")).unwrap();
        let page = reopened
            .stand_in_issue_comment_events(7, &[query(next["cursor"].as_i64().unwrap())], 10)
            .unwrap();
        let depths = page["sources"][0]["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["automationDepth"].as_i64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(depths, vec![2, 3, 4, 4, 4, 4, 0]);
        assert_eq!(
            page["sources"][0]["events"][4]["generationSource"],
            "system"
        );
        assert_eq!(
            page["sources"][0]["events"][5]["generationSource"],
            "system"
        );
        let current = reopened.get_task(&project.id, &issue.id).unwrap();
        reopened
            .update_task(
                &project.id,
                &issue.id,
                TaskUpdate {
                    version: current.version,
                    status: Some("completed".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let current_cursor = page["sources"][0]["cursor"].as_i64().unwrap();
        let idle = reopened
            .stand_in_issue_comment_events(7, &[query(current_cursor)], 10)
            .unwrap();
        assert_eq!(idle["sources"][0]["events"], json!([]));
        assert_eq!(idle["sources"][0]["cursor"], current_cursor);
        assert_eq!(idle["sources"][0]["issueStatus"], "completed");
        let completed = reopened.get_task(&project.id, &issue.id).unwrap();
        let terminal_at = completed.metadata["status_history"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["at"]
            .clone();
        assert_eq!(idle["sources"][0]["following"]["terminalAt"], terminal_at);
        assert_eq!(idle["sources"][0]["following"]["isParticipant"], true);
        assert!(reopened
            .stand_in_issue_comment_events(8, &[query(current_cursor)], 10)
            .unwrap()["sources"][0]["following"]
            .is_null());
        reopened
            .update_task(
                &project.id,
                &issue.id,
                TaskUpdate {
                    version: completed.version,
                    status: Some("in_progress".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let opened = reopened.get_task(&project.id, &issue.id).unwrap();
        let reopened_at = opened.metadata["status_history"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["at"]
            .clone();
        let feedback = reopened
            .create_comment(&create("Feedback after reopening"))
            .unwrap();
        let baseline = reopened
            .stand_in_issue_comment_events(
                7,
                &[json!({"kind":"issue","id":issue.id,"after":null,"since":reopened_at})],
                10,
            )
            .unwrap();
        assert_eq!(
            baseline["sources"][0]["following"]["terminalAt"],
            terminal_at
        );
        assert_eq!(
            baseline["sources"][0]["following"]["reopenedAt"],
            reopened_at
        );
        let page = reopened
            .stand_in_issue_comment_events(
                7,
                &[query(baseline["sources"][0]["cursor"].as_i64().unwrap())],
                10,
            )
            .unwrap();
        assert_eq!(
            page["sources"][0]["events"][0]["commentId"],
            feedback.message_id
        );
    }

    #[test]
    fn migrates_legacy_comment_events_without_reusing_cursors() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comments.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let project = store
            .create_project(serde_json::from_value(json!({"name":"Project"})).unwrap())
            .unwrap();
        let issue = store
            .create_task(
                &project.id,
                serde_json::from_value(json!({"title":"Issue"})).unwrap(),
            )
            .unwrap();
        let input = serde_json::from_value(json!({
            "project_id":project.id,"task_id":issue.id,"sender_type":"user",
            "sender_id":"7","sender_name":"Human","content":"Original feedback","metadata":{}
        }))
        .unwrap();
        let origin = json!({"user_id":7,"role_id":"role","device_id":"device","task_id":"task"});
        let legacy = store
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        {
            let connection = store.connection().unwrap();
            // Establish the intermediate development layout, including a deleted
            // final event whose allocated cursor still has to be respected.
            connection.execute_batch(
                "DROP TRIGGER local_issue_comment_published;
                 DROP TRIGGER local_issue_comment_completed;
                 CREATE TABLE local_issue_comment_events (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    comment_id TEXT NOT NULL UNIQUE,
                    project_id TEXT NOT NULL,
                    issue_id TEXT NOT NULL,
                    published_at TEXT NOT NULL,
                    automation_depth INTEGER NOT NULL
                 );
                 CREATE TRIGGER local_issue_comment_published AFTER INSERT ON loop_item_comments
                 BEGIN INSERT INTO local_issue_comment_events(comment_id,project_id,issue_id,published_at,automation_depth)
                    VALUES(NEW.message_id,NEW.project_id,NEW.task_id,NEW.updated_at,0); END;
                 CREATE TRIGGER local_issue_comment_completed AFTER UPDATE OF status ON loop_item_comments
                 BEGIN SELECT 1 FROM local_issue_comment_events; END;",
            ).unwrap();
            connection.execute(
                "INSERT INTO local_issue_comment_events(sequence,comment_id,project_id,issue_id,published_at,automation_depth)
                 VALUES(41,?1,?2,?3,?4,1),(50,'deleted-tail',?2,?3,?4,1)",
                params![legacy.message_id, project.id, issue.id, legacy.updated_at],
            ).unwrap();
            connection
                .execute(
                    "DELETE FROM local_issue_comment_events WHERE sequence=50",
                    [],
                )
                .unwrap();
            connection
                .execute("DELETE FROM loop_items WHERE id=?1", [STREAM])
                .unwrap();
            connection
                .execute_batch(
                    "CREATE TRIGGER reject_comment_migration BEFORE INSERT ON loop_items
                WHEN NEW.resource_type='stand_in_comment_event'
                BEGIN SELECT RAISE(ABORT,'injected migration failure'); END;",
                )
                .unwrap();
        }
        drop(store);
        assert!(LocalTaskStore::open(&path).is_err());
        {
            let connection = Connection::open(&path).unwrap();
            let retained: i64 = connection
                .query_row(
                    "SELECT count(*) FROM local_issue_comment_events",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let restored_triggers: i64 = connection
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='trigger'
                 AND name IN ('local_issue_comment_published','local_issue_comment_completed')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(retained, 1);
            assert_eq!(restored_triggers, 2);
            connection
                .execute_batch("DROP TRIGGER reject_comment_migration;")
                .unwrap();
        }
        let reopened = LocalTaskStore::open(&path).unwrap();
        assert!(schema_is_current(&reopened.connection().unwrap()).unwrap());
        let query = |after| json!({"kind":"issue","id":issue.id,"after":after});
        let migrated = reopened
            .stand_in_issue_comment_events(7, &[query(0)], 10)
            .unwrap();
        assert_eq!(migrated["sources"][0]["cursor"], 41);
        let event = &migrated["sources"][0]["events"][0];
        assert_eq!(event["commentId"], legacy.message_id);
        assert_eq!(event["createdAt"], legacy.updated_at);
        assert_eq!(event["automationDepth"], 1);
        // A new publication must advance beyond the old stream's high-water
        // mark even if a prior cursor refers to a deleted publication.
        let next = reopened
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        let next_page = reopened
            .stand_in_issue_comment_events(7, &[query(50)], 10)
            .unwrap();
        assert_eq!(next_page["sources"][0]["cursor"], 51);
        assert_eq!(
            next_page["sources"][0]["events"][0]["commentId"],
            next.message_id
        );
        assert_eq!(next_page["sources"][0]["events"][0]["automationDepth"], 2);
        {
            let connection = reopened.connection().unwrap();
            connection
                .execute(
                    "UPDATE loop_item_comments SET status='streaming' WHERE message_id=?1",
                    [&legacy.message_id],
                )
                .unwrap();
            connection
                .execute(
                    "UPDATE loop_item_comments SET status='completed' WHERE message_id=?1",
                    [&legacy.message_id],
                )
                .unwrap();
        }
        let final_comment = reopened
            .create_mcp_comment(&input, None, Some(&origin))
            .unwrap();
        let final_page = reopened
            .stand_in_issue_comment_events(7, &[query(51)], 10)
            .unwrap();
        assert_eq!(final_page["sources"][0]["cursor"], 52);
        assert_eq!(
            final_page["sources"][0]["events"][0]["commentId"],
            final_comment.message_id
        );
        assert_eq!(final_page["sources"][0]["events"][0]["automationDepth"], 3);
    }
}
