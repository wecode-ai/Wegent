// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::fields::reject;
use super::*;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use chrono::Datelike;
use std::sync::Arc;
use wegent_project_coordination::{
    loop_tasks::item_response::unlinked_detail, project_issues::issue_status_event,
};
fn status_name(key: &str) -> Option<&'static str> {
    match key {
        "pending" => Some("待开始"),
        "in_progress" => Some("进行中"),
        "completed" => Some("已完成"),
        _ => None,
    }
}
fn title(value: &str) -> Result<&str, FastApiError> {
    let name = value.trim();
    if name.is_empty() {
        Err(reject("Title is required"))
    } else {
        Ok(name)
    }
}
#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn edit(
    mut mysql: &MysqlService,
    redis: Option<&RedisService>,
    user_reader: &Arc<dyn UserByIdReader>,
    socketio_redis: Option<&RedisService>,
    id: &str,
    actor: &UserRow,
    version: i64,
    body: &Value,
) -> Result<Value, FastApiError> {
    let affected = run(
        mysql,
        async |tx| save(tx, id, actor, version, body).await,
        FastApiError::internal,
    )
    .await?;
    if affected.iter().any(Option::is_some) {
        push::assignments_changed(redis, socketio_redis, affected).await;
    }
    let item = repository::refresh_on(&mut mysql, id)
        .await
        .map_err(assignment_write_error)?;
    let reads = LoopItemReads {
        mysql,
        user_reader: user_reader.as_ref(),
    };
    serialize(unlinked_detail(&reads, &item, actor).await?)
}
#[test]
fn personal_titles_and_statuses() {
    assert_eq!(title("  issue ").unwrap(), "issue");
    assert!(title("  ").is_err());
    assert_eq!(status_name("in_progress"), Some("进行中"));
    assert!(status_name("custom").is_none());
}

