// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use serde_json::Map;

pub(super) struct Update(Map<String, Value>);

fn invalid(field: &str) -> FastApiError {
    FastApiError::validation(
        json!([{"loc":["body",field],"type":"value_error","msg":"Invalid publication setting"}]),
    )
}
pub(super) fn strings(value: &Value) -> Result<Vec<String>, FastApiError> {
    if value.is_null() {
        return Ok(vec![]);
    }
    serde_json::from_value(value.clone()).map_err(|_| invalid("target_groups"))
}
fn normalized_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tags.iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .take(20)
        .map(|s| s.chars().take(50).collect())
        .collect()
}

impl Update {
    // Distinguish omitted fields from explicit null (model_dump(exclude_unset=True)).
    pub(super) fn parse(body: Value) -> Result<Self, FastApiError> {
        let Value::Object(mut fields) = body else {
            return Err(invalid("body"));
        };
        if let Some(examples) = fields.get_mut("example_conversations") {
            super::super::examples::normalize(examples)?;
        }
        for (key, value) in &fields {
            if value.is_null() {
                continue;
            }
            let valid = match key.as_str() {
                "allow_personal_install" | "allow_group_install" => value.is_boolean(),
                "status" => matches!(value.as_str(), Some("published" | "archived")),
                "display_name" | "version" => value.as_str().is_some_and(|s| {
                    !s.is_empty() && s.chars().count() <= if key == "version" { 50 } else { 100 }
                }),
                "description" | "icon" => value.is_string(),
                "tags" | "target_groups" => value.as_array().is_some_and(|a| {
                    a.len() <= if key == "tags" { 20 } else { 100 }
                        && a.iter().all(Value::is_string)
                }),
                "example_conversations" => value
                    .as_array()
                    .is_some_and(|a| a.len() <= 10 && a.iter().all(Value::is_object)),
                _ => true,
            };
            if !valid {
                return Err(invalid(key));
            }
        }
        Ok(Self(fields))
    }

    pub(super) async fn apply(
        self,
        mysql: &impl brz_mysql::Mysql,
        kind: &str,
        document: &Value,
        cap: &mut Value,
    ) -> Result<Option<Vec<String>>, FastApiError> {
        let fields = self.0;
        if kind == "Template"
            && fields
                .get("version")
                .is_some_and(|v| *v != document["spec"]["version"])
        {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Template version does not match",
            ));
        }
        let map = cap.as_object_mut().ok_or_else(internal_error_body)?;
        map.shift_remove("listingName");
        for (from, to) in [
            ("display_name", "displayName"),
            ("description", "description"),
            ("icon", "icon"),
            ("version", "version"),
            ("allow_personal_install", "allowPersonalInstall"),
            ("allow_group_install", "allowGroupInstall"),
        ] {
            if let Some(value) = fields.get(from) {
                map.insert(to.into(), value.clone());
            }
        }
        if kind == "Skill" {
            map.shift_remove("description");
            map.shift_remove("version");
        }
        let new_publication = fields.get("status").is_some_and(|s| s == "published")
            && cap["publishStatus"] != "published";
        let catalog = matches!(kind, "Team" | "Skill");
        if fields.contains_key("tags") || (catalog && new_publication) {
            let previous = strings(&cap["tags"])?;
            let mut tags = Vec::new();
            for val in strings(fields.get("tags").unwrap_or(&cap["tags"]))? {
                let tag = val.trim();
                if !tag.is_empty() && !tags.iter().any(|s| s == tag) {
                    tags.push(tag.to_owned())
                }
            }
            if catalog {
                let required = fields.get("status").unwrap_or(&cap["publishStatus"]) == "published";
                validate_tags(mysql, &tags, &previous, required).await?;
            }
            cap["tags"] = json!(normalized_tags(tags));
        }
        let groups = fields
            .get("target_groups")
            .map(strings)
            .transpose()?
            .map(normalize_group_names);
        if let Some(groups) = &groups {
            if !groups.is_empty() {
                cap["allowGroupInstall"] = json!(true);
            }
            if kind == "Team" {
                cap.as_object_mut()
                    .ok_or_else(internal_error_body)?
                    .shift_remove("targetGroups");
            } else {
                cap["targetGroups"] = json!(groups);
            }
        }
        if let Some(status) = fields.get("status") {
            cap["publishStatus"] = status.clone();
            cap["visibility"] = json!(if status == "published" {
                "public"
            } else {
                "private"
            });
        }
        if let Some(examples) = fields.get("example_conversations") {
            if kind == "Team" {
                if !cap["marketplace"].is_object() {
                    cap["marketplace"] = json!({});
                }
                cap["marketplace"]["exampleConversations"] = examples.clone();
            } else if examples.as_array().is_some_and(|v| !v.is_empty()) {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Example conversations are only supported for Agents",
                ));
            }
        }
        Ok(groups)
    }
}

