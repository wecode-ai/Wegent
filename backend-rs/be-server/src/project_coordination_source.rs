//! A native project page combines the commit-ordered project comment feed with
//! a bounded Issue keyset. Point refreshes are mandatory even on an idle page.
use super::*;
use crate::{sql_support::StatementArg, stand_in_comment_events as comments};
use brz_mysql::MysqlService;
use brz_mysql::{
    MysqlExecutor, MysqlIsolationLevel, MysqlResult, MysqlRow, MysqlTransactionOptions,
};
use std::collections::{BTreeMap, BTreeSet};
use wegent_project_coordination::{
    loop_tasks::loop_repository::visible_item_filter_sql, project_chat_message::utc_isoformat,
};

const PROTOCOL: &str = "cloud-native-seq";
const ISSUE_LIMIT: usize = 20;

pub(super) async fn initialize(
    tx: &mut impl MysqlTransaction,
    metadata: &Value,
    id: &str,
    previous: &Value,
    binding: &mut Value,
) -> MysqlResult<()> {
    if binding["enabled"] != true
        || !matches!(
            binding["initiative"]["mode"].as_str(),
            Some("suggest" | "autonomous")
        )
        || !matches!(metadata["task_provider"].as_str(), None | Some("local"))
    {
        return Ok(());
    }
    binding["sourceProtocol"] = json!(PROTOCOL);
    if previous["enabled"] == true && previous["sourceProtocol"] == PROTOCOL {
        binding["sourceStartSeq"] = previous["sourceStartSeq"].clone();
        if let Some(since) = previous.get("sourceSince") {
            binding["sourceSince"] = since.clone();
        }
    } else if previous["enabled"] == true {
        // The old timestamp lease has no stream cursor. Resolve its history
        // from the original cutoff once rather than losing unseen comments.
        binding["sourceStartSeq"] = json!(0);
        binding["sourceSince"] = previous["sourceCutoff"].clone();
    } else {
        let row: Option<MysqlRow> = tx.fetch_optional(
            "SELECT CAST(next_item_number AS SIGNED)-1 AS seq FROM loop_items WHERE id=? AND resource_type='stand_in_comment_stream' FOR UPDATE",
            (comments::stream_id("project",id),)
        ).await?;
        binding["sourceStartSeq"] = json!(
            row.map(|r| r.get_required::<i64>("seq"))
                .transpose()?
                .unwrap_or(0)
        );
    }
    Ok(())
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/coordinator-bindings/:group_id/source")]
async fn project_source(
    #[inject(mysql)] mut mysql: &MysqlService,
    #[auth] actor: RuntimeAccount,
    project_id: &str,
    group_id: &str,
    body: Value,
) -> Result<Value, FastApiError> {
    canonical_id(group_id)?;
    let numeric = canonical_id(project_id)?;
    let user = i64::from(actor.id);
    let group = groups::authorize(mysql, project_id, group_id, user)
        .await
        .map_err(group_error)?;
    if group["leader"]["kind"] != "agent" {
        return Err(not_found());
    }
    let device = crate::device_identity::resolve_owned_device_alias_on(
        &mut mysql,
        user,
        body["deviceId"].as_str().ok_or_else(not_found)?,
    )
    .await
    .map_err(crate::cloud_projects::internal_error)?
    .and_then(|d| crate::device_identity::identity_from_device(&d))
    .ok_or_else(not_found)?;
    let keys = body["refresh"]
        .as_array()
        .filter(|rows| rows.len() <= 100)
        .ok_or_else(not_found)?;
    let context =
        json!({"userId":user,"generation":body["generation"],"deviceId":device.runtime_device_id});
    mysql
        .with_transaction_options(
            MysqlTransactionOptions::default()
                .with_isolation_level(MysqlIsolationLevel::RepeatableRead),
            async |mut tx| {
                let Some(project) = store::get_on(&mut tx, "project", project_id).await? else {
                    return Ok(Err(not_found()));
                };
                let binding = &project.metadata.0[FIELD][group_id];
                if project.status != "active"
                    || !source_matches(binding, &context, user)
                    || body["deviceId"] != context["deviceId"]
                    || binding["sourceProtocol"] != PROTOCOL
                    || !matches!(
                        project.metadata.0["task_provider"].as_str(),
                        None | Some("local")
                    )
                {
                    return Ok(Err(not_found()));
                }
                let permission: Option<MysqlRow> = tx
                    .fetch_optional(
                        crate::cloud_projects::project_access_statement(
                            actor.id,
                            Some(numeric),
                            None,
                        ),
                        (),
                    )
                    .await?;
                let priority = permission
                    .map(|row| row.get_required::<i64>("anon_1_priority"))
                    .transpose()?
                    .unwrap_or(99);
                if priority > 2
                    || body["after"].as_i64().is_some_and(|after| {
                        after < binding["sourceStartSeq"].as_i64().unwrap_or(0)
                    })
                {
                    return Ok(Err(not_found()));
                }
                let filter = if priority <= 1 {
                    String::new()
                } else {
                    visible_item_filter_sql(
                        actor.id,
                        if project.metadata.0["default_issue_security"] == "related" {
                            "related"
                        } else {
                            "open"
                        },
                    )
                };
                let page =
                    read_page(&mut tx, project_id, actor.id, &filter, binding, &body, keys).await?;
                Ok(if page["error"].is_string() {
                    Err(conflict("Project source history is unavailable"))
                } else {
                    Ok(page)
                })
            },
        )
        .await
        .map_err(crate::cloud_projects::internal_error)?
}

async fn read_page(
    tx: &mut impl MysqlExecutor,
    project: &str,
    user: i32,
    filter: &str,
    binding: &Value,
    body: &Value,
    keys: &[Value],
) -> MysqlResult<Value> {
    let mut ids = BTreeSet::new();
    let mut message_ids = BTreeSet::new();
    for key in keys {
        if let Some(id) = key["issueId"].as_str() {
            ids.insert(id.to_owned());
        }
        if key["kind"] == "comment"
            && let Some(id) = key["entityId"].as_str()
        {
            message_ids.insert(id.to_owned());
        }
    }
    let mut source = Value::Null;
    let mut messages = BTreeMap::new();
    let mut candidates = Vec::new();
    let mut next_issue = Value::Null;
    if let Some(after) = body["after"].as_i64() {
        let stream = if after == 0 && binding["sourceSince"].is_string() {
            json!({"kind":"project","id":project,"since":binding["sourceSince"]})
        } else {
            json!({"kind":"project","id":project,"after":after})
        };
        let Ok(query) = serde_json::from_value::<comments::CommentEventRequest>(
            json!({"sources":[stream],"limit":100}),
        ) else {
            return Ok(json!({"error":"invalid_cursor"}));
        };
        let (mut page, rows) =
            comments::query_with_messages_on(tx, user, &query, comments::Activation::Replay)
                .await?;
        source = page["sources"][0].take();
        messages = rows;
        if source["unavailable"] == true || !source["retentionGap"].is_null() {
            return Ok(json!({"error":"comment_gap"}));
        }
        for event in source["events"].as_array().into_iter().flatten() {
            if let Some(id) = event["issueId"].as_str() {
                ids.insert(id.to_owned());
            }
        }
        // Page before filtering. InnoDB appends the primary key to this secondary index.
        let rows: Vec<MysqlRow> = tx.fetch_all(
            "SELECT id FROM loop_items FORCE INDEX(idx_loop_items_project_type) WHERE cloud_project_id=? AND resource_type='task' AND id>? ORDER BY id LIMIT ?",
            (project,body["issueAfter"].as_str().unwrap_or_default(),(ISSUE_LIMIT+1) as i64)
        ).await?;
        let more = rows.len() > ISSUE_LIMIT;
        for row in rows.into_iter().take(ISSUE_LIMIT) {
            let id = row.get_required::<String>("id")?;
            ids.insert(id.clone());
            candidates.push(id);
        }
        if more {
            next_issue = json!(candidates.last());
        }
    }
    let issues = visible_issues(tx, project, &ids, filter).await?;
    message_ids.retain(|id| !messages.contains_key(id));
    messages.extend(comments::read_messages(tx, &message_ids).await?);
    Ok(render_page(
        project,
        keys,
        &source,
        &issues,
        &messages,
        &candidates,
        next_issue,
    ))
}

fn render_page(
    project: &str,
    keys: &[Value],
    source: &Value,
    issues: &BTreeMap<String, Value>,
    messages: &BTreeMap<String, wegent_project_coordination::project_chat_message::MessageRow>,
    candidates: &[String],
    next_issue: Value,
) -> Value {
    let project_row = |id: &str, entity: &str, kind: &str| -> Option<Value> {
        let issue = issues.get(id)?;
        let comment = match kind {
            "issue" if entity == id => Value::Null,
            "comment" => {
                let row = messages
                    .get(entity)
                    .filter(|row| row.project_id == project && row.task_id == id)?;
                json!({"id":entity,"body":row.content,"author":row.sender_name,"created_at":utc_isoformat(row.created_at),"updated_at":utc_isoformat(row.updated_at)})
            }
            _ => return None,
        };
        Some(json!({"kind":kind,"entityId":entity,"issue":issue,"comment":comment}))
    };
    let refreshed: Vec<_> = keys
        .iter()
        .map(|key| {
            project_row(
                key["issueId"].as_str()?,
                key["entityId"].as_str()?,
                key["kind"].as_str()?,
            )
        })
        .collect();
    let changes: Vec<_> = source["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let mut row = project_row(e["issueId"].as_str()?, e["commentId"].as_str()?, "comment")?;
            row["sequence"] = e["sequence"].clone();
            Some(row)
        })
        .collect();
    let tasks: Vec<_> = candidates
        .iter()
        .filter_map(|id| project_row(id, id, "issue"))
        .collect();
    json!({"refreshed":refreshed,"changes":changes,"next":source["cursor"],"more":source["hasMore"],"issues":tasks,"nextIssue":next_issue})
}

