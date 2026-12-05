//! Account-scoped native project change pages and point refreshes.
use super::*;
use std::collections::{BTreeMap, BTreeSet};
use wegent_backend_persistence::mysql_query::MysqlQuery;
use wegent_backend_persistence::project_coordination_source::{lock_watermark, read_page};
use wegent_project_coordination::project_authority as authority;

const PAGE_SIZE: usize = 100;
pub(super) const SOURCE_PROTOCOL: &str = "cloud-native-seq";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedInput {
    generation: String,
    device_id: String,
    after: Option<i64>,
    #[serde(default)]
    refresh: Vec<SourceKey>,
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceKey {
    kind: String,
    issue_id: String,
    entity_id: String,
}

impl SourceKey {
    fn valid(&self) -> bool {
        let ids_valid = [&self.issue_id, &self.entity_id]
            .into_iter()
            .all(|id| !id.is_empty() && id.len() <= 64);
        ids_valid
            && match self.kind.as_str() {
                "issue" => self.issue_id == self.entity_id,
                "comment" | "chat_comment" => true,
                _ => false,
            }
    }
}

fn db_error(error: brz_mysql::MysqlError) -> FastApiError {
    crate::cloud_projects::internal_error(error)
}

fn denied(error: anyhow::Error) -> FastApiError {
    match error.downcast::<brz_mysql::MysqlError>() {
        Ok(error) => db_error(error),
        Err(_) => not_found(),
    }
}

pub(super) fn native(project: &store::Node) -> bool {
    matches!(
        project.metadata.0["task_provider"].as_str(),
        None | Some("" | "local")
    )
}

pub(super) async fn set_source_start(
    tx: &mut impl MysqlTransaction,
    project: &str,
    previous: &Value,
    binding: &mut Value,
) -> brz_mysql::MysqlResult<()> {
    let start = if previous["enabled"] != true {
        lock_watermark(tx, project).await?
    } else if let Some(start) = previous["sourceStartSeq"]
        .as_i64()
        .filter(|_| previous["sourceProtocol"] == SOURCE_PROTOCOL)
    {
        start
    } else {
        // The existing coordinator already owns its timestamp and pending history.
        return Ok(());
    };
    binding["sourceProtocol"] = json!(SOURCE_PROTOCOL);
    binding["sourceStartSeq"] = json!(start);
    Ok(())
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/coordinator-bindings/:group_id/source")]
async fn project_coordination_feed(
    #[inject(state)] state: &AppState,
    #[auth] actor: RuntimeAccount,
    project_id: &str,
    group_id: &str,
    body: FeedInput,
) -> Result<Value, FastApiError> {
    canonical_id(project_id)?;
    canonical_id(group_id)?;
    if body.generation.is_empty()
        || body.generation.len() > 64
        || body.device_id.is_empty()
        || body.device_id.len() > 255
        || body.after.is_some_and(|cursor| cursor < 0)
        || body.refresh.len() > PAGE_SIZE
        || body.refresh.iter().any(|key| !key.valid())
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid coordination source cursor or refresh keys",
        ));
    }
    let actor = i64::from(actor.id);
    let group = groups::authorize(&state.mysql, project_id, group_id, actor)
        .await
        .map_err(denied)?;
    state
        .mysql
        .with_transaction(async |tx| {
            Ok(read_scoped(&mut &mut *tx, actor, project_id, group_id, &group, &body).await)
        })
        .await
        .map_err(db_error)?
}

async fn read_scoped(
    query: &mut impl MysqlQuery,
    actor: i64,
    project_id: &str,
    group_id: &str,
    group: &Value,
    input: &FeedInput,
) -> Result<Value, FastApiError> {
    let project = store::get_on(query, "project", project_id)
        .await
        .map_err(db_error)?
        .filter(|row| row.status == "active" && native(row))
        .ok_or_else(not_found)?;
    let binding = &project.metadata.0[FIELD][group_id];
    let start = binding["sourceStartSeq"]
        .as_i64()
        .filter(|_| binding["sourceProtocol"] == SOURCE_PROTOCOL)
        .ok_or_else(not_found)?;
    let context = json!({"projectId":project_id,"groupId":group_id,
        "userId":actor,"deviceId":input.device_id,"generation":input.generation});
    require_execution_binding_on(
        query,
        project_id,
        actor,
        &json!({"project_coordination":context}),
    )
    .await
    .map_err(denied)?;
    let priority = authority::execution_priority_on(query, project_id, actor)
        .await
        .map_err(denied)?;
    groups::authorize_snapshot_on(query, project_id, group, actor)
        .await
        .map_err(denied)?;
    let reader = SourceReader {
        project: &project,
        actor: i32::try_from(actor).map_err(|_| not_found())?,
        priority,
    };
    let (changes, next, more) = if let Some(after) = input.after {
        reader.page(query, after.max(start)).await?
    } else {
        (Vec::new(), start, false)
    };
    let refreshed = reader.hydrate(query, &input.refresh).await?;
    Ok(json!({"changes":changes,"next":next,"more":more,"refreshed":refreshed}))
}