pub(crate) async fn validate_tags(
    mysql: &impl brz_mysql::Mysql,
    tags: &[String],
    previous: &[String],
    required: bool,
) -> Result<(), FastApiError> {
    let bad = |msg: &str| FastApiError::detail(StatusCode::BAD_REQUEST, msg.to_owned());
    if tags.is_empty() && required {
        return Err(bad("At least one marketplace tag is required"));
    }
    if tags.len() > 3 {
        return Err(bad("A resource can have at most 3 marketplace tags"));
    }
    let configured = crate::marketplace_tags::get_config(mysql).await?;
    let mut unknown = vec![];
    let mut disabled = vec![];
    for tag in tags {
        match configured.items.iter().find(|item| item.id == *tag) {
            None => unknown.push(tag.as_str()),
            Some(item) if !item.enabled && !previous.contains(tag) => disabled.push(tag.as_str()),
            _ => {}
        }
    }
    if !unknown.is_empty() {
        return Err(bad(&format!(
            "Unknown marketplace tags: {}",
            unknown.join(", ")
        )));
    }
    if !disabled.is_empty() {
        return Err(bad(&format!(
            "Disabled marketplace tags cannot be selected: {}",
            disabled.join(", ")
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    #[test]
    fn tags_are_unique_before_truncation() {
        let tags = normalized_tags(vec![" Test ".into(), "test".into(), "图".repeat(70)]);
        assert_eq!(tags, vec!["Test".to_owned(), "图".repeat(50)]);
    }

    #[tokio::test]
    async fn archived_skill_keeps_requested_groups_and_source_metadata() {
        let db = KindQueryCapture::default();
        let doc = json!({"spec":{"version":"1.2.3","description":"kept"}});
        let mut cap = json!({"listingName":"old", "description":"old", "version":"0.9", "tags":["sample"], "publishedBy":7});
        let update = Update::parse(json!({
            "status":"archived", "target_groups":[" first ", "default", "first", "second"],
            "allow_personal_install":false, "allow_group_install":false
        }))
        .unwrap();
        let groups = update.apply(&db, "Skill", &doc, &mut cap).await.unwrap();
        assert_eq!(groups.unwrap(), ["first", "second"]);
        assert_eq!(
            cap,
            json!({"tags":["sample"],"publishedBy":7,"allowPersonalInstall":false,
            "allowGroupInstall":true,"targetGroups":["first","second"],
            "publishStatus":"archived","visibility":"private"})
        );
        assert!(db.queries().is_empty());
    }

    #[tokio::test]
    async fn omitted_target_groups_preserve_grants_but_explicit_null_clears_them() {
        let db = KindQueryCapture::default();
        let mut cap = json!({"targetGroups":["group"]});
        let keep = Update::parse(json!({"display_name":"Renamed"})).unwrap();
        assert!(
            keep.apply(&db, "Skill", &Value::Null, &mut cap)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(cap["targetGroups"], json!(["group"]));
        let clear = Update::parse(json!({"target_groups":null})).unwrap();
        assert_eq!(
            clear
                .apply(&db, "Skill", &Value::Null, &mut cap)
                .await
                .unwrap(),
            Some(Vec::new())
        );
        assert_eq!(cap["targetGroups"], json!([]));
        assert!(Update::parse(json!({"status":"unknown"})).is_err());
        assert!(Update::parse(json!({"target_groups":vec!["x";101]})).is_err());
    }
}
