//! Commit-ordered comment streams. One stream belongs to an Issue and another
//! to its project; independent Issues never share a project stream.

use std::collections::{BTreeMap, BTreeSet};

use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_project_coordination::loop_tasks::{
    issue_invitation::{
        ACTIVE_ASSIGNED_ISSUES_SQL, PARTICIPATING_ISSUES_SQL, collaborator_exists,
        invited_issue_ids_on,
    },
    loop_repository::related_item_predicate_sql,
};
use wegent_project_coordination::project_chat_message::{
    MESSAGE_COLUMNS, MessageRow, automation_depth_source, database_timestamp, message_view,
    private_execution_message, runtime_source, utc_isoformat,
};
use wegent_project_coordination::project_store::{DATABASE_NOW_SQL, UNSET};

use crate::sql_support::StatementArg;

const MAX_SOURCES: usize = 100;
const MAX_LIMIT: usize = 100;

pub(crate) mod retention;

pub(crate) fn stream_id(kind: &str, id: &str) -> String {
    crate::hex_sha256(format!("stand-in-comment-stream:{kind}:{id}").as_bytes())
}

pub(crate) fn event_id(stream: &str, comment: &str) -> String {
    crate::hex_sha256(format!("stand-in-comment-event:{stream}:{comment}").as_bytes())
}