struct SourceReader<'a> {
    project: &'a store::Node,
    actor: i32,
    priority: i64,
}

impl SourceReader<'_> {
    async fn page(
        &self,
        query: &mut impl MysqlQuery,
        after: i64,
    ) -> Result<(Vec<Value>, i64, bool), FastApiError> {
        let page = read_page(query, &self.project.id, after)
            .await
            .map_err(db_error)?;
        let next = page.last().map_or(after, |key| key.seq);
        let more = page.len() == PAGE_SIZE;
        let (keys, sequences): (Vec<_>, Vec<_>) = page
            .into_iter()
            .filter(|change| !change.removed)
            .map(|change| {
                (
                    SourceKey {
                        kind: change.source_kind,
                        issue_id: change.issue_id,
                        entity_id: change.entity_id,
                    },
                    change.seq,
                )
            })
            .unzip();
        let changes = self
            .hydrate(query, &keys)
            .await?
            .into_iter()
            .zip(sequences)
            .filter_map(|(row, sequence)| {
                row.map(|mut row| {
                    row["sequence"] = json!(sequence);
                    row
                })
            })
            .collect();
        Ok((changes, next, more))
    }

    async fn hydrate(
        &self,
        query: &mut impl MysqlQuery,
        keys: &[SourceKey],
    ) -> Result<Vec<Option<Value>>, FastApiError> {
        let visibility =
            authority::issue_visibility_filter(self.project, self.actor, self.priority);
        let issues = issue_views(query, &self.project.id, keys, &visibility).await?;
        let legacy = comment_views(query, &self.project.id, keys, &issues, "comment").await?;
        let chat = comment_views(query, &self.project.id, keys, &issues, "chat_comment").await?;
        Ok(keys.iter().map(|key| {
            let issue = issues.get(&key.issue_id)?;
            let comment = match key.kind.as_str() {
                "issue" => &Value::Null,
                "comment" => legacy.get(&(key.issue_id.clone(),key.entity_id.clone()))?,
                "chat_comment" => chat.get(&(key.issue_id.clone(),key.entity_id.clone()))?,
                _ => return None,
            };
            Some(json!({"kind":key.kind,"entityId":key.entity_id,"issue":issue,"comment":comment}))
        }).collect())
    }
}

#[derive(FromMysqlRow)]
struct Issue {
    id: String,
    title: Option<String>,
    description: Option<String>,
    status: Option<String>,
    priority: Option<String>,
    version: Option<i64>,
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
    assignee_agent_id: Option<String>,
    assignee_user_id: Option<i64>,
    assignee_team_id: Option<i64>,
    collaboration_group: Option<Json<Value>>,
    execution_state: Option<String>,
}

async fn issue_views(
    query: &mut impl MysqlQuery,
    project: &str,
    keys: &[SourceKey],
    visibility: &str,
) -> Result<BTreeMap<String, Value>, FastApiError> {
    let ids: BTreeSet<_> = keys.iter().map(|key| key.issue_id.as_str()).collect();
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let arguments = std::iter::once(project).chain(ids).collect::<Vec<_>>();
    let rows: Vec<Issue> = query.fetch_all(
        format!("SELECT loop_items.id,title,description,status,priority,version,created_at,updated_at,
            assignee_agent_id,assignee_user_id,assignee_team_id,
            JSON_EXTRACT(metadata,'$.collaboration_group') AS collaboration_group,
            (SELECT e.status FROM loop_item_executions e WHERE e.loop_item_id=loop_items.id
              AND e.cloud_project_id=loop_items.cloud_project_id
              AND e.status IN ('pending_approval','waiting_runtime','queued','claimed','running','cancel_requested')
              LIMIT 1) AS execution_state
            FROM loop_items FORCE INDEX (PRIMARY)
            WHERE cloud_project_id=? AND id IN ({placeholders})
              AND resource_type='task' AND {} {visibility}",store::LIVE),
        arguments,
    ).await.map_err(db_error)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let view = json!({"id":row.id,"title":row.title,"description":row.description,
            "status":row.status,"priority":row.priority,"version":row.version.unwrap_or(1),
            "created_at":store::iso(row.created_at),"updated_at":store::iso(row.updated_at),
            "assignee_agent_id":row.assignee_agent_id,"assignee_user_id":row.assignee_user_id,
            "assignee_team_id":row.assignee_team_id,"execution_state":row.execution_state,
            "metadata":{"collaboration_group":row.collaboration_group.map(|value| value.0)}});
            (row.id, view)
        })
        .collect())
}

