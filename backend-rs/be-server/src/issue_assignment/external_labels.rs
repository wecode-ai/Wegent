// SPDX-License-Identifier: Apache-2.0

//! Non-assignment provider edits leave the local assignment and delivery state alone.
use super::*;
use brz_mysql::MysqlService;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::loop_item_pages::projection::selected_issue_response;

use wegent_project_coordination::loop_item_pages::with_parent;

pub(in crate::issue_assignment) fn matches(body: &Value) -> bool {
    body.as_object().is_some_and(|fields| {
        !fields.keys().any(|key| {
            matches!(
                key.as_str(),
                "assignee_user_id" | "assignee_team_id" | "assignee_agent_id" | "assignee_group_id"
            )
        })
    })
}

pub(super) fn description(
    body: &Value,
    previous: &str,
    previous_parent: Option<&str>,
) -> Result<Option<String>, FastApiError> {
    let description = content::text_field(body, "description")?;
    if description.is_none() && body.get("parent_id").is_none() {
        return Ok(None);
    }
    let parent = match body.get("parent_id") {
        None => previous_parent,
        Some(Value::Null) => None,
        Some(Value::String(id)) if id.chars().count() <= 64 => Some(id.as_str()),
        _ => return Err(invalid("Invalid parent id")),
    };
    Ok(Some(with_parent(
        description.map_or(previous, |text| text.unwrap_or_default()),
        parent,
    )))
}

pub(super) fn labels(
    body: &Value,
    original: &[String],
    current_tags: Vec<String>,
    priority: &str,
    status: &str,
    security: &str,
) -> Result<Vec<String>, FastApiError> {
    let status = match &body["status"] {
        Value::Null => status,
        Value::String(value) if value.is_empty() => status,
        Value::String(value) if value.chars().count() <= 32 => value,
        _ => return Err(invalid("Invalid status")),
    };
    let priority = match &body["priority"] {
        Value::Null => priority,
        Value::String(value)
            if matches!(
                value.as_str(),
                "none" | "low" | "medium" | "high" | "urgent"
            ) =>
        {
            value
        }
        _ => return Err(invalid("Invalid priority")),
    };
    let security = match body.get("security_level") {
        None => security,
        Some(Value::Null) => return Err(invalid("Invalid security level")),
        Some(Value::String(value)) if matches!(value.as_str(), "open" | "related") => value,
        _ => return Err(invalid("Invalid security level")),
    };
    let tags = if let Some(raw) = body["tags"].as_array() {
        let mut tags = Vec::new();
        for value in raw {
            let tag = value.as_str().ok_or_else(|| invalid("Invalid tag"))?.trim();
            if tag.is_empty() || tags.iter().any(|s| s == tag) {
                continue;
            }
            if tag.chars().count() > 32 || tags.len() >= 20 {
                return Err(invalid("Invalid tags"));
            }
            tags.push(tag.to_owned());
        }
        tags.retain(|tag| {
            ![
                "wegent:priority:",
                "wegent:status:",
                "wegent:assignee:",
                "wegent:security:",
            ]
            .iter()
            .any(|prefix| tag.starts_with(prefix))
        });
        tags
    } else if body["tags"].is_null() {
        current_tags
    } else {
        return Err(invalid("Invalid tags"));
    };
    let creator = original.iter().find(|s| s.starts_with("wegent:creator:"));
    let (kind, id) = original
        .iter()
        .find_map(|s| s.strip_prefix("wegent:assignee:"))
        .and_then(|s| s.split_once(':'))
        .filter(|(kind, _)| matches!(*kind, "user" | "agent" | "team" | "group"))
        .map(|(kind, id)| (kind, id.split(':').next().unwrap_or_default()))
        .unwrap_or_default();
    Ok(replacement_labels(
        tags, creator, priority, status, security, kind, id,
    ))
}

