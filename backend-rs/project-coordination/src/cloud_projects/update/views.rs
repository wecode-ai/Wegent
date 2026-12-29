// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Saved board view schema and atomic tag references in board lanes.
use super::request::value_error;
use crate::http_compat::FastApiError;
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn canonical(tag: &str) -> bool {
    !tag.is_empty() && tag.trim() == tag && tag.chars().count() <= 32
}

fn label(value: &Value, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= max)
}

// Pydantic emits declared fields first, followed by extras in input order.
fn schema_order(obj: &mut serde_json::Map<String, Value>, fields: &[&str]) {
    let mut input = std::mem::take(obj);
    for &key in fields {
        if let Some(value) = input.shift_remove(key) {
            obj.insert(key.to_owned(), value);
        }
    }
    obj.extend(input);
}

fn validate_view(view: &mut Value) -> Option<()> {
    let obj = view.as_object_mut()?;
    label(obj.get("name")?, 100)?;
    let columns = obj.get_mut("columns")?.as_array_mut()?;
    if !(1..=50).contains(&columns.len()) {
        return None;
    }
    let mut ids = HashSet::new();
    let mut bindings = HashSet::new();
    for c in columns {
        schema_order(c.as_object_mut()?, &["id", "type", "value"]);
        let id = label(&c["id"], 128)?;
        let kind = c["type"].as_str()?;
        let value = label(&c["value"], 80)?;
        let binding = match kind {
            "tag" if canonical(value) => value,
            "status" => value,
            "unmatched" => "",
            _ => return None,
        };
        if !ids.insert(id) || !bindings.insert((kind, binding)) {
            return None;
        }
    }
    let filter = obj
        .entry("filter")
        .or_insert_with(|| json!({}))
        .as_object_mut()?;
    let tags = filter
        .entry("tags")
        .or_insert_with(|| json!([]))
        .as_array()?;
    if tags.len() > 50 || tags.iter().any(|v| !v.as_str().is_some_and(canonical)) {
        return None;
    }
    if !matches!(
        filter
            .entry("match")
            .or_insert_with(|| json!("all"))
            .as_str()?,
        "all" | "any"
    ) {
        return None;
    }
    schema_order(filter, &["tags", "match"]);
    for rules in obj
        .entry("sorts")
        .or_insert_with(|| json!({}))
        .as_object()?
        .values()
    {
        let mut seen = HashSet::new();
        for rule in rules.as_array()? {
            let (field, direction) = rule.as_str()?.split_once('-')?;
            if !matches!(field, "priority" | "created" | "updated")
                || !matches!(direction, "asc" | "desc")
                || !seen.insert(field)
            {
                return None;
            }
        }
    }
    schema_order(obj, &["id", "name", "columns", "filter", "sorts"]);
    Some(())
}

fn normalize(mut v: Value) -> Option<Value> {
    let obj = v.as_object_mut()?;
    if obj
        .entry("schema_version")
        .or_insert_with(|| json!(1))
        .as_i64()
        != Some(1)
    {
        return None;
    }
    let default = label(
        obj.entry("default_view_id")
            .or_insert_with(|| json!("default")),
        128,
    )?
    .to_owned();
    let views = obj
        .entry("views")
        .or_insert_with(|| json!([]))
        .as_array_mut()?;
    if views.len() > 30 {
        return None;
    }
    let mut ids = HashSet::new();
    for view in views {
        let id = label(&view["id"], 128)?.to_owned();
        if id == "default" || !ids.insert(id) {
            return None;
        }
        validate_view(view)?;
    }
    if default != "default" && !ids.contains(&default) {
        return None;
    }
    schema_order(obj, &["schema_version", "default_view_id", "views"]);
    Some(v)
}

#[test]
fn persisted_views_follow_schema_order_including_nested_defaults() {
    let input = json!({"extra":42,"views":[{"filter":{"match":"any"},"columns":[{"value":"x","type":"tag","id":"c"}],"name":"n","id":"a"}]});
    assert_eq!(
        normalize(input).unwrap().to_string(),
        r#"{"schema_version":1,"default_view_id":"default","views":[{"id":"a","name":"n","columns":[{"id":"c","type":"tag","value":"x"}],"filter":{"tags":[],"match":"any"},"sorts":{}}],"extra":42}"#
    );
}

pub(super) fn decode(v: &Value) -> Result<Value, FastApiError> {
    normalize(v.clone()).ok_or_else(|| value_error("Invalid board views"))
}

pub(super) struct Change<'a> {
    pub source: &'a str,
    pub target: Option<&'a str>,
}

