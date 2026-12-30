// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ApiResult, FastApiError, Hook, StatusCode, catalog, invalid, text};
use crate::board_snapshot::repository::ProjectRow;
use serde_json::{Value, json};
use url::Url;
use wegent_connector_apps::{ConnectorCredentialError, connected_access_token};

pub(super) struct Settings {
    pub name: String,
    pub status: String,
    pub source: String,
    pub metadata: Value,
    pub due: Option<String>,
}

fn field<'a>(v: &'a Value, camel: &str, snake: &str) -> &'a Value {
    v.get(camel).unwrap_or(&v[snake])
}

fn string(value: &Value, min: usize, max: usize) -> ApiResult<&str> {
    if value.is_null() {
        return Ok("");
    }
    value
        .as_str()
        .filter(|s| (min..=max).contains(&s.chars().count()))
        .map(str::trim)
        .ok_or_else(|| invalid("Invalid event subscription field"))
}

fn parse_url(value: &str, message: &str) -> ApiResult<Url> {
    Url::parse(value)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
        .ok_or_else(|| invalid(message))
}

fn resource(source: &catalog::Source, value: &Value, project: &str) -> ApiResult<Value> {
    if !value.is_object() {
        return Err(invalid("Observed resource is required"));
    }
    let kind = string(field(value, "resourceType", "resource_type"), 0, 64)?;
    let expected = source.resource_types[0];
    if !kind.is_empty() && kind != expected {
        return Err(invalid(format!(
            "{} does not support resource type {kind}",
            source.source_type
        )));
    }
    let instance = string(field(value, "instanceUrl", "instance_url"), 0, 500)?;
    let mut base = if instance.is_empty() {
        String::new()
    } else {
        parse_url(instance, "Event source instance URL must use HTTP or HTTPS")?
            .origin()
            .ascii_serialization()
    };
    let url = string(&value["url"], 0, 2000)?;
    let mut path = string(&value["path"], 0, 1000)?
        .trim_matches('/')
        .to_owned();
    if !url.is_empty() {
        let parsed = parse_url(url, "Observed resource URL must use HTTP or HTTPS")?;
        if base.is_empty() {
            base = parsed.origin().ascii_serialization();
        }
        if path.is_empty() {
            path = parsed.path().trim_matches('/').to_owned();
        }
    }
    let path = path.strip_suffix(".git").unwrap_or(&path);
    let mut id = string(field(value, "externalId", "external_id"), 0, 500)?.to_owned();
    match source.source_type {
        "github" | "gitlab" => {
            if base.is_empty() {
                base = format!("https://{}.com", source.source_type);
            }
            if path.split('/').filter(|v| !v.is_empty()).nth(1).is_none() {
                return Err(invalid(
                    "Repository resource requires an owner and repository path",
                ));
            }
            if id.is_empty() {
                id = if source.source_type == "github" {
                    path.to_lowercase()
                } else {
                    path.into()
                };
            }
        }
        "wework" if id != project => {
            return Err(invalid(
                "Wework subscriptions can only observe their owning project",
            ));
        }
        _ if id.is_empty() => id = if path.is_empty() { url } else { path }.into(),
        _ => {}
    }
    if id.is_empty() {
        return Err(invalid("Observed resource requires a stable external_id"));
    }
    let url = if !url.is_empty() {
        Some(url.to_owned())
    } else if !base.is_empty() && !path.is_empty() {
        Some(format!("{base}/{path}"))
    } else {
        None
    };
    let display = string(field(value, "displayName", "display_name"), 0, 255)?;
    let display = if !display.is_empty() {
        display
    } else if !path.is_empty() {
        path
    } else {
        &id
    };
    Ok(
        json!({"resource_type":expected,"instance_url":base,"external_id":id,"path":path,"url":url,"display_name":display}),
    )
}