pub(in crate::issue_assignment) async fn update(
    scan: &QueueScan,
    issue_page_cache: &IssuePageCache,
    http: &RequestHttp<'_>,
    id: &str,
    actor: &UserRow,
    body: &Value,
) -> Result<LoopItemResponse, FastApiError> {
    // The endpoint has already validated the version and selected the provider.
    // External versions are derived from provider timestamps.
    let title = content::text_field(body, "title")?;
    let project = find_external_project_on(&mut &scan.queue.mysql, id)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let (_, number) = split_external_item_id(id).ok_or_else(HttpError::todo_not_found)?;
    let project_id = parse_project_id(&project.id)?;
    let role = access_role(&scan.queue.mysql, project_id, actor.id, "Viewer").await?;
    if !body["position"].is_null() {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Manual ordering is not supported by this Issue provider",
        ));
    }
    if !body["start_at"].is_null() || !body["due_at"].is_null() {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Scheduling is not supported by this Issue provider",
        ));
    }
    let issue = get_issue(http, &scan.queue.auth.jwt_key, &project, number).await?;
    let current = selected_issue_response(
        &scan.queue.mysql,
        &project,
        role,
        actor.id,
        &actor.user_name,
        &issue,
    )
    .await
    .map_err(assignment_write_error)?
    .into_loop_items();
    if !current.can_view_detail {
        return Err(HttpError::todo_not_found().into_fastapi());
    }
    if body.get("security_level").is_some() {
        access_role(&scan.queue.mysql, project_id, actor.id, "Maintainer").await?;
    }
    if !current.can_edit {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    if body["redeliver"] == true {
        return Err(invalid("Redelivery requires a native project Issue"));
    }
    if body.get("archived").is_some() {
        return Err(invalid("Use project archive actions"));
    }
    let description = description(body, &current.description, current.parent_id.as_deref())?;
    let unassign = !matches(body);
    let label_change = unassign
        || ["tags", "priority", "status", "security_level"]
            .iter()
            .any(|name| body.get(*name).is_some());
    let mut labels = label_change
        .then(|| {
            labels(
                body,
                &issue.labels(),
                current.tags,
                &current.priority,
                &current.status,
                current.security_level,
            )
        })
        .transpose()?;
    if unassign && let Some(labels) = labels.as_mut() {
        labels.retain(|tag| !tag.starts_with("wegent:assignee:"));
    }
    let changed = title.is_some() || description.is_some() || label_change;
    let updated = if changed {
        let fields = provider::IssueUpdate {
            title,
            description,
            labels: labels.as_deref(),
            reopen: body.get("status").is_some(),
        };
        write_fields(http, &scan.queue.auth.jwt_key, &project, number, fields).await?
    } else {
        issue
    };
    let project = if title.is_some() || body.get("description").is_some() {
        let content = format!(
            "{}\n{}",
            updated.title().unwrap_or_default(),
            updated.raw_body(&project.task_provider())
        );
        scan.queue
            .mysql
            .with_transaction(async |tx| persist_badges(tx, &project.id, id, &content).await)
            .await
            .map_err(assignment_write_error)?;
        issue_page_cache.invalidate_project(&project.id);
        refresh_project(&scan.queue.mysql, &project.id)
            .await
            .map_err(assignment_write_error)?
    } else {
        if changed {
            issue_page_cache.invalidate_project(&project.id);
        }
        project
    };
    if unassign {
        let effects = scan
            .queue
            .mysql
            .with_transaction(async |tx| archive::cancel_reassigned(tx, scan, id).await)
            .await
            .map_err(assignment_write_error)?;
        effects.publish(scan).await;
    }
    Ok(selected_issue_response(
        &scan.queue.mysql,
        &project,
        role,
        actor.id,
        &actor.user_name,
        &updated,
    )
    .await
    .map_err(assignment_write_error)?
    .into_loop_items())
}