impl Change<'_> {
    pub fn replace(&self, tags: &Value) -> Value {
        let mut next = vec![];
        for tag in super::request::normalize_tags(tags) {
            let v = if tag == self.source {
                let Some(replacement) = self.target else {
                    continue;
                };
                replacement.to_owned()
            } else {
                tag
            };
            if !next.contains(&v) {
                next.push(v);
            }
        }
        json!(next)
    }

    pub fn apply(&self, config: &mut Value) -> Result<(), &'static str> {
        if normalize(config.clone()).is_none() {
            return Err("Project has invalid board views");
        }
        for view in config["views"].as_array_mut().into_iter().flatten() {
            let mut removed = HashSet::new();
            if let Some(columns) = view["columns"].as_array_mut() {
                columns.retain_mut(|c| {
                    if c["type"] == "tag" && c["value"] == self.source {
                        if let Some(target) = self.target {
                            c["value"] = json!(target);
                        } else {
                            removed.insert(c["id"].as_str().unwrap_or_default().to_owned());
                            return false;
                        }
                    }
                    true
                });
                if columns.is_empty() {
                    return Err("Edit the view before removing its only lane");
                }
            }
            if view.get("filter").is_some() {
                view["filter"]["tags"] = self.replace(&view["filter"]["tags"]);
            }
            if let Some(sorts) = view.get_mut("sorts").and_then(Value::as_object_mut) {
                sorts.retain(|k, _| !removed.contains(k));
            }
        }
        normalize(config.clone()).ok_or("Tag change would create invalid board views")?;
        Ok(())
    }
}

#[test]
fn change_updates_lanes_sorts_and_filters_and_preserves_unknown_fields() {
    let mut config=decode(&json!({"views":[{"id":"kanban","name":"A","extra":true,"columns":[{"id":"a","type":"tag","value":"tag"},{"id":"b","type":"unmatched","value":"Other"}],"sorts":{"a":["created-desc"]},"filter":{"tags":["tag","keep"]}}]})).unwrap();
    Change {
        source: "tag",
        target: None,
    }
    .apply(&mut config)
    .unwrap();
    let view = &config["views"][0];
    assert_eq!(view["extra"], true);
    assert_eq!(view["sorts"], json!({}));
    assert_eq!(view["filter"], json!({"tags":["keep"],"match":"all"}));
    assert_eq!(view["columns"].as_array().unwrap().len(), 1);
    assert!(decode(&json!({"default_view_id":"absent"})).is_err());
}

/// Lock the project first and then its active Issues in id order. The caller
/// writes the catalog with its optimistic version predicate in this transaction.
pub(super) async fn change_tags(
    tx: &mut impl brz_mysql::MysqlTransaction,
    project: &str,
    version: i64,
    actor: i32,
    change: Change<'_>,
) -> brz_mysql::MysqlResult<serde_json::Map<String, Value>> {
    #[derive(brz_mysql::FromMysqlRow)]
    struct Row {
        id: String,
        version: i64,
        metadata: Option<brz_mysql::Json<Value>>,
    }
    let row:Row=tx.fetch_one("SELECT id, version, metadata FROM loop_items WHERE id=? AND resource_type='project' FOR UPDATE",(project,)).await?;
    if row.version != version {
        return Err(super::conflict());
    }
    let mut metadata = row
        .metadata
        .and_then(|v| v.0.as_object().cloned())
        .unwrap_or_default();
    if metadata
        .get("task_provider")
        .and_then(Value::as_str)
        .is_some_and(|v| v != "local")
    {
        return Err(super::rejection(
            "Project tag changes require locally stored Issues".into(),
        ));
    }
    let tags = change.replace(metadata.get("tags").unwrap_or(&Value::Null));
    metadata.insert("tags".into(), tags);
    if let Some(config) = metadata.get_mut("board_views").filter(|v| !v.is_null()) {
        if config["schema_version"] != 1 {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: format!(
                    "{}Upgrade before changing tags in newer board views",
                    super::CONFLICT_PREFIX
                ),
            });
        }
        change
            .apply(config)
            .map_err(|msg| super::rejection(msg.into()))?;
    }
    let items:Vec<Row>=tx.fetch_all("SELECT id, version, metadata FROM loop_items WHERE cloud_project_id=? AND resource_type='task' AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) ORDER BY id FOR UPDATE",(project,)).await?;
    for item in items {
        let Some(brz_mysql::Json(mut doc)) = item.metadata else {
            continue;
        };
        if !super::request::normalize_tags(&doc["tags"])
            .iter()
            .any(|v| v == change.source)
        {
            continue;
        }
        doc["tags"] = change.replace(&doc["tags"]);
        advance_issue_revision(&mut doc, actor);
        let json = crate::json_compat::python_json_value(&doc);
        let result=tx.execute("UPDATE loop_items SET metadata=?, version=version+1, updated_at=now() WHERE id=? AND version=? AND resource_type='task'",(json.as_str(),item.id.as_str(),item.version)).await?;
        if result.rows_affected != 1 {
            return Err(super::conflict());
        }
    }
    Ok(metadata)
}

fn advance_issue_revision(doc: &mut Value, actor: i32) {
    let revision = doc["content_revision"]
        .as_i64()
        .filter(|v| *v > 0)
        .unwrap_or(1)
        .saturating_add(1);
    doc["content_revision"] = json!(revision);
    if !doc["read_revisions"].is_object() {
        doc["read_revisions"] = json!({});
    }
    doc["read_revisions"][actor.to_string()] = json!(revision);
}

#[test]
fn changing_tags_only_advances_the_editors_read_cursor() {
    let mut doc = json!({"content_revision":3,"read_revisions":{"9":2}});
    advance_issue_revision(&mut doc, 7);
    assert_eq!(
        doc,
        json!({"content_revision":4,"read_revisions":{"9":2,"7":4}})
    );
}
