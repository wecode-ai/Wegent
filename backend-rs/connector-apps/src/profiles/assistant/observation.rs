// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Change selectors come from the reviewed offer and are bound to the
//! activation revision. Only fingerprints cross the scheduler boundary.

use brz_http_server::StatusCode;
use brz_json::OpaqueJson;
use brz_mysql::RequestMysql;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

use super::{Invoke, account, invalid};
use crate::{
    ConnectorApp,
    apps_installed::http_tools::HttpTool,
    auth::ReadOnlyRuntimeAccount,
    connector_runtime::service::{call_http_tool, http_definition, tool_session},
    http_compat::FastApiError,
    personal_credentials, profiles,
};

/// A single revision, or a bounded snapshot of objects identified by stable
/// IDs. Collection selectors are relative to each member of the array.
#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(in crate::profiles) struct Change {
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

fn pointer(path: &str) -> bool {
    path.len() <= 128
        && path
            .strip_prefix('/')
            .is_some_and(|p| p.split('/').all(profiles::releases::valid_key))
}

fn upstream_error() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_GATEWAY, "Connector observation failed")
}

fn fingerprint(data: &Value, path: &str) -> Result<String, FastApiError> {
    let value = data.pointer(path).ok_or_else(upstream_error)?;
    let mut hash = Sha256::new();
    match value {
        Value::String(s) if !s.trim().is_empty() && s.len() <= 256 => {
            hash.update(b"string:");
            hash.update(s.as_bytes());
        }
        Value::Number(n) if n.is_i64() || n.is_u64() => {
            hash.update(b"number:");
            hash.update(n.to_string());
        }
        _ => return Err(upstream_error()),
    }
    Ok(format!("{:x}", hash.finalize()))
}

impl Change {
    pub(in crate::profiles) fn valid(&self) -> bool {
        pointer(&self.path)
            && self.id.as_deref().is_none_or(pointer)
            && self.version.as_deref().is_none_or(pointer)
            && (self.version.is_none() || self.id.is_some())
    }

