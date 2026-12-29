// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::plugin_marketplace::is_user_layer;
use super::{AppIpcError, CodexAppServerClient};
use crate::agents::runtime_capabilities::{is_host_mcp_server, validate_native_mcp_server};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use wegent_mcp_runtime::toml_encoding::toml_key_path;

#[derive(Deserialize)]
#[serde(tag = "view", rename_all = "lowercase", deny_unknown_fields)]
enum View<'a> {
    List {},
    Detail { name: &'a str },
    Exists { name: &'a str },
}

fn reserved(name: &str) -> bool {
    is_host_mcp_server(name) || matches!(name, "codex_apps" | "wegent_apps")
}

fn invalid_request() -> AppIpcError {
    AppIpcError::new("bad_request", "Invalid custom MCP request")
}

/// Called inside the native restart gate. Keep batchWrite private to this adapter.
pub(super) async fn request(
    client: &CodexAppServerClient,
    method: &str,
    target: &Value,
    params: Value,
) -> Result<Value, AppIpcError> {
    let failed = |error: String| AppIpcError::new("codex_app_server_request_failed", error);
    match method {
        "config/read" => {
            let response = client
                .request("config/read", json!({"includeLayers": true, "cwd": null}))
                .await
                .map_err(failed)?;
            project(&response, target)
        }
        "config/value/write" => client
            .request("config/batchWrite", native_change(target, params)?)
            .await
            .map_err(failed),
        _ => Err(invalid_request()),
    }
}

fn native_change(target: &Value, mut params: Value) -> Result<Value, AppIpcError> {
    let target = target.as_object().ok_or_else(invalid_request)?;
    let name = target
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty() && !reserved(name))
        .ok_or_else(invalid_request)?;
    let params = params.as_object_mut().ok_or_else(invalid_request)?;
    let value = params.remove("value").ok_or_else(invalid_request)?;
    let version = params
        .remove("expectedVersion")
        .filter(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
        .ok_or_else(invalid_request)?;
    if !params.is_empty() {
        return Err(invalid_request());
    }
    let path = match (target.len(), target.get("field")) {
        (1, None) => {
            if !value.is_null() {
                validate_native_mcp_server(&value).map_err(|_| invalid_request())?;
            }
            toml_key_path(&["mcp_servers", name])
        }
        (2, Some(field)) if field == "enabled" && value.is_boolean() => {
            toml_key_path(&["mcp_servers", name, "enabled"])
        }
        _ => return Err(invalid_request()),
    };
    let mut batch = json!({
        "edits": [{"keyPath": path, "mergeStrategy": "replace"}],
        "expectedVersion": version,
        "reloadUserConfig": true
    });
    batch["edits"][0]["value"] = value;
    Ok(batch)
}

fn invalid_config() -> AppIpcError {
    AppIpcError::new("invalid_mcp_config", "Invalid Codex MCP configuration")
}

fn servers(config: &Value) -> Result<Option<&Map<String, Value>>, AppIpcError> {
    config
        .as_object()
        .ok_or_else(invalid_config)?
        .get("mcp_servers")
        .map(|value| value.as_object().ok_or_else(invalid_config))
        .transpose()
}

fn summaries(servers: Option<&Map<String, Value>>) -> Result<Value, AppIpcError> {
    let mut items = Vec::new();
    for (name, server) in servers.into_iter().flatten() {
        if reserved(name) {
            continue;
        }
        let fields = server.as_object().ok_or_else(invalid_config)?;
        let transport = match (fields.get("command"), fields.get("url")) {
            (Some(Value::String(_)), None) => "stdio",
            (None, Some(Value::String(_))) => "http",
            (None, None) => continue,
            _ => return Err(invalid_config()),
        };
        let enabled = match fields.get("enabled") {
            None => true,
            Some(Value::Bool(enabled)) => *enabled,
            _ => return Err(invalid_config()),
        };
        items.push(json!({"name": name, "enabled": enabled, "transport": transport}));
    }
    Ok(Value::Array(items))
}

/// Keep unrelated config and credentials on the executor side of the renderer IPC boundary.
fn project(response: &Value, projection: &Value) -> Result<Value, AppIpcError> {
    let view = View::deserialize(projection).map_err(|_| invalid_request())?;
    let mut users = response["layers"]
        .as_array()
        .ok_or_else(invalid_config)?
        .iter()
        .filter(|layer| is_user_layer(layer));
    let user = users.next().ok_or_else(invalid_config)?;
    if users.next().is_some() {
        return Err(invalid_config());
    }
    let version = user["version"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(invalid_config)?;
    let local = servers(&user["config"])?;
    let mut result = json!({"version": version});
    match view {
        View::List {} => result["items"] = summaries(local)?,
        View::Detail { name } if !name.trim().is_empty() => {
            result["server"] = match local
                .filter(|_| !reserved(name))
                .and_then(|entries| entries.get(name))
            {
                Some(server) if server.is_object() => server.clone(),
                Some(_) => return Err(invalid_config()),
                None => Value::Null,
            };
        }
        View::Exists { name } if !name.trim().is_empty() => {
            let effective = servers(&response["config"])?;
            result["reserved"] = Value::Bool(reserved(name));
            result["exists"] = Value::Bool(
                local.is_some_and(|entries| entries.contains_key(name))
                    || effective.is_some_and(|entries| entries.contains_key(name)),
            );
        }
        _ => return Err(invalid_request()),
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_only_local_summaries_and_selected_credentials() {
        let selected = json!({
            "url": "https://example.test",
            "http_headers": {"Authorization": "synthetic"},
            "enabled": false
        });
        let response = json!({
            "config": {"mcp_servers": {"inherited": {"command": "system"}}},
            "layers": [
                {
                    "name": {"type": "user", "profile": "other"},
                    "config": {"mcp_servers": {"other": {"command": "other"}}}
                },
                {
                    "name": {"type": "user", "profile": null},
                    "version": "current",
                    "config": {"mcp_servers": {
                        "wework_control": {"command": "host", "env": {"SECRET": "synthetic"}},
                        "wegent_apps": {"url": "https://host.example.test"},
                        "local": {"command": "tool", "env": {"SECRET": "synthetic"}},
                        "x.y/z": selected,
                        "override": {"enabled": false}
                    }}
                }
            ]
        });
        assert_eq!(
            project(&response, &json!({"view": "list"})).unwrap(),
            json!({
                "version": "current", "items": [
                    {"name": "local", "enabled": true, "transport": "stdio"},
                    {"name": "x.y/z", "enabled": false, "transport": "http"}
                ]
            })
        );
        for (name, expected) in [
            ("x.y/z", selected),
            ("inherited", Value::Null),
            ("wework_control", Value::Null),
            ("wegent_apps", Value::Null),
        ] {
            assert_eq!(
                project(&response, &json!({"view": "detail", "name": name})).unwrap(),
                json!({"version": "current", "server": expected})
            );
        }
        for (name, exists, reserved) in [
            ("x.y/z", true, false),
            ("inherited", true, false),
            ("other", false, false),
            ("wework_control", true, true),
            ("codex_apps", false, true),
        ] {
            assert_eq!(
                project(&response, &json!({"view": "exists", "name": name})).unwrap(),
                json!({"version": "current", "exists": exists, "reserved": reserved})
            );
        }
    }

    #[test]
    fn native_changes_are_versioned_and_scoped_to_one_custom_server() {
        let target = json!({"name": "a.b"});
        let change = |value: Value| json!({"expectedVersion":"v1", "value":value});
        let remove = change(Value::Null);
        let enabled = json!({"name": "a.b", "field": "enabled"});
        assert_eq!(
            native_change(&enabled, change(json!(false))).unwrap(),
            json!({
                "expectedVersion":"v1", "reloadUserConfig":true,
                "edits":[{"keyPath":r#"mcp_servers."a.b".enabled"#, "mergeStrategy":"replace", "value":false}]
            })
        );
        for value in [
            Value::Null,
            json!({"command": "local"}),
            json!({"url":"https://example.test"}),
        ] {
            let batch = native_change(&target, change(value.clone())).unwrap();
            assert_eq!(batch["edits"][0]["keyPath"], r#"mcp_servers."a.b""#);
            assert_eq!(batch["edits"][0]["value"], value);
        }
        for name in [
            "",
            "wework_control",
            "wework_browser",
            "codex_apps",
            "wegent_apps",
        ] {
            assert!(native_change(&json!({"name":name}), remove.clone()).is_err());
        }
        assert!(native_change(&enabled, remove.clone()).is_err());
        assert!(native_change(&json!({"name":"a", "field":"tools"}), remove).is_err());
        assert!(native_change(&target, json!({"value":null})).is_err());
        assert!(native_change(&target, change(json!({"enabled":true}))).is_err());
        assert!(native_change(
            &target,
            json!({"expectedVersion":"v1","value":null,"keyPath":"plugins"})
        )
        .is_err());
        assert!(!super::super::is_allowed_plugin_app_server_method(
            "config/batchWrite"
        ));
    }

    #[test]
    fn rejects_invalid_views_and_unversioned_or_malformed_configuration() {
        let mut response = json!({
            "config": {},
            "layers": [{"name": {"type": "user"}, "config": {}, "version": "empty"}]
        });
        let list = json!({"view": "list"});
        assert_eq!(
            project(&response, &list).unwrap(),
            json!({"version": "empty", "items": []})
        );
        for view in [
            json!({"view": "detail"}),
            json!({"view": "exists", "name": ""}),
            json!({"view": "unknown"}),
        ] {
            assert_eq!(project(&response, &view).unwrap_err().code, "bad_request");
        }
        response["layers"][0]["version"] = Value::Null;
        assert!(project(&response, &list).is_err());
        response["layers"][0]["version"] = json!("current");
        response["layers"][0]["config"]["mcp_servers"] = json!([]);
        assert!(project(&response, &list).is_err());
    }
}