pub(super) async fn persist_badges(
    tx: &mut Tx,
    project: &str,
    id: &str,
    content: &str,
) -> MysqlResult<()> {
    use wegent_backend_persistence::sql_support::quote_sql_literal as quote;
    use wegent_project_coordination::{
        cloud_projects::LOOP_ITEMS_COLUMNS, project_issues::update_change_request_source,
    };
    let sql = format!(
        "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
         WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
         AND loop_items.resource_type IN ('task') FOR UPDATE",
        quote(id),
        quote(project)
    );
    let existing: Option<brz_mysql::MysqlRow> = tx.fetch_optional(sql, ()).await?;
    let previous = existing
        .as_ref()
        .map(|row| row.get::<Json<Value>>("loop_items_metadata"))
        .transpose()?
        .flatten()
        .map(|v| v.0)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let mut metadata = previous.clone();
    update_change_request_source(&mut metadata, "issue", content);
    if metadata == previous {
        return Ok(());
    }
    if existing.is_some() {
        let literal = crate::issue_write_schema::json_literal(&metadata);
        let sql = format!(
            "UPDATE loop_items SET metadata={literal}, updated_at=now() WHERE loop_items.id = {}",
            quote(id)
        );
        tx.execute(sql, ()).await?;
    } else if metadata["badges"]
        .as_array()
        .is_some_and(|badges| !badges.is_empty())
    {
        metadata["external_index"] = true.into();
        store::insert(
            tx,
            "task",
            json!({"id":id,"cloud_project_id":project,"metadata":metadata,"version":1}),
        )
        .await?;
    }
    Ok(())
}

async fn access_role(
    mut mysql: &MysqlService,
    project_id: i64,
    user_id: i32,
    minimum: &str,
) -> Result<&'static str, FastApiError> {
    let access = project_access_details_on(&mut mysql, project_id, user_id)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
    role_for_priority(access.priority)
        .filter(|role| members::has_permission(role, minimum))
        .ok_or_else(|| HttpError::insufficient_permission().into_fastapi())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_edits_keep_parent_and_do_not_enter_the_assignment_path() {
        let edit = json!({"version":3,"description":"details\nWegent-Parent: fake"});
        assert!(matches(&edit));
        assert_eq!(
            description(&edit, "old", Some("TEST-7"))
                .unwrap()
                .as_deref(),
            Some("details\n\nWegent-Parent: TEST-7")
        );
        assert_eq!(
            description(&json!({"parent_id":null}), "old", Some("TEST-7"))
                .unwrap()
                .as_deref(),
            Some("old")
        );
        assert_eq!(
            description(&json!({"description":null}), "old", None)
                .unwrap()
                .as_deref(),
            Some("")
        );
        assert!(
            description(&json!({"title":"new"}), "old", None)
                .unwrap()
                .is_none()
        );
        assert!(!matches(&json!({"version":3,"assignee_team_id":42})));
    }

    #[test]
    fn status_edit_rebuilds_the_status_label() {
        let edit = json!({"status":"completed","version":3});
        assert!(matches(&edit));
        assert_eq!(
            labels(&edit, &[], vec![], "none", "pending", "open").unwrap(),
            ["wegent:status:completed", "wegent:security:open"]
        );
    }

    #[test]
    fn clearing_priority_preserves_creator_and_skips_missing_assignee() {
        let edit = json!({"version":123,"priority":"none"});
        assert!(matches(&edit));
        let issue = vec![
            "wegent:creator:3:owner".into(),
            "wegent:priority:high".into(),
        ];
        assert_eq!(
            labels(&edit, &issue, vec!["tag".into()], "high", "pending", "open").unwrap(),
            [
                "tag",
                "wegent:creator:3:owner",
                "wegent:status:pending",
                "wegent:security:open"
            ]
        );
        assert!(!matches(
            &json!({"version":1,"priority":"high","assignee_user_id":9})
        ));
    }

    #[test]
    fn tag_edits_rebuild_reserved_labels_and_keep_the_short_assignee() {
        let edit = json!({"tags":[" bug ","bug","wegent:security:open","wegent:assignee:user:8"]});
        assert_eq!(
            labels(
                &edit,
                &["wegent:assignee:user:3:owner".into()],
                vec![],
                "low",
                "pending",
                "related"
            )
            .unwrap(),
            [
                "bug",
                "wegent:priority:low",
                "wegent:status:pending",
                "wegent:assignee:user:3",
                "wegent:security:related"
            ]
        );
    }
}
