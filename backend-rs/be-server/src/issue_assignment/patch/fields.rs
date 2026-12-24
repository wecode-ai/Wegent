// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::cloud_projects::issue_creation::workflow;
use brz_mysql::{MysqlRow, MysqlTransactionService};

pub(super) fn reject(reason: &str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, reason.to_owned())
}

pub(super) fn priority(value: &Value) -> Result<&str, FastApiError> {
    value
        .as_str()
        .filter(|v| matches!(*v, "none" | "low" | "medium" | "high" | "urgent"))
        .ok_or_else(|| reject("Invalid Issue priority"))
}
fn tags(value: &Value) -> Result<Value, FastApiError> {
    let mut tags = Vec::new();
    for raw in value.as_array().into_iter().flatten() {
        let text = raw
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| raw.to_string());
        let tag = text.trim();
        if !tag.is_empty() && !tags.iter().any(|t| t == tag) {
            if tag.chars().count() > 32 || tags.len() >= 20 {
                return Err(invalid_schedule_edit());
            }
            tags.push(tag.to_owned());
        }
    }
    Ok(json!(tags))
}

async fn parent(
    tx: &mut MysqlTransactionService,
    item: &Item,
    parent: &str,
) -> Result<(), FastApiError> {
    let mut seen = std::collections::BTreeSet::from([item.entity.id.clone()]);
    let mut current = parent.to_owned();
    if current == item.entity.id {
        return Err(reject("TODO cannot be its own parent"));
    }
    loop {
        if !seen.insert(current.clone()) {
            return Err(reject("TODO hierarchy cannot contain a cycle"));
        }
        let row = repository::item_on(&mut &mut *tx, &current, false)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(|| reject("Parent TODO not found"))?;
        if row.entity.cloud_project_id != item.entity.cloud_project_id {
            return Err(reject("Parent TODO must belong to the same project"));
        }
        match row.entity.parent_id.filter(|id| !id.is_empty()) {
            Some(next) => current = next,
            None => break,
        }
    }
    Ok(())
}

pub(in crate::issue_assignment) async fn apply(
    tx: &mut MysqlTransactionService,
    item: &mut Item,
    actor: i32,
    access: &ItemReadAccess,
    body: &Value,
    updates: &mut Vec<String>,
) -> Result<bool, FastApiError> {
    if body.get("archived").is_some() {
        return Err(reject("Use project archive actions"));
    }
    if body.get("security_level").is_some()
        && !access
            .role
            .as_deref()
            .is_some_and(|r| members::has_permission(r, "Maintainer"))
    {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    if (body.get("workflow").is_some() || body.get("execution_config").is_some())
        && !access.can_execute()
    {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    let mut changed = false;
    if let Some(Some(value)) = content::text_field(body, "title")? {
        changed |= item.entity.title.as_deref() != Some(value);
        updates.push(format!("title={}", quote_sql_literal(value)));
        item.entity.title = Some(value.into());
    }
    if let Some(value) = body.get("priority") {
        let value = priority(value)?;
        changed |= item.entity.priority.as_deref() != Some(value);
        updates.push(format!("priority={}", quote_sql_literal(value)));
    }
    if let Some(value) = content::text_field(body, "parent_id")? {
        if let Some(id) = value {
            parent(tx, item, id).await?;
        }
        changed |= item.entity.parent_id.as_deref() != value;
        updates.push(format!(
            "parent_id={}",
            quote_sql_literal(value.unwrap_or_default())
        ));
        item.entity.parent_id = value.map(str::to_owned);
    }
    if !body["position"].is_null() {
        let position = serde_json::from_value(body["position"].clone())
            .map_err(|_| reject("Invalid issue position"))?;
        let scope = Scope {
            project: &item.entity.cloud_project_id,
            issue: &item.entity.id,
            actor,
        };
        let plan = position::prepare(tx, &scope, item, access, &position)
            .await
            .map_err(assignment_write_error)??;
        updates.push(format!("sort_order={}", plan.own_order));
        plan.persist(tx).await.map_err(assignment_write_error)?;
    }
    if let Some(value) = content::text_field(body, "milestone_id")? {
        if let Some(id) = value {
            let row:Option<MysqlRow>=tx.fetch_optional("SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND resource_type='milestone' FOR UPDATE",(id,item.entity.cloud_project_id.as_str())).await.map_err(assignment_write_error)?;
            if row.is_none() {
                return Err(reject("Milestone does not belong to this project"));
            }
            item.metadata["milestone_id"] = json!(id);
        } else if let Some(map) = item.metadata.as_object_mut() {
            map.remove("milestone_id");
        }
        changed = true;
    }
    if let Some(value) = body.get("tags") {
        item.metadata["tags"] = tags(value)?;
        changed = true;
    }
    if let Some(value) = body.get("security_level") {
        if !matches!(value.as_str(), Some("open" | "related")) {
            return Err(invalid_schedule_edit());
        }
        item.metadata["security_level"] = value.clone();
        changed = true;
    }
    if let Some(value) = body.get("workflow") {
        if !value.is_null() {
            workflow::validate_instance(value)?;
        }
        item.metadata["workflow"] = value.clone();
        changed = true;
    }
    if let Some(value) = body.get("execution_config") {
        let mut config = value.clone();
        workflow::normalize_config(&mut config)?;
        item.metadata["execution_config"] = config;
    }
    Ok(changed)
}
#[test]
fn issue_tags_normalize_before_validating_bounds() {
    assert_eq!(
        tags(&json!([" a ", "a", "A", ""])).unwrap(),
        json!(["a", "A"])
    );
    assert!(tags(&json!(["x".repeat(33)])).is_err());
    assert!(tags(&json!((0..21).collect::<Vec<_>>())).is_err());
}