pub(super) fn parse(body: &Value, old: Option<&Hook>, project: &str) -> ApiResult<Settings> {
    let mut meta = old
        .and_then(|r| r.metadata.as_ref())
        .map(|v| v.0.clone())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({"schema_version":1,"health":{"status":"pending"}}));
    if let Some(row) = old {
        let version = body["version"]
            .as_i64()
            .filter(|v| *v > 0)
            .ok_or_else(|| invalid("Invalid subscription version"))?;
        if version != row.version {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Event subscription changed",
            ));
        }
    }
    let source = if let Some(row) = old {
        text(&meta["source_type"]).or(row.source.as_deref())
    } else {
        text(field(body, "sourceType", "source_type"))
    };
    let def = catalog::SOURCES
        .iter()
        .find(|d| Some(d.source_type) == source)
        .ok_or_else(|| invalid("Unknown event source"))?;
    let source = def.source_type;
    let mode = field(body, "collectionMode", "collection_mode");
    let mode = if mode.is_null() && old.is_some() {
        text(&meta["collection_mode"]).unwrap_or("webhook")
    } else {
        mode.as_str()
            .ok_or_else(|| invalid("Invalid collection mode"))?
    }
    .to_owned();
    if !def.collection_modes.contains(&mode.as_str()) {
        return Err(invalid(format!("{source} does not support {mode}")));
    }
    if old.is_none() || !body["resource"].is_null() {
        meta["resource"] = resource(def, &body["resource"], project)?;
    }
    if old.is_none() || body.get("credentialRef").is_some() || body.get("credential_ref").is_some()
    {
        let credential = field(body, "credentialRef", "credential_ref");
        string(credential, 1, 255)?;
        meta["credential_ref"] = credential.clone();
    }
    if matches!(
        text(&meta["credential_ref"]).map(str::trim),
        Some("machine-cli" | "local-cli")
    ) {
        return Err(invalid(
            "Machine CLI credentials are reserved for branch collectors",
        ));
    }
    let name = if body["name"].is_null() {
        old.and_then(|h| h.name.as_deref())
            .ok_or_else(|| invalid("name is required"))?
    } else {
        string(&body["name"], 1, 100)?
    };
    let status = if old.is_none() {
        "active"
    } else if body["status"].is_null() {
        old.and_then(|h| h.status.as_deref()).unwrap_or("disabled")
    } else {
        body["status"]
            .as_str()
            .filter(|s| matches!(*s, "active" | "disabled"))
            .ok_or_else(|| invalid("Invalid subscription status"))?
    };
    let interval = field(body, "pollIntervalSeconds", "poll_interval_seconds");
    if !interval.is_null() && !interval.as_i64().is_some_and(|v| (60..=86400).contains(&v)) {
        return Err(invalid("Invalid polling interval"));
    }
    let mut due = None;
    if matches!(mode.as_str(), "hybrid" | "poll") {
        let seconds = interval
            .as_i64()
            .or_else(|| {
                meta["poll"]["interval_seconds"]
                    .as_i64()
                    .filter(|n| (60..=86400).contains(n))
            })
            .unwrap_or(300);
        if !meta["poll"].is_object() {
            meta["poll"] = json!({"cursor":null,"failure_count":0});
        }
        meta["poll"]["interval_seconds"] = json!(seconds);
        if status == "active" {
            let date = crate::project_store::database_timestamp(chrono::Utc::now().naive_utc())
                + chrono::Duration::seconds(seconds);
            due = Some(date.format("%Y-%m-%d %H:%M:%S").to_string());
        }
    } else {
        if old.is_none() && !interval.is_null() {
            return Err(invalid(
                "poll_interval_seconds requires poll or hybrid mode",
            ));
        }
        meta["poll"] = Value::Null;
    }
    meta["source_type"] = json!(source);
    meta["collection_mode"] = json!(mode);
    Ok(Settings {
        name: name.into(),
        status: status.into(),
        source: source.into(),
        metadata: meta,
        due,
    })
}

pub(super) async fn validate(
    mysql: &impl brz_mysql::Mysql,
    key: &str,
    project: &ProjectRow,
    owner: i64,
    settings: &Settings,
) -> ApiResult<()> {
    if settings.metadata["poll"].is_null() {
        return Ok(());
    }
    let slug = text(&settings.metadata["credential_ref"])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("Polling requires a credential reference"))?;
    if slug == "project-provider" {
        if project.task_provider() != settings.source {
            return Err(invalid("Project provider does not match the event source"));
        }
        let config = project
            .provider_config()
            .and_then(|raw| serde_json::from_str(raw.get()).ok())
            .unwrap_or_default();
        crate::polling_provider_token(key, &settings.source, &config).map_err(invalid)?;
    } else {
        connected_access_token(mysql, slug, owner)
            .await
            .map_err(|e| match e {
                ConnectorCredentialError::Lookup => FastApiError::internal(),
                ConnectorCredentialError::NotConnected => {
                    invalid(format!("Connector credential '{slug}' is not connected"))
                }
                ConnectorCredentialError::Expired => {
                    invalid(format!("Connector credential '{slug}' has expired"))
                }
                _ => invalid(format!("Connector credential '{slug}' is unavailable")),
            })?;
    }
    Ok(())
}
