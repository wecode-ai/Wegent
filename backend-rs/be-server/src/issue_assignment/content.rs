// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Local Issue content edits use optimistic versioning under the item lock.
use super::*;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::{
    cloud_projects::{LOOP_ITEMS_COLUMNS, WORKSPACE_ID_COLUMN},
    loop_node_storage::{MYSQL_UNSET_DATETIME_SQL, json_literal},
};

pub(super) fn matches(body: &Value) -> bool {
    body.as_object().is_some_and(|fields| {
        fields.keys().any(|k| k != "version")
            && fields.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "title" | "description" | "start_at" | "due_at" | "version"
                )
            })
    })
}

fn invalid() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid Issue edit")
}

pub(super) fn due_at(value: &Value) -> Result<Option<chrono::NaiveDateTime>, FastApiError> {
    if value.is_null() {
        return Ok(None);
    }
    let s = value.as_str().ok_or_else(invalid)?;
    crate::cloud_projects::issue_creation::parse_issue_datetime(s)
        .map(Some)
        .map_err(|_| invalid())
}

/// Validate the effective schedule, combining request fields with the stored row.
/// The Source checks this pair even when the request only changes the description.
fn validate_schedule(
    stored_start: Option<chrono::NaiveDateTime>,
    stored_due: Option<chrono::NaiveDateTime>,
    start: Option<Option<chrono::NaiveDateTime>>,
    due: Option<Option<chrono::NaiveDateTime>>,
) -> Result<(), FastApiError> {
    let effective_start = match start {
        Some(value) => value,
        None => stored_start,
    };
    let effective_due = match due {
        Some(value) => value,
        None => stored_due,
    };
    if let (Some(start), Some(end)) = (effective_start, effective_due)
        && start > end
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "start_at cannot be after due_at",
        ));
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct TextChanges<'a> {
    title: Option<Option<&'a str>>,
    description: Option<Option<&'a str>>,
}

pub(super) fn text_field<'a>(
    body: &'a Value,
    key: &str,
) -> Result<Option<Option<&'a str>>, FastApiError> {
    match body.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(text))
            if key != "title" || (1..=255).contains(&text.chars().count()) =>
        {
            Ok(Some(Some(text)))
        }
        _ => Err(invalid()),
    }
}

pub(super) async fn edit(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: &UserRow,
    body: Value,
    initial: Item,
) -> Result<LoopItemResponse, FastApiError> {
    let version = body["version"].as_i64().ok_or_else(invalid)?;
    let start = body.get("start_at").map(due_at).transpose()?;
    let due = body.get("due_at").map(due_at).transpose()?;
    let text = TextChanges {
        title: text_field(&body, "title")?,
        description: text_field(&body, "description")?,
    };
    let access = run(
        mysql,
        async |tx| edit_on(tx, id, actor, version, start, due, text, initial).await,
        FastApiError::internal,
    )
    .await?;
    finish_edit(mysql, redis, user_reader, id, actor, access).await
}

// Keep post-commit refresh and notification state out of both edit futures.
pub(super) fn finish_edit<'a>(
    mut mysql: &'a MysqlService,
    redis: Option<&'a RedisService>,
    user_reader: &'a Arc<dyn UserByIdReader>,
    id: &'a str,
    actor: &'a UserRow,
    mut access: ItemReadAccess,
) -> impl Future<Output = Result<LoopItemResponse, FastApiError>> + 'a {
    Box::pin(async move {
        let item = repository::refresh_on(&mut mysql, id)
            .await
            .map_err(assignment_write_error)?;
        let user: UserRow = mysql
            .fetch_one(
                format!(
                    "SELECT {} \nFROM users \nWHERE users.id = {}",
                    wegent_identity::user_reader::users_projection(),
                    actor.id
                ),
                (),
            )
            .await
            .map_err(assignment_write_error)?;
        let recipients = change_recipients_for_item_on(
            &mut mysql,
            id,
            item.cloud_project_id.clone(),
            item.version,
            i64::from(item.created_by_user_id.unwrap_or_default()),
            i64::from(user.id),
        )
        .await
        .map_err(assignment_write_error)?;
        queue_item_changes(redis.cloned(), id, recipients, "user_update");
        let project_id = parse_project_id(&item.cloud_project_id)?;
        access.project = mysql.fetch_optional(format!("SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = '{project_id}' AND loop_items.resource_type IN ('project')"),()).await.map_err(assignment_write_error)?.ok_or_else(HttpError::cloud_project_not_found)?;
        project_response(mysql, user_reader, &item, &user, &access).await
    })
}