async fn visible_issues(
    tx: &mut impl MysqlExecutor,
    project: &str,
    ids: &BTreeSet<String>,
    filter: &str,
) -> MysqlResult<BTreeMap<String, Value>> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let marks = vec!["?"; ids.len()].join(",");
    let args = std::iter::once(project.to_owned())
        .chain(ids.iter().cloned())
        .map(StatementArg::Str)
        .collect::<Vec<_>>();
    let sql = format!(
        "SELECT id, title, description, status, priority, version, created_at, updated_at,
        assignee_user_id, assignee_agent_id, assignee_team_id,
        JSON_TYPE(JSON_EXTRACT(metadata,'$.collaboration_group')) AS assignment,
        (SELECT e.status FROM loop_item_executions e WHERE e.loop_item_id=loop_items.id ORDER BY e.id DESC LIMIT 1) AS execution_state
        FROM loop_items WHERE cloud_project_id=? AND resource_type='task' AND id IN ({marks}) AND {} {filter}",
        store::LIVE
    );
    let rows: Vec<MysqlRow> = tx.fetch_all(sql, args).await?;
    let mut items = BTreeMap::new();
    for row in rows {
        let id = row.get_required::<String>("id")?;
        let assignment =
            (row.get::<String>("assignment")?.as_deref() == Some("OBJECT")).then(|| json!({}));
        let issue = json!({
            "id": id,
            "title": row.get::<String>("title")?,
            "description": row.get::<String>("description")?,
            "status": row.get::<String>("status")?,
            "priority": row.get::<String>("priority")?,
            "version": row.get::<i64>("version")?,
            "created_at": utc_isoformat(row.get_required("created_at")?),
            "updated_at": utc_isoformat(row.get_required("updated_at")?),
            "assignee_user_id": row.get::<i64>("assignee_user_id")?,
            "assignee_agent_id": row.get::<String>("assignee_agent_id")?,
            "assignee_team_id": row.get::<i64>("assignee_team_id")?,
            "metadata": {"collaboration_group":assignment},
            "execution_state": row.get::<String>("execution_state")?
        });
        items.insert(id, issue);
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_authority_never_turns_a_suggestion_into_execution_permission() {
        let binding = json!({"userId":7,"deviceId":"d","enabled":true,"generation":"one","initiative":{"mode":"suggest"}});
        let mut context = json!({"userId":7,"deviceId":"d","generation":"one"});
        assert!(source_matches(&binding, &context, 7));
        assert!(!binding_matches(&binding, &context, 7));
        context["generation"] = json!("stale");
        assert!(!source_matches(&binding, &context, 7));
    }

    #[test]
    fn visibility_changes_preserve_refresh_alignment_and_advance_filtered_pages() {
        let keys = [
            json!({"kind":"issue","entityId":"removed","issueId":"removed"}),
            json!({"kind":"issue","entityId":"still-visible","issueId":"still-visible"}),
            json!({"kind":"comment","entityId":"removed-comment","issueId":"still-visible"}),
        ];
        let visible = BTreeMap::from([("still-visible".to_owned(), json!({"id":"still-visible"}))]);
        let page = render_page(
            "1001",
            &keys,
            &json!({"events":[{"issueId":"removed","commentId":"hidden","sequence":5}],"cursor":5}),
            &visible,
            &BTreeMap::new(),
            &["removed".to_string()],
            json!("page"),
        );
        assert_eq!(page["changes"], json!([]));
        assert_eq!(page["issues"], json!([]));
        assert_eq!(page["next"], 5);
        assert_eq!(page["nextIssue"], "page");
        assert_eq!(
            page["refreshed"],
            json!([null,{"kind":"issue","entityId":"still-visible","issue":{"id":"still-visible"},"comment":null},null])
        );
    }
}