async fn save(
    tx: &mut brz_mysql::MysqlTransactionService,
    id: &str,
    actor: &UserRow,
    version: i64,
    body: &Value,
) -> Result<Completion<[Option<i32>; 2]>, FastApiError> {
    let mut item = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    if !item.entity.cloud_project_id.is_empty() {
        return Err(repository::conflict());
    }
    if item.entity.created_by_user_id != Some(actor.id) {
        let allowed:Option<brz_mysql::MysqlRow>=tx.fetch_optional("SELECT id FROM loop_items WHERE loop_item_id=? AND user_id=? AND resource_type='collaborator' LIMIT 1",(id,actor.id)).await.map_err(assignment_write_error)?;
        if allowed.is_none() {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
    }
    if item.entity.version != version {
        return Err(repository::conflict());
    }
    if body["redeliver"] == true {
        return Err(reject("Redelivery requires a project Issue"));
    }
    if [
        "position",
        "runner_selection",
        "security_level",
        "start_at",
        "milestone_id",
        "parent_id",
        "tags",
        "workflow",
        "execution_config",
        "automation_rule_id",
    ]
    .iter()
    .any(|key| body.get(*key).is_some())
    {
        return Err(reject("Unsupported Issue fields"));
    }
    let mut fields = Vec::new();
    let mut changed = false;
    if let Some(Some(name)) = content::text_field(body, "title")? {
        changed |= item.entity.title.as_deref() != Some(title(name)?);
        fields.push(format!("title={}", quote_sql_literal(title(name)?)));
    }
    if let Some(Some(text)) = content::text_field(body, "description")? {
        changed |= item.entity.description.as_deref() != Some(text);
        fields.push(format!("description={}", quote_sql_literal(text)));
    }
    if body["title"].is_string() || body["description"].is_string() {
        let title = body["title"]
            .as_str()
            .map(str::trim)
            .or(item.entity.title.as_deref())
            .unwrap_or("None");
        let description = body["description"]
            .as_str()
            .or(item.entity.description.as_deref())
            .unwrap_or("None");
        wegent_project_coordination::project_issues::update_change_request_source(
            &mut item.metadata,
            "issue",
            &format!("{title}\n{description}"),
        );
    }
    if !body["priority"].is_null() {
        let value = fields::priority(&body["priority"])?;
        if value == "none" {
            return Err(reject("Invalid Issue priority"));
        }
        changed |= item.entity.priority.as_deref() != Some(value);
        fields.push(format!("priority={}", quote_sql_literal(value)));
    }
    let schema = LoopNodeSchema::load(tx)
        .await
        .map_err(assignment_write_error)?;
    if let Some(value) = body.get("due_at") {
        if let Some(map) = item.metadata.as_object_mut() {
            map.remove("due_at");
        }
        let day = content::due_at(value)?.map(|d| d.date());
        changed |= day != item.entity.due_at.map(|d| d.date());
        let sql = if let Some(day) = day
            && day.year() >= 1000
            && day.to_string() != "1970-01-01"
        {
            quote_sql_literal(&format!("{day} 00:00:00"))
        } else {
            if let Some(day) = day {
                item.metadata["due_at"] = json!(day.to_string());
            }
            schema.unset("due_at", MYSQL_UNSET_DATETIME_SQL).to_string()
        };
        fields.push(format!("due_at={sql}"));
    }
    let mut notify = false;
    if let Some(archived) = body.get("archived") {
        let archived = archived.as_bool().ok_or_else(invalid_schedule_edit)?;
        if archived != (item.metadata["archived"] == true) {
            item.metadata["archived"] = json!(archived);
            notify = true;
        }
    }
    if !body["status"].is_null() {
        let next = body["status"].as_str().ok_or_else(invalid_schedule_edit)?;
        let name = status_name(next).ok_or_else(|| reject("Unknown Issue status"))?;
        let previous = item.entity.status.as_deref().unwrap_or_default();
        fields.push(format!("status={}", quote_sql_literal(next)));
        if next != previous {
            let now = chrono::Utc::now();
            let mut event = issue_status_event(
                (previous, status_name(previous).unwrap_or_default()),
                (next, name),
                "user_update",
                actor.id.into(),
                &now.to_rfc3339_opts(chrono::SecondsFormat::Micros, false),
            );
            let completed = if next == "completed" {
                event["completion_owner_user_id"] = json!(actor.id);
                item.metadata["completion_owner_user_id"] = json!(actor.id);
                quote_sql_literal(&now.naive_utc().to_string())
            } else {
                if let Some(map) = item.metadata.as_object_mut() {
                    map.remove("completion_owner_user_id");
                }
                schema
                    .unset("completed_at", MYSQL_UNSET_DATETIME_SQL)
                    .to_string()
            };
            fields.push(format!("completed_at={completed}"));
            let mut history = item.metadata["status_history"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            history.push(event);
            item.metadata["status_history"] = json!(history);
            notify = true;
        }
    }
    let previous = item.entity.assignee_user_id.filter(|id| *id > 0);
    let mut current = previous;
    if !external::labels::matches(body) {
        let update = assignment::personal(tx, &mut item, actor.id, body).await?;
        current = update.0;
        changed |= update.1;
        notify |= previous != current;
        let user = current
            .map(|user| user.to_string())
            .unwrap_or_else(|| schema.unset("assignee_user_id", "0").to_owned());
        fields.push(format!("assignee_user_id={user}"));
    }
    if changed || notify {
        repository::advance_revision(&mut item.metadata, actor.id);
    }
    fields.push(format!("metadata={}", json_literal(&item.metadata)));
    let result=tx.execute(format!("UPDATE loop_items SET {},version=version+1,updated_at=now() WHERE id=? AND resource_type='task' AND version=?",fields.join(", ")),(id,version)).await.map_err(assignment_write_error)?;
    if result.rows_affected != 1 {
        return Err(repository::conflict());
    }
    Ok(Completion::Commit(if notify {
        [previous, current]
    } else {
        [None, None]
    }))
}