#[allow(clippy::too_many_arguments)]
async fn edit_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    id: &str,
    actor: &UserRow,
    version: i64,
    start: Option<Option<chrono::NaiveDateTime>>,
    due: Option<Option<chrono::NaiveDateTime>>,
    text: TextChanges<'_>,
    initial: Item,
) -> Result<Completion<ItemReadAccess>, FastApiError> {
    let access = repository::require_access(&mut &mut *tx, &initial, actor.id, None).await?;
    if access.provider() != "local" || !access.can_assign() {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let access =
        repository::require_access(&mut &mut *tx, &initial, actor.id, Some(&access)).await?;
    let mut item = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let access = repository::require_access(&mut &mut *tx, &item, actor.id, Some(&access)).await?;
    if !access.can_assign() || access.provider() != "local" {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    if item.entity.version != version {
        return Err(repository::conflict());
    }
    validate_schedule(item.entity.start_at, item.entity.due_at, start, due)?;
    let schema = LoopNodeSchema::load(tx)
        .await
        .map_err(assignment_write_error)?;
    let mut updates = Vec::new();
    for (key, field) in [("title", text.title), ("description", text.description)] {
        if let Some(value) = field {
            let sql = value
                .map(quote_sql_literal)
                .unwrap_or_else(|| schema.unset(key, "''").to_owned());
            updates.push(format!("{key}={sql}"));
        }
    }
    if let Some(start) = start {
        let sql = start
            .map(|d| quote_sql_literal(&d.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or_else(|| {
                schema
                    .unset("start_at", MYSQL_UNSET_DATETIME_SQL)
                    .to_string()
            });
        updates.push(format!("start_at={sql}"));
    }
    if let Some(end) = due {
        let sql = end
            .map(|d| quote_sql_literal(&d.format("%Y-%m-%d %H:%M:%S%.f").to_string()))
            .unwrap_or_else(|| schema.unset("due_at", MYSQL_UNSET_DATETIME_SQL).to_string());
        updates.push(format!("due_at={sql}"));
    }
    let changed = text
        .title
        .is_some_and(|title| title != item.entity.title.as_deref())
        || text
            .description
            .is_some_and(|description| description != item.entity.description.as_deref())
        || start.is_some_and(|date| item.entity.start_at != date)
        || due.is_some_and(|date| item.entity.due_at != date);
    if changed {
        repository::advance_revision(&mut item.metadata, actor.id);
    }
    let refresh = text.title.is_some() || text.description.is_some();
    if refresh {
        let title = text.title.unwrap_or(item.entity.title.as_deref());
        let description = text
            .description
            .unwrap_or(item.entity.description.as_deref());
        refresh_badges(
            &mut item.metadata,
            Some(title.unwrap_or("None")),
            description.unwrap_or("None"),
        );
    }
    if changed || refresh {
        updates.push(format!("metadata={}", json_literal(&item.metadata)));
    }
    let result=tx.execute(format!("UPDATE loop_items SET {}, version=(loop_items.version + 1), updated_at=now() WHERE loop_items.id = {} AND loop_items.version = {version} AND loop_items.resource_type IN ('task')",updates.join(", "),quote_sql_literal(id)),()).await.map_err(assignment_write_error)?;
    if result.rows_affected != 1 {
        return Err(repository::conflict());
    }
    repository::refresh_on(&mut &mut *tx, id)
        .await
        .map_err(assignment_write_error)?;
    Ok(Completion::Commit(access))
}

#[test]
fn content_edits_do_not_capture_assignment_or_completion() {
    use serde_json::json;
    assert!(matches(
        &json!({"description":"changed","due_at":null,"version":3})
    ));
    assert!(matches(
        &json!({"start_at":"2026-12-18T09:05:22","due_at":null,"description":"changed","version":3})
    ));
    assert!(matches(&json!({"title":"edited","version":3})));
    assert_eq!(
        text_field(&json!({"title":"edited"}), "title").unwrap(),
        Some(Some("edited"))
    );
    assert_eq!(
        text_field(&json!({"title":null}), "title").unwrap(),
        Some(None)
    );
    assert_eq!(text_field(&json!({}), "title").unwrap(), None);
    assert!(text_field(&json!({"title":""}), "title").is_err());
    assert!(text_field(&json!({"title":"x".repeat(256)}), "title").is_err());
    assert!(!matches(&json!({"status":"completed","version":3})));
    assert!(!matches(
        &json!({"description":"changed","assignee_user_id":1})
    ));
    assert!(due_at(&Value::Null).unwrap().is_none());
    assert!(due_at(&json!("invalid")).is_err());
    assert_eq!(
        due_at(&json!("2026-12-15")).unwrap(),
        due_at(&json!("2026-12-15T00:00:00")).unwrap()
    );
    assert!(due_at(&json!("2026-02-29")).is_err());
}

#[test]
fn effective_schedule_is_validated_without_request_dates() {
    use chrono::NaiveDate;
    let start = NaiveDate::from_ymd_opt(2026, 12, 18)
        .unwrap()
        .and_hms_opt(9, 5, 22)
        .unwrap();
    let unset = NaiveDate::from_ymd_opt(1970, 1, 1)
        .unwrap()
        .and_hms_opt(0, 0, 1)
        .unwrap();

    let error = validate_schedule(Some(start), Some(unset), None, None).unwrap_err();
    assert_eq!(
        error.detail_message(),
        Some("start_at cannot be after due_at")
    );
    assert!(validate_schedule(Some(start), Some(start), None, None).is_ok());
    assert!(validate_schedule(Some(start), Some(unset), Some(None), None).is_ok());
    let later = start + chrono::Duration::hours(1);
    assert!(validate_schedule(Some(start), Some(unset), None, Some(Some(later))).is_ok());
    assert!(validate_schedule(Some(start), None, None, None).is_ok());
}

fn refresh_badges(metadata: &mut Value, title: Option<&str>, description: &str) {
    wegent_project_coordination::project_issues::update_change_request_source(
        metadata,
        "issue",
        &format!("{}\n{description}", title.unwrap_or_default()),
    );
}

#[test]
fn edits_replace_only_the_issue_badges() {
    let mut metadata = serde_json::json!({"content_revision":4});
    refresh_badges(
        &mut metadata,
        None,
        "https://example.org/a/b/-/merge_requests/1",
    );
    refresh_badges(
        &mut metadata,
        Some("Issue"),
        "https://example.org/a/b/-/merge_requests/1 https://example.org/a/b/-/merge_requests/2",
    );
    assert_eq!(metadata["badges"].as_array().unwrap().len(), 2);
    assert_eq!(metadata["badge_sources"]["issue"], metadata["badges"]);
    assert_eq!(metadata["content_revision"], 4);
}