    pub(super) fn mode(&self) -> &'static str {
        if self.version.is_some() {
            "added_or_updated"
        } else if self.id.is_some() {
            "added"
        } else {
            "updated"
        }
    }

    fn snapshot(&self, data: &Value, revision: &str) -> Result<Value, FastApiError> {
        // The site's interactive login can expire while the connector key
        // remains valid. Never treat a login prompt as a new checkpoint.
        if data
            .get("state")
            .is_some_and(|state| state == "login_required")
        {
            return Err(FastApiError::detail(
                StatusCode::PRECONDITION_REQUIRED,
                "Please sign in to the connected site again to resume checks.",
            ));
        }
        let Some(id) = &self.id else {
            return Ok(json!({"revision": revision, "digest": fingerprint(data, &self.path)?}));
        };
        let rows = data
            .pointer(&self.path)
            .and_then(Value::as_array)
            .filter(|rows| rows.len() <= 128)
            .ok_or_else(upstream_error)?;
        let mut items = BTreeMap::new();
        for row in rows {
            let key = fingerprint(row, id)?;
            let version = match &self.version {
                Some(path) => fingerprint(row, path)?,
                None => key.clone(),
            };
            if items.insert(key, version).is_some() {
                return Err(upstream_error());
            }
        }
        Ok(json!({"revision": revision, "items": items}))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hints {
    read_only_hint: bool,
    destructive_hint: bool,
    idempotent_hint: bool,
}

fn eligible(tool: &HttpTool) -> bool {
    tool.annotations
        .as_ref()
        .and_then(|a| a.project::<Hints>())
        .is_some_and(|h| h.read_only_hint && !h.destructive_hint && h.idempotent_hint)
}

#[derive(Serialize)]
pub(super) struct Watch {
    name: String,
    mode: &'static str,
    description: String,
    input_schema: OpaqueJson,
}

pub(super) fn watches(app: &ConnectorApp) -> Vec<Watch> {
    let Some(binding) = profiles::binding(app).and_then(|p| p.assistant.as_ref()) else {
        return Vec::new();
    };
    if binding.changes.is_empty() {
        return Vec::new();
    }
    app.http_tools
        .iter()
        .filter_map(|entry| {
            let tool = entry.project::<HttpTool>()?;
            let change = binding.changes.get(&tool.name)?;
            if !eligible(&tool) {
                return None;
            }
            Some(Watch {
                name: tool.name,
                mode: change.mode(),
                description: tool.description,
                input_schema: tool.input_schema?,
            })
        })
        .collect()
}

#[brz_http_server::post("/api/assistant-connectors/observe")]
async fn observe(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: ReadOnlyRuntimeAccount,
    body: Invoke,
) -> Result<Value, FastApiError> {
    let owner = account(user.id, body.user_id, &body.assistant_id)?;
    let (app, tool) = body.target(&mysql, owner).await?;
    let definition = http_definition(&app, tool)?;
    let change = profiles::binding(&app)
        .and_then(|p| p.assistant.as_ref())
        .and_then(|a| a.changes.get(tool))
        .filter(|_| eligible(&definition))
        .ok_or_else(invalid)?;
    let mut session = tool_session(&mysql, &*user, &app, tool).await?;
    session
        .headers
        .push(("x-wegent-observation".into(), "1".into()));
    let revision = if app.auth_type == "none" {
        personal_credentials::revision(&app, owner, None)
    } else {
        session
            .grant
            .as_ref()
            .and_then(|g| g.connection.personal_revision.clone())
            .ok_or_else(invalid)?
    };
    let response =
        call_http_tool(&mysql, &app, &*user, &definition, &body.arguments, &session).await?;
    let data = response
        .structured_content
        .as_ref()
        .filter(|out| !response.is_error && out["status_code"] == 200)
        .and_then(|out| out.get("data"))
        .ok_or_else(upstream_error)?;
    change.snapshot(data, &revision)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_unrelated_values_are_not_changes() {
        let path = "/fields/updated";
        let read = |stamp, title| {
            fingerprint(&json!({"fields":{"updated":stamp,"title":title}}), path).unwrap()
        };
        assert_eq!(read("1", "A"), read("1", "B"));
        assert_ne!(read("1", "A"), read("2", "A"));
        for invalid in [
            json!({}),
            json!({"fields":{"updated":""}}),
            json!({"fields":{"updated":[]}}),
        ] {
            assert!(fingerprint(&invalid, path).is_err());
        }
    }

    #[test]
    fn expired_browser_login_has_no_checkpoint_or_upstream_details() {
        let change: Change = serde_json::from_value(json!({"path":"/items","id":"/id"})).unwrap();
        let pending = json!({"state":"login_required", "items":[], "message":"private location"});
        let error = change.snapshot(&pending, "r").unwrap_err();
        assert_eq!(error.status(), StatusCode::PRECONDITION_REQUIRED);
        assert_eq!(
            error.detail_message(),
            Some("Please sign in to the connected site again to resume checks.")
        );
    }

    #[test]
    fn collection_snapshot_is_stable_private_and_unambiguous() {
        let change: Change = serde_json::from_value(json!({
            "path":"/data/items", "id":"/id", "version":"/updated"
        }))
        .unwrap();
        let read = |rows| change.snapshot(&json!({"data":{"items":rows}}), "r");
        let first = json!({"id":"private", "updated":1, "title":"private title"});
        let second = json!({"id":3, "updated":"today"});
        let initial = read(json!([first, second])).unwrap();
        assert!(!initial.to_string().contains("private"));
        assert_eq!(initial, read(json!([second, first])).unwrap());
        assert_ne!(initial, read(json!([first])).unwrap());
        assert!(read(json!([first, first])).is_err());
        assert!(read(json!([{"id":1}])).is_err());
        assert!(read(json!({})).is_err());
        assert!(
            read(json!([])).unwrap()["items"]
                .as_object()
                .unwrap()
                .is_empty()
        );
        assert!(!pointer("/"));
        assert!(!pointer("/items/__proto__"));
    }
}