/// The caller has locked the owning native Issue and inserted a new comment.
/// The canonical message insert and source delivery dedupe precede this hook.
/// Keep Issue -> Issue stream -> Project stream ordering across all writers.
/// Under InnoDB a later writer cannot publish a larger cursor before this
/// transaction commits. Python uses the same identities and ordering.
/// Internal rows carry the shared unset-date sentinel for legacy NOT NULL
/// schemas without an additional schema inspection per comment.
pub(crate) async fn enqueue_comment_on(
    tx: &mut impl MysqlTransaction,
    project: &str,
    issue: &str,
    comment: &str,
    sender_type: &str,
    metadata: &Value,
) -> MysqlResult<()> {
    let issue_stream = stream_id("issue", issue);
    let source = automation_depth_source(sender_type, metadata);
    tx.execute(
        format!("INSERT INTO loop_items(id,resource_type,description,metadata,next_item_number,created_at,updated_at,due_at,deleted_at)
         VALUES (?,'stand_in_comment_stream','',JSON_OBJECT('automationDepth',?),2,{DATABASE_NOW_SQL},{DATABASE_NOW_SQL},'{UNSET}','{UNSET}')
         ON DUPLICATE KEY UPDATE next_item_number=next_item_number+1,
         metadata=JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.automationDepth',
            CASE ? WHEN 'human' THEN 0 WHEN 'ai' THEN
            LEAST(4,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.automationDepth')) AS SIGNED),0)+1)
            ELSE COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.automationDepth')) AS SIGNED),0) END)"),
        (issue_stream.as_str(), i64::from(source == "ai"), source),
    ).await?;
    let project_stream = if project.is_empty() {
        None
    } else {
        let stream = stream_id("project", project);
        tx.execute(
            format!("INSERT INTO loop_items(id,resource_type,description,metadata,next_item_number,created_at,updated_at,due_at,deleted_at)
             VALUES (?,'stand_in_comment_stream','',JSON_OBJECT(),2,{DATABASE_NOW_SQL},{DATABASE_NOW_SQL},'{UNSET}','{UNSET}')
             ON DUPLICATE KEY UPDATE next_item_number=next_item_number+1"), (stream.as_str(),),
        ).await?;
        Some(stream)
    };
    // Independent Issues use the same ID twice in the IN predicate, so they
    // publish exactly one event. INSERT SELECT reads the stream rows already
    // locked by our writes (current reads, even with an older RR snapshot).
    let other_stream = project_stream.as_deref().unwrap_or(&issue_stream);
    tx.execute(
        format!("INSERT INTO loop_items(id,resource_type,parent_id,description,metadata,sort_order,created_at,updated_at,due_at,deleted_at)
         SELECT CASE WHEN s.id=i.id THEN ? ELSE ? END,'stand_in_comment_event',s.id,'',
            JSON_OBJECT('commentId',?,'automationDepth',CAST(JSON_UNQUOTE(JSON_EXTRACT(i.metadata,'$.automationDepth')) AS SIGNED)),
            s.next_item_number-1,{DATABASE_NOW_SQL},{DATABASE_NOW_SQL},'{UNSET}','{UNSET}'
         FROM loop_items s JOIN loop_items i ON i.id=? AND i.resource_type='stand_in_comment_stream'
         WHERE s.id IN (?,?) AND s.resource_type='stand_in_comment_stream'
         ON DUPLICATE KEY UPDATE id=VALUES(id)"),
        (event_id(&issue_stream, comment), event_id(other_stream, comment), comment, issue_stream.as_str(), issue_stream.as_str(), other_stream),
    ).await?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Project,
    Issue,
}

impl Kind {
    fn key(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Issue => "issue",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    kind: Kind,
    id: String,
    after: Option<i64>,
    #[serde(default)]
    since: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, rename = "commentId")]
    comment: Option<String>,
}

impl Source {
    fn stream(&self) -> String {
        stream_id(self.kind.key(), &self.id)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CommentEventRequest {
    sources: Vec<Source>,
    limit: usize,
    #[serde(default)]
    discover: Option<Discovery>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Discovery {
    scope: String,
    after: Option<String>,
}

impl CommentEventRequest {
    pub(super) fn is_empty(&self) -> bool {
        self.sources.is_empty() && self.discover.is_none()
    }

    fn page_limit(&self) -> usize {
        // Limit the aggregate retained message rows as well as each stream.
        self.limit.min(1000 / self.sources.len().max(1))
    }

    pub(super) fn valid(&self) -> bool {
        let mut unique = BTreeSet::new();
        if self.discover.as_ref().is_some_and(|discovery| {
            !self.sources.is_empty()
                || !matches!(discovery.scope.as_str(), "participating" | "following")
                || discovery
                    .after
                    .as_ref()
                    .is_some_and(|after| after.len() > 64 || after.chars().any(char::is_control))
        }) {
            return false;
        }
        self.sources.len() <= MAX_SOURCES
            && (1..=MAX_LIMIT).contains(&self.limit)
            && self.sources.iter().all(|source| {
                !source.id.is_empty()
                    && source.id.len() <= 64
                    && !source.id.chars().any(char::is_control)
                    && (source.kind != Kind::Project
                        || source
                            .id
                            .parse::<i64>()
                            .is_ok_and(|id| id > 0 && id.to_string() == source.id))
                    && source.after.is_none_or(|after| after >= 0)
                    && !(source.after.is_some() && source.since.is_some())
                    && source.comment.as_ref().is_none_or(|comment| {
                        source.kind == Kind::Issue
                            && source.after.is_none()
                            && source.since.is_none()
                            && !comment.is_empty()
                            && comment.len() <= 64
                            && !comment.chars().any(char::is_control)
                    })
                    && unique.insert((source.kind, &source.id))
            })
    }
}

#[derive(FromMysqlRow)]
struct Stream {
    id: String,
    event_cursor: i64,
}

#[derive(FromMysqlRow)]
struct StreamHead {
    id: String,
    event_cursor: i64,
    metadata: Option<Json<Value>>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RetentionGap {
    through_cursor: i64,
    through_created_at: chrono::DateTime<chrono::Utc>,
}

impl RetentionGap {
    fn affects(&self, source: &Source) -> bool {
        source.comment.is_none()
            && (source
                .after
                .is_some_and(|after| after < self.through_cursor)
                || source.since.is_some_and(|since| {
                    // Use the same inclusive boundary second as activation.
                    since.timestamp() <= self.through_created_at.timestamp()
                }))
    }
}

#[derive(FromMysqlRow)]
struct Event {
    stream: String,
    sequence: i64,
    metadata: Json<Value>,
    created_at: chrono::NaiveDateTime,
}

fn placeholders(count: usize) -> String {
    vec!["?"; count].join(",")
}

fn args<'a>(ids: impl Iterator<Item = &'a String>) -> Vec<StatementArg> {
    ids.map(|id| StatementArg::Str(id.clone())).collect()
}

#[derive(Clone, Copy)]
pub(super) enum Activation {
    Baseline,
    Replay,
}

async fn read_streams(
    tx: &mut impl MysqlExecutor,
    query: &CommentEventRequest,
    activation: Activation,
) -> MysqlResult<(
    BTreeMap<String, i64>,
    BTreeMap<String, Vec<Event>>,
    BTreeMap<String, RetentionGap>,
)> {
    let streams = query.sources.iter().map(Source::stream).collect::<Vec<_>>();
    let rows: Vec<StreamHead> = tx
        .fetch_all(
            format!(
                "SELECT id, CAST(next_item_number AS SIGNED)-1 AS event_cursor, metadata FROM loop_items
                 WHERE resource_type='stand_in_comment_stream' AND id IN ({})",
                placeholders(streams.len())
            ),
            args(streams.iter()),
        )
        .await?;
    let mut cursors = BTreeMap::new();
    let mut gaps = BTreeMap::new();
    for row in rows {
        cursors.insert(row.id.clone(), row.event_cursor);
        if let Some(gap) = row
            .metadata
            .and_then(|metadata| serde_json::from_value(metadata.0["retentionGap"].clone()).ok())
        {
            gaps.insert(row.id, gap);
        }
    }
    let mut activation_queries = Vec::new();
    let mut activation_arguments = Vec::new();
    for (source, stream) in query.sources.iter().zip(&streams) {
        if let Some(since) = source.since {
            // Timestamps have second precision in older schemas. Include
            // the whole boundary second and use the earliest relevant
            // sequence, not the greatest sequence before the timestamp.
            let timestamp = database_timestamp(since.naive_utc())
                .format("%Y-%m-%d %H:%M:%S")
                .to_string();
            activation_queries.push("SELECT ? AS id, CAST(MIN(sort_order) AS SIGNED)-1 AS event_cursor FROM loop_items
                WHERE parent_id=? AND resource_type='stand_in_comment_event' AND created_at>=? HAVING event_cursor IS NOT NULL");
            activation_arguments.extend([
                StatementArg::Str(stream.clone()),
                StatementArg::Str(stream.clone()),
                StatementArg::Str(timestamp),
            ]);
        }
    }
    let mut baselines = BTreeMap::new();
    if !activation_queries.is_empty() {
        let rows: Vec<Stream> = tx
            .fetch_all(activation_queries.join(" UNION ALL "), activation_arguments)
            .await?;
        baselines.extend(rows.into_iter().map(|row| (row.id, row.event_cursor)));
    }
    let mut selects = Vec::new();
    let mut arguments = Vec::new();
    // The heads and events share one repeatable-read snapshot. A caught-up
    // consumer has no event rows to fetch, but query_on still checks access.
    for (source, stream) in query.sources.iter().zip(streams) {
        // A migrated coordinator must consume its first page in this snapshot:
        // baseline zero is indistinguishable from a not-yet-started cursor.
        let after = match (activation, baselines.get(&stream)) {
            (Activation::Replay, Some(&cursor)) => Some(cursor),
            (Activation::Baseline, Some(&cursor)) => {
                cursors.insert(stream.clone(), cursor);
                None
            }
            (_, None) => source.after,
        };
        if let Some(comment) = &source.comment {
            selects.push("(SELECT parent_id AS stream, CAST(sort_order AS SIGNED) AS sequence, metadata, created_at FROM loop_items WHERE id=? AND resource_type='stand_in_comment_event')");
            arguments.push(StatementArg::Str(event_id(&stream, comment)));
        } else if let Some(after) =
            after.filter(|after| *after < cursors.get(&stream).copied().unwrap_or(0))
        {
            selects.push(
                "(SELECT parent_id AS stream, CAST(sort_order AS SIGNED) AS sequence, metadata, created_at
                FROM loop_items WHERE parent_id=? AND resource_type='stand_in_comment_event'
                AND sort_order>? ORDER BY sort_order LIMIT ?)",
            );
            arguments.extend([
                StatementArg::Str(stream),
                StatementArg::Int(after),
                StatementArg::Int(query.page_limit() as i64 + 1),
            ]);
        }
    }
    let mut events: BTreeMap<String, Vec<Event>> = BTreeMap::new();
    if !selects.is_empty() {
        let rows: Vec<Event> = tx.fetch_all(selects.join(" UNION ALL "), arguments).await?;
        for row in rows {
            events.entry(row.stream.clone()).or_default().push(row);
        }
        for rows in events.values_mut() {
            rows.sort_by_key(|row| row.sequence);
        }
    }
    Ok((cursors, events, gaps))
}

pub(super) async fn read_messages(
    tx: &mut impl MysqlExecutor,
    ids: &BTreeSet<String>,
) -> MysqlResult<BTreeMap<String, MessageRow>> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let rows: Vec<MessageRow> = tx.fetch_all(
        format!("SELECT {MESSAGE_COLUMNS} FROM project_chat_messages WHERE message_id IN ({})
                AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
                AND message_type='text' AND status='completed'", placeholders(ids.len())),
        args(ids.iter()),
    ).await?;
    Ok(rows
        .into_iter()
        .filter(|row| !private_execution_message(&row.message_type, &row.metadata()))
        .map(|row| (row.message_id.clone(), row))
        .collect())
}

#[derive(FromMysqlRow)]
struct Issue {
    id: String,
    project_id: Option<String>,
    security_level: Option<String>,
    status: Option<String>,
    tags: Option<Json<Value>>,
    status_history: Option<Json<Value>>,
    assignee_user_id: Option<i64>,
    assignment_id: Option<String>,
    independent_access: bool,
    related: bool,
    participant: bool,
}

async fn read_issues(
    tx: &mut impl MysqlExecutor,
    user: i32,
    ids: &BTreeSet<String>,
    exact_ids: &BTreeSet<String>,
) -> MysqlResult<Vec<Issue>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // Keep the exact same related-Issue and invitation predicates as existing reads.
    let related = related_item_predicate_sql(user);
    let invitation = collaborator_exists("loop_items.id", &user.to_string());
    // Only exact Issue consumers need the transition history. A project feed
    // can contain many other Issues in the same page.
    let status_history = if exact_ids.is_empty() {
        "NULL".to_owned()
    } else {
        format!(
            "CASE WHEN id IN ({}) THEN JSON_EXTRACT(metadata,'$.status_history') ELSE NULL END",
            placeholders(exact_ids.len())
        )
    };
    let mut arguments = args(exact_ids.iter());
    arguments.extend(args(ids.iter()));
    tx.fetch_all(
        format!("SELECT id, NULLIF(cloud_project_id,'') AS project_id,
            CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.security_level')),'null')
                AS CHAR CHARACTER SET utf8mb4) AS security_level,
            status, JSON_EXTRACT(metadata,'$.tags') AS tags, {status_history} AS status_history, assignee_user_id,
            CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.assignment_id')),'null')
                AS CHAR CHARACTER SET utf8mb4) AS assignment_id,
            {invitation} AS participant,
            COALESCE((created_by_user_id={user} OR {invitation}),false) AS independent_access,
            COALESCE(({related}),false) AS related
            FROM loop_items WHERE id IN ({}) AND resource_type='task'
            AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
            placeholders(ids.len())),
        arguments,
    ).await
}

#[derive(FromMysqlRow)]
struct Project {
    id: String,
    priority: i64,
    default_security: Option<String>,
}

async fn read_projects(
    tx: &mut impl MysqlExecutor,
    user: i32,
    ids: &BTreeSet<String>,
) -> MysqlResult<BTreeMap<String, Project>> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    // Resolve current direct, inherited and public roles using the same CP
    // permission query as the project list, in a single bounded batch.
    let numeric = ids
        .iter()
        .filter_map(|id| id.parse::<i64>().ok())
        .collect::<Vec<_>>();
    if numeric.is_empty() {
        return Ok(BTreeMap::new());
    }
    let visible =
        crate::cloud_projects::collaboration_access::access_sql_for_project_ids(user, &numeric);
    let rows: Vec<Project> = tx.fetch_all(
        format!("SELECT loop_items_id AS id, anon_1_priority AS priority,
            CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(loop_items_metadata,'$.default_issue_security')),'null')
                AS CHAR CHARACTER SET utf8mb4) AS default_security
            FROM ({visible}) AS visible WHERE loop_items_id IN ({})
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(loop_items_metadata,'$.task_provider')),'local') NOT IN ('github','gitlab','dingtalk_aitable')
            AND (loop_items_deleted_at IS NULL OR loop_items_deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))",
            placeholders(ids.len())),
        args(ids.iter()),
    ).await?;
    Ok(rows.into_iter().map(|row| (row.id.clone(), row)).collect())
}