#[derive(FromMysqlRow)]
struct Comment {
    id: String,
    issue_id: String,
    body: String,
    author: String,
    created_at: chrono::NaiveDateTime,
    updated_at: chrono::NaiveDateTime,
}

async fn comment_views(
    query: &mut impl MysqlQuery,
    project: &str,
    keys: &[SourceKey],
    issues: &BTreeMap<String, Value>,
    kind: &str,
) -> Result<BTreeMap<(String, String), Value>, FastApiError> {
    let ids: BTreeSet<_> = keys
        .iter()
        .filter(|key| key.kind == kind && issues.contains_key(&key.issue_id))
        .map(|key| key.entity_id.as_str())
        .collect();
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let arguments = std::iter::once(project).chain(ids).collect::<Vec<_>>();
    let sql = if kind == "chat_comment" {
        format!(
            "SELECT c.message_id AS id,c.task_id AS issue_id,c.content AS body,c.sender_name AS author,
                c.created_at,c.updated_at
             FROM project_chat_messages c FORCE INDEX (uniq_project_chat_message_id)
             WHERE c.project_id=? AND c.message_id IN ({placeholders})
             AND c.message_type='text' AND ((c.sender_type='user'
             AND JSON_EXTRACT(c.metadata,'$.assistant_publication') IS NULL) OR
             (c.sender_type='system' AND JSON_EXTRACT(c.metadata,'$.migration_source_id') IS NOT NULL))
             AND c.status='completed' AND {}",
            store::LIVE
        )
    } else {
        format!(
            "SELECT c.id,c.loop_item_id AS issue_id,COALESCE(c.description,'') AS body,
                COALESCE(u.user_name,'') AS author,c.created_at,c.updated_at
             FROM loop_items c FORCE INDEX (PRIMARY)
             LEFT JOIN users u ON u.id=c.created_by_user_id
             WHERE c.cloud_project_id=? AND c.id IN ({placeholders}) AND c.resource_type='comment'
             AND (COALESCE(c.description,'')<>'' OR
               COALESCE(JSON_UNQUOTE(JSON_EXTRACT(c.metadata,'$.event_type')),'')<>'assignment')
             AND (c.deleted_at IS NULL OR c.deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))"
        )
    };
    let rows: Vec<Comment> = query.fetch_all(sql, arguments).await.map_err(db_error)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let view = json!({"id":row.id,"body":row.body,"author":row.author,
            "created_at":store::iso(row.created_at),"updated_at":store::iso(row.updated_at)});
            ((row.issue_id, row.id), view)
        })
        .collect())
}

#[cfg(test)]
pub(crate) async fn verify_scoped_native_page(
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let (project_id, visible, hidden, comment) = mysql
        .with_transaction(async |tx| {
            let project = store::insert(tx, "project", json!({"name":"Scoped feed"})).await?;
            let visible = store::insert(
                tx,
                "task",
                json!({
                    "cloud_project_id":project,"title":"Visible source",
                    "created_by_user_id":7,"metadata":{"security_level":"related"}
                }),
            )
            .await?;
            let hidden = store::insert(
                tx,
                "task",
                json!({
                    "cloud_project_id":project,"title":"Private source",
                    "created_by_user_id":8,"metadata":{"security_level":"related"}
                }),
            )
            .await?;
            let comment = store::insert(
                tx,
                "comment",
                json!({
                    "cloud_project_id":project,"loop_item_id":visible,
                    "description":"Visible comment","created_by_user_id":7
                }),
            )
            .await?;
            Ok((project, visible, hidden, comment))
        })
        .await?;
    let mut query = mysql;
    let project = store::get_on(&mut query, "project", &project_id)
        .await?
        .unwrap();
    let reader = SourceReader {
        project: &project,
        actor: 7,
        priority: 2,
    };
    let (changes, next, more) = reader.page(&mut query, 0).await.unwrap();
    assert_eq!(next, 3);
    assert!(!more);
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0]["issue"]["id"], visible);
    assert_eq!(changes[1]["comment"]["id"], comment);
    let points = [
        SourceKey {
            kind: "issue".into(),
            issue_id: hidden.clone(),
            entity_id: hidden,
        },
        SourceKey {
            kind: "comment".into(),
            issue_id: visible,
            entity_id: project_id,
        },
    ];
    assert_eq!(
        reader.hydrate(&mut query, &points).await.unwrap(),
        vec![None, None]
    );
    Ok(())
}