fn can_read(
    issue: &Issue,
    projects: &BTreeMap<String, Project>,
    invited: &BTreeSet<String>,
) -> bool {
    match &issue.project_id {
        None => issue.independent_access,
        Some(id) => {
            invited.contains(&issue.id)
                || projects.get(id).is_some_and(|project| {
                    let security = match issue.security_level.as_deref() {
                        Some("open" | "related") => issue.security_level.as_deref(),
                        _ => project.default_security.as_deref(),
                    };
                    project.priority <= 1 || security != Some("related") || issue.related
                })
        }
    }
}

fn verified_stand_in_owner(row: &MessageRow, identity: &Value) -> Option<i64> {
    if row.sender_type != "agent" || !identity["role_id"].is_string() {
        return None;
    }
    identity["user_id"].as_i64().filter(|id| *id > 0)
}

fn stand_in(row: &MessageRow, viewer: i32) -> Value {
    let metadata = row.metadata();
    let identity = &metadata["stand_in"];
    let publication = &metadata["assistant_publication"];
    let automation = &metadata["automation_publication"];
    let owned_automation = row.sender_type == "user"
        && row.sender_id == viewer.to_string()
        && automation["device_owned"] == true
        && automation["owner_user_id"] == i64::from(viewer);
    if owned_automation {
        return json!({"userId":row.sender_id,"deviceId":automation["device_id"],"taskId":automation["task_id"]});
    }
    let mut result = if let Some(owner) = verified_stand_in_owner(row, identity) {
        let mut author = json!({"userId":owner.to_string()});
        if owner == i64::from(viewer) {
            author["roleId"] = identity["role_id"].clone();
        }
        author
    } else if row.sender_type == "user"
        && row.sender_id == viewer.to_string()
        && (publication["verified"] == true || publication["source_verified"] == true)
    {
        // An owner can resume an ordinary assistant publication's verified
        // source task even when it has no role metadata.
        json!({"userId":row.sender_id})
    } else {
        return Value::Null;
    };
    if result["userId"].as_str() == Some(viewer.to_string().as_str()) {
        let (device, task) = runtime_source(row);
        if !device.is_empty() && !task.is_empty() {
            result["deviceId"] = json!(device);
            result["taskId"] = json!(task);
        }
    }
    result
}

fn render_event(
    event: &Event,
    row: &MessageRow,
    issue: &Issue,
    parents: &BTreeMap<String, MessageRow>,
    viewer: i32,
) -> Value {
    let view = message_view(row);
    let metadata = &view["metadata"];
    let mentions = metadata["mentions"].as_array().cloned().unwrap_or_default();
    let reply = parents
        .get(&row.reply_to_message_id)
        .filter(|parent| parent.task_id == row.task_id && parent.project_id == row.project_id);
    // Existing explicit mentions override the implicit stand-in recipient.
    let reply_to = if mentions.is_empty() || metadata["stand_in_reply_to"].is_object() {
        reply
            .map(|parent| stand_in(parent, viewer))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let assistant = stand_in(row, viewer);
    // An authenticated assignee publication is a directed answer only for the
    // live assignment. Never use an assistant label or unverified mention.
    let assignment = issue.assignment_id.as_ref().filter(|id| {
        issue.project_id.is_none()
            && metadata["stand_in"]["assignment_id"].as_str() == Some(id.as_str())
            && verified_stand_in_owner(row, &metadata["stand_in"])
                .is_some_and(|owner| issue.assignee_user_id == Some(owner))
    });
    let tags = issue
        .tags
        .as_ref()
        .and_then(|tags| tags.0.as_array())
        .cloned()
        .unwrap_or_default();
    let actor = if row.sender_type == "user" {
        json!(row.sender_id)
    } else {
        assistant["userId"].clone()
    };
    json!({
        "sequence":event.sequence, "automationDepth":event.metadata.0["automationDepth"].as_i64().unwrap_or(4), "projectStore": if issue.project_id.is_some() {"cloud"} else {"independent"},
        "projectId":issue.project_id, "issueId":issue.id, "commentId":row.message_id,
        "issueStatus":issue.status, "issueTags":tags, "assigneeUserId":issue.assignee_user_id, "isParticipant":issue.participant,
        "answerToAssignment":assignment,
        "replyToCommentId":view["replyToMessageId"], "generationSource":view["generationSource"],
        "publicationSource":view["publicationSource"], "actorUserId":actor,
        "mentions":mentions, "standIn":assistant, "replyToStandIn":reply_to,
        "createdAt":utc_isoformat(event.created_at), "commentCreatedAt":view["createdAt"], "body":row.content,
    })
}

#[derive(FromMysqlRow)]
struct DiscoveredIssue {
    id: String,
    project_id: String,
    status_history: Option<Json<Value>>,
    participant: bool,
}

fn terminal_status(status: &Value) -> bool {
    matches!(status.as_str(), Some("completed" | "cancelled"))
}

fn following_transition_at(history: Option<&Json<Value>>, terminal: bool) -> Value {
    history
        .and_then(|history| {
            history.0.as_array()?.iter().rev().find(|entry| {
                if terminal {
                    terminal_status(&entry["to_status"])
                } else {
                    terminal_status(&entry["from_status"])
                        && entry["to_status"].is_string()
                        && !terminal_status(&entry["to_status"])
                }
            })
        })
        .map(|entry| entry["at"].clone())
        .unwrap_or(Value::Null)
}

async fn discover_issues(
    tx: &mut impl MysqlExecutor,
    user: i32,
    discovery: &Discovery,
    limit: usize,
) -> MysqlResult<Value> {
    let following = discovery.scope == "following";
    let sql = if following {
        ACTIVE_ASSIGNED_ISSUES_SQL
    } else {
        PARTICIPATING_ISSUES_SQL
    };
    let mut rows: Vec<DiscoveredIssue> = tx
        .fetch_all(
            sql,
            (
                user,
                user,
                discovery.after.as_deref().unwrap_or_default(),
                limit as i64 + 1,
            ),
        )
        .await?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let cursor = has_more
        .then(|| rows.last().map(|row| row.id.clone()))
        .flatten();
    let items = rows
        .into_iter()
        .map(|row| {
            let mut view = json!({"id":row.id,"projectId":row.project_id,"store":"cloud"});
            if following {
                view["isParticipant"] = json!(row.participant);
                view["reopenedAt"] = following_transition_at(row.status_history.as_ref(), false);
            }
            view
        })
        .collect::<Vec<_>>();
    Ok(json!({"sources":[],"items":items,"nextCursor":cursor}))
}
pub(super) async fn query_on(
    tx: &mut impl MysqlExecutor,
    user: i32,
    query: &CommentEventRequest,
) -> MysqlResult<Value> {
    if let Some(discovery) = &query.discover {
        return discover_issues(tx, user, discovery, query.limit).await;
    }
    Ok(
        query_with_messages_on(tx, user, query, Activation::Baseline)
            .await?
            .0,
    )
}

/// Only rendered events have passed stream authorization. Point refreshes must
/// still verify the project, Issue identity and visibility of each message.
pub(super) async fn query_with_messages_on(
    tx: &mut impl MysqlExecutor,
    user: i32,
    query: &CommentEventRequest,
    activation: Activation,
) -> MysqlResult<(Value, BTreeMap<String, MessageRow>)> {
    if query.sources.is_empty() {
        return Ok((json!({"sources":[]}), BTreeMap::new()));
    }
    let (cursors, mut raw_events, gaps) = read_streams(tx, query, activation).await?;
    let comment_ids = raw_events
        .values()
        .flatten()
        .filter_map(|event| event.metadata.0["commentId"].as_str().map(str::to_owned))
        .collect();
    let messages = read_messages(tx, &comment_ids).await?;
    let parent_ids = messages
        .values()
        .filter(|row| !row.reply_to_message_id.is_empty())
        .map(|row| row.reply_to_message_id.clone())
        .collect();
    let parents = read_messages(tx, &parent_ids).await?;
    let exact_issue_ids: BTreeSet<String> = query
        .sources
        .iter()
        .filter(|source| source.kind == Kind::Issue)
        .map(|source| source.id.clone())
        .collect();
    let issue_ids: BTreeSet<String> = exact_issue_ids
        .iter()
        .cloned()
        .chain(messages.values().map(|row| row.task_id.clone()))
        .collect();
    let issues = read_issues(tx, user, &issue_ids, &exact_issue_ids).await?;
    let project_ids = query
        .sources
        .iter()
        .filter(|source| source.kind == Kind::Project)
        .map(|source| source.id.clone())
        .chain(issues.iter().filter_map(|issue| issue.project_id.clone()))
        .collect();
    let projects = read_projects(tx, user, &project_ids).await?;
    let invited_ids = issues
        .iter()
        .filter(|issue| issue.project_id.is_some())
        .map(|issue| issue.id.clone())
        .collect::<Vec<_>>();
    let invited = invited_issue_ids_on(tx, user, &invited_ids).await?;
    let issues: BTreeMap<_, _> = issues
        .into_iter()
        .filter(|issue| can_read(issue, &projects, &invited))
        .map(|issue| (issue.id.clone(), issue))
        .collect();
    let mut pages = Vec::new();
    for source in &query.sources {
        let allowed = match source.kind {
            Kind::Issue => issues.contains_key(&source.id),
            Kind::Project => projects.contains_key(&source.id),
        };
        let mut rows = raw_events.remove(&source.stream()).unwrap_or_default();
        let highwater = cursors.get(&source.stream()).copied().unwrap_or(0);
        if !allowed {
            pages.push(json!({"kind":source.kind,"id":source.id,"events":[],
                "cursor":source.after.unwrap_or(0),"hasMore":false,"unavailable":true,"error":"source_removed"}));
            continue;
        }
        let has_more = rows.len() > query.page_limit();
        rows.truncate(query.page_limit());
        let cursor = if has_more {
            rows.last().map(|row| row.sequence).unwrap_or(highwater)
        } else {
            highwater.max(source.after.unwrap_or(0))
        };
        let events: Vec<_> = rows
            .iter()
            .filter_map(|event| {
                let message = messages.get(event.metadata.0["commentId"].as_str()?)?;
                let issue = issues.get(&message.task_id)?;
                // Relocation never repopulates the new project stream with old
                // messages, while an exact Issue follow keeps its original cursor.
                if message.project_id != issue.project_id.as_deref().unwrap_or_default()
                    || (source.kind == Kind::Project
                        && issue.project_id.as_deref() != Some(source.id.as_str()))
                    || (source.kind == Kind::Issue && issue.id != source.id)
                {
                    return None;
                }
                Some(render_event(event, message, issue, &parents, user))
            })
            .collect();
        let mut page = json!({"kind":source.kind,"id":source.id,"events":events,"cursor":cursor,"hasMore":has_more});
        if let Some(gap) = gaps.get(&source.stream()).filter(|gap| gap.affects(source)) {
            page["retentionGap"] = json!(gap);
        }
        if source.kind == Kind::Issue {
            let issue = &issues[&source.id];
            page["issueStatus"] = json!(issue.status);
            // The following inventory uses the same native assignment grant.
            // An Issue that is merely readable after reassignment must not
            // preserve its previous following activation.
            page["following"] = if issue.assignee_user_id == Some(i64::from(user))
                && (issue.project_id.is_none() || invited.contains(&issue.id))
            {
                json!({"projectId":issue.project_id,
                    "projectVisible":issue.project_id.as_ref().is_some_and(|id| projects.contains_key(id)),
                    "isParticipant":issue.participant,
                    "terminalAt":following_transition_at(issue.status_history.as_ref(), true),
                    "reopenedAt":following_transition_at(issue.status_history.as_ref(), false)})
            } else {
                Value::Null
            };
        }
        pages.push(page);
    }
    Ok((json!({"sources":pages}), messages))
}

#[cfg(test)]
pub(crate) async fn test_query(
    state: &crate::state::AppState,
    user: crate::auth::SessionUser,
    input: Value,
) -> Value {
    crate::stand_in_issue_events::test_poll(state, user, json!({"comments": input}))
        .await
        .unwrap()["comments"]
        .clone()
}

#[cfg(test)]
pub(crate) async fn test_prune_stream(
    state: &crate::state::AppState,
    kind: &str,
    id: &str,
    cutoff: chrono::NaiveDateTime,
) -> usize {
    retention::prune_stream(&state.mysql, &stream_id(kind, id), cutoff)
        .await
        .unwrap()
}

#[cfg(test)]
pub(crate) async fn test_scan_streams(
    state: &crate::state::AppState,
) -> BTreeMap<String, Option<chrono::NaiveDateTime>> {
    retention::test_scan(&state.mysql)
        .await
        .into_iter()
        .map(|stream| (stream.id, stream.oldest_created_at))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_source_kinds_cursors_and_unique_scopes() {
        let valid = json!({"sources":[{"kind":"issue","id":"one","after":null,"since":"2026-11-30T00:00:00Z"},{"kind":"project","id":"1","after":1}],"limit":20});
        assert!(
            serde_json::from_value::<CommentEventRequest>(valid.clone())
                .unwrap()
                .valid()
        );
        let mut duplicate = valid.clone();
        duplicate["sources"][1] = duplicate["sources"][0].clone();
        assert!(
            !serde_json::from_value::<CommentEventRequest>(duplicate)
                .unwrap()
                .valid()
        );
        let mut ambiguous = valid;
        ambiguous["sources"][0]["after"] = json!(1);
        assert!(
            !serde_json::from_value::<CommentEventRequest>(ambiguous)
                .unwrap()
                .valid()
        );
        assert_ne!(stream_id("issue", "1"), stream_id("project", "1"));
    }
}
