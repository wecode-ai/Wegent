// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Normalize alias spellings and retain patch field presence separately from null.
use super::*;
use crate::cloud_projects::{runner_selection::policy, write_input::integer};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct Input {
    pub version: Option<i32>,
    pub name: Option<String>,
    pub runtime: Option<String>,
    pub wegent_team_id: Option<i64>,
    pub model: Option<String>,
    pub model_type: Option<String>,
    pub model_options: Option<HashMap<String, String>>,
    pub system_prompt: Option<String>,
    pub capability_description: Option<String>,
    pub capability_mode: Option<String>,
    pub execution_policy: Option<Value>,
    pub model_policy: Option<Value>,
    pub status: Option<String>,
    pub visibility: Option<String>,
    pub share_with_workspace: bool,
    pub share_with_project: bool,
    pub execution_environment: Option<String>,
    pub execution_mode: Option<String>,
    pub execution_device_id: Option<String>,
    pub workspace_binding: Option<Value>,
    pub local_project_id: Option<i32>,
    pub max_concurrent_executions: Option<i32>,
    pub workspace_policy: Option<String>,
    pub default_runtime_profile_id: Option<String>,
    plugins: Option<Vec<Plugin>>,
    additional_skills: Option<Vec<Skill>>,
    mcp_servers: Option<serde_json::Map<String, Value>>,
    #[serde(skip)]
    pub fields: HashSet<String>,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Plugin {
    id: String,
    #[serde(alias = "plugin_name")]
    plugin_name: String,
    #[serde(alias = "marketplace_id")]
    marketplace_id: String,
    #[serde(alias = "display_name")]
    display_name: String,
}
#[derive(Deserialize, serde::Serialize)]
struct Skill {
    name: String,
    #[serde(default = "default_namespace")]
    namespace: String,
}
fn default_namespace() -> String {
    "default".into()
}

const FIELDS: &[&str] = &[
    "version",
    "name",
    "runtime",
    "wegent_team_id",
    "model",
    "model_type",
    "model_options",
    "system_prompt",
    "capability_description",
    "capability_mode",
    "execution_policy",
    "model_policy",
    "status",
    "visibility",
    "share_with_workspace",
    "share_with_project",
    "execution_environment",
    "execution_mode",
    "execution_device_id",
    "workspace_binding",
    "local_project_id",
    "max_concurrent_executions",
    "workspace_policy",
    "default_runtime_profile_id",
    "plugins",
    "additional_skills",
    "mcp_servers",
];
fn camel(key: &str) -> String {
    let mut parts = key.split('_');
    let mut key = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let mut chars = part.chars();
        if let Some(c) = chars.next() {
            key.push(c.to_ascii_uppercase());
            key.push_str(chars.as_str());
        }
    }
    key
}
fn invalid(field: &str, message: &str, input: &Value) -> FastApiError {
    FastApiError::request_validation(
        json!([{"type":"value_error","loc":["body",camel(field)],"msg":message,"input":input}]),
    )
}

fn validate_binding(binding: &mut Value) -> Result<(), FastApiError> {
    let error = |message: &str, input: &Value| invalid("workspace_binding", message, input);
    for (key, alias) in [
        ("project_id", "projectId"),
        ("device_workspace_id", "deviceWorkspaceId"),
        ("device_id", "deviceId"),
        ("runtime_project_key", "runtimeProjectKey"),
    ] {
        if let Some(value) = binding
            .get(alias)
            .or_else(|| binding.get(key))
            .filter(|v| !v.is_null())
        {
            if matches!(key, "project_id" | "device_workspace_id") {
                let id = integer(value)
                    .filter(|id| *id > 0)
                    .ok_or_else(|| error("Invalid workspace identifier", binding))?;
                binding[alias] = json!(id);
            } else if !value.as_str().is_some_and(|s| {
                !s.is_empty() && s.chars().count() <= if key == "device_id" { 100 } else { 255 }
            }) {
                return Err(error("Invalid workspace identity", binding));
            } else {
                binding[alias] = value.clone();
            }
        }
    }
    let project = !binding["projectId"].is_null();
    let workspace = !binding["deviceWorkspaceId"].is_null();
    let device = !binding["deviceId"].is_null();
    let key = !binding["runtimeProjectKey"].is_null();
    match binding["type"].as_str() {
        Some("backend_project") if project && !key => Ok(()),
        Some("device_project") if device && key && !project && !workspace => Ok(()),
        Some("standalone") if !(device || key || project || workspace) => Ok(()),
        _ => Err(error("Invalid workspace binding", binding)),
    }
}

impl Input {
    pub fn parse(mut body: Value, create: bool) -> Result<Self, FastApiError> {
        let Some(obj) = body.as_object_mut() else {
            return Err(invalid("body", "Input should be a valid dictionary", &body));
        };
        for &key in FIELDS {
            let alias = camel(key);
            if alias != key
                && let Some(v) = obj.remove(&alias)
            {
                obj.insert(key.to_owned(), v);
            }
        }
        obj.retain(|k, _| {
            FIELDS.contains(&k.as_str()) && (!create || !matches!(k.as_str(), "version" | "status"))
        });
        for key in [
            "version",
            "wegent_team_id",
            "local_project_id",
            "max_concurrent_executions",
        ] {
            if let Some(n) = obj.get(key).and_then(integer) {
                obj.insert(key.into(), json!(n));
            }
        }
        if let Some(raw) = obj.get_mut("share_with_workspace") {
            let parsed = match raw.as_str().map(str::to_ascii_lowercase).as_deref() {
                Some("true" | "1" | "t" | "on" | "yes" | "y") => Some(true),
                Some("false" | "0" | "f" | "off" | "no" | "n") => Some(false),
                None => integer(raw).filter(|&v| matches!(v, 0 | 1)).map(|v| v == 1),
                _ => None,
            };
            if let Some(v) = parsed {
                *raw = Value::Bool(v);
            }
        }
        if let Some(binding) = obj.get_mut("workspace_binding").filter(|v| !v.is_null()) {
            validate_binding(binding)?;
        }
        let required = if create { "name" } else { "version" };
        if !obj.contains_key(required) {
            return Err(FastApiError::request_validation(
                json!([{"type":"missing","loc":["body",required],"msg":"Field required","input":body}]),
            ));
        }
        for (key, allowed) in [
            ("runtime", &["codex", "claude_code", "acp", "wegent"][..]),
            ("model_type", &["public", "user", "group", "runtime"]),
            ("capability_mode", &["follow_device", "manual"]),
            ("status", &["active", "archived"]),
            ("visibility", &["public", "private", "creator_admin"]),
            ("execution_mode", &["auto", "manual_approval"]),
            ("execution_environment", &["local", "cloud"]),
            ("workspace_policy", &["project", "git_worktree"]),
        ] {
            if let Some(v) = obj.get(key)
                && !(v.is_null() && (!create || key == "model_type"))
                && !v.as_str().is_some_and(|s| allowed.contains(&s))
            {
                return Err(invalid(key, "Invalid choice", v));
            }
        }
        for (key, max) in [
            ("name", 100),
            ("model", 255),
            ("system_prompt", 20000),
            ("capability_description", 2000),
            ("execution_device_id", 100),
            ("default_runtime_profile_id", 64),
        ] {
            if let Some(s) = obj.get(key).and_then(Value::as_str)
                && (s.chars().count() > max || key == "name" && s.is_empty())
            {
                return Err(invalid(key, "Invalid string length", &obj[key]));
            }
        }
        if create {
            for field in [
                "name",
                "system_prompt",
                "capability_description",
                "plugins",
                "additional_skills",
                "mcp_servers",
                "model_options",
                "max_concurrent_executions",
            ] {
                if obj.get(field) == Some(&Value::Null) {
                    return Err(invalid(field, "Value may not be null", &Value::Null));
                }
            }
        }
        let fields = obj.keys().cloned().collect();
        let mut request: Self = serde_json::from_value(body)
            .map_err(|e| invalid("body", &e.to_string(), &Value::Null))?;
        request.fields = fields;
        request.validate()?;
        Ok(request)
    }
    fn validate(&mut self) -> Result<(), FastApiError> {
        if self.fields.contains("version") && self.version.unwrap_or_default() < 1 {
            return Err(invalid(
                "version",
                "Input should be greater than or equal to 1",
                &json!(self.version),
            ));
        }
        if self.wegent_team_id.is_some_and(|v| v < 1) {
            return Err(invalid(
                "wegent_team_id",
                "Invalid Team ID",
                &json!(self.wegent_team_id),
            ));
        }
        if self
            .max_concurrent_executions
            .is_some_and(|v| !(1..=20).contains(&v))
        {
            return Err(invalid(
                "max_concurrent_executions",
                "Invalid concurrency",
                &json!(self.max_concurrent_executions),
            ));
        }
        if let Some(v) = &mut self.execution_policy {
            policy(v, true)?;
        }
        if let Some(v) = &mut self.model_policy {
            policy(v, false)?;
        }
        if let Some(plugins) = &self.plugins
            && (plugins.len() > 50
                || plugins.iter().any(|p| {
                    [&p.id, &p.plugin_name, &p.display_name, &p.marketplace_id]
                        .into_iter()
                        .any(|s| s.is_empty() || s.chars().count() > 255)
                }))
        {
            return Err(invalid("plugins", "Invalid plugin", &json!(plugins)));
        }
        if let Some(skills) = &self.additional_skills
            && (skills.len() > 100
                || skills.iter().any(|s| {
                    [&s.name, &s.namespace].into_iter().any(|v| {
                        v.len() > 255
                            || !v.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                            || !v
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    })
                }))
        {
            return Err(invalid(
                "additional_skills",
                "Invalid skill",
                &json!(skills),
            ));
        }
        Ok(())
    }
    pub fn changes_execution(&self) -> bool {
        self.fields.iter().any(|k| {
            !matches!(
                k.as_str(),
                "name"
                    | "version"
                    | "status"
                    | "capability_description"
                    | "share_with_workspace"
                    | "share_with_project"
            )
        })
    }

    pub fn metadata(&self, mut meta: Value, creator: bool) -> Result<Value, FastApiError> {
        let create = self.version.is_none();
        if create {
            meta = json!({
                "authorization_version": if self.share_with_project { 3 } else { 2 },
                "runtime": "codex",
                "wegent_team_id": null,
                "model": null,
                "model_type": null,
                "model_options": {},
                "system_prompt": "",
                "capability_mode": "follow_device",
                "execution_policy": null,
                "model_policy": null,
                "visibility": "public",
                "execution_environment": "local",
                "execution_mode": "auto",
                "max_concurrent_executions": 1,
                "workspace_policy": "git_worktree",
                "default_runtime_profile_id": null,
                "plugins": [],
                "additional_skills": [],
                "mcp_servers": {}
            });
        }
        if meta["runtime"] == "external"
            && self
                .fields
                .iter()
                .any(|k| !matches!(k.as_str(), "name" | "version" | "status"))
        {
            return Err(unprocessable(
                "External agents use their own connection settings",
            ));
        }
        let runtime = self
            .runtime
            .as_deref()
            .or_else(|| meta["runtime"].as_str())
            .unwrap_or("codex")
            .to_owned();
        meta["runtime"] = json!(runtime);
        if self.fields.contains("wegent_team_id") || runtime != "wegent" && !create {
            meta["wegent_team_id"] = if runtime == "wegent" || create {
                json!(self.wegent_team_id)
            } else {
                Value::Null
            };
        }
        if runtime == "wegent" && !create && self.status.as_deref() != Some("archived") {
            meta.as_object_mut().unwrap().remove("workspace_binding");
            meta["default_runtime_profile_id"] = Value::Null;
        }
        // Patch fields whose null means "leave unchanged" are distinct from
        // nullable fields whose explicit null clears an existing value.
        macro_rules! copy_some {
            ($($k:ident),*) => {
                $(if let Some(v) = &self.$k { meta[stringify!($k)] = json!(v); })*
            }
        }
        macro_rules! copy_present {
            ($($k:ident),*) => {
                $(if self.fields.contains(stringify!($k)) { meta[stringify!($k)] = json!(self.$k); })*
            }
        }
        copy_some!(
            system_prompt,
            plugins,
            additional_skills,
            capability_mode,
            visibility,
            execution_mode,
            max_concurrent_executions,
            workspace_policy
        );
        copy_present!(default_runtime_profile_id, execution_policy, model_policy);
        if runtime != "wegent" || create {
            copy_present!(model, model_type, execution_environment);
            if self.fields.contains("model_options") {
                meta["model_options"] = self
                    .model_options
                    .as_ref()
                    .map_or_else(|| json!({}), |v| json!(v));
            }
        }
        if let Some(servers) = &self.mcp_servers {
            let mut incoming = servers.clone();
            if !creator {
                for (name, cfg) in &mut incoming {
                    if cfg.as_object().is_some_and(|o| o.is_empty())
                        && let Some(prev) = meta["mcp_servers"].get(name)
                    {
                        *cfg = prev.clone();
                    }
                }
            }
            meta["mcp_servers"] = Value::Object(incoming);
        }
        if !create && self.changes_policy() {
            if meta["execution_policy"].is_null() || meta["model_policy"].is_null() {
                return Err(unprocessable(
                    "Environment and model policies must be configured together",
                ));
            }
            meta.as_object_mut()
                .unwrap()
                .remove("routing_configuration_required");
        }
        if self.status.as_deref() == Some("active") {
            meta.as_object_mut()
                .unwrap()
                .remove("permission_migration_reason");
        }
        Ok(meta)
    }
    pub fn changes_policy(&self) -> bool {
        self.fields.contains("execution_policy") || self.fields.contains("model_policy")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_identity_is_validated_before_team_specific_logic() {
        let parsed = Input::parse(json!({"name":"Example","runtime":"wegent","shareWithWorkspace":"on","workspaceBinding":{"type":"backend_project","project_id":"3"}}),true).unwrap();
        assert!(parsed.share_with_workspace);
        assert_eq!(parsed.workspace_binding.unwrap()["projectId"], 3);
        assert!(
            Input::parse(
                json!({"version":1,"workspaceBinding":{"type":"standalone","deviceId":"x"}}),
                false
            )
            .is_err()
        );
    }

    #[test]
    fn acp_supports_device_models_for_both_create_and_update() {
        for create in [true, false] {
            let mut body = json!({
                "name": "Example", "version": 1, "runtime":"acp",
                "executionPolicy":{"mode":"fixed","environment_id":"17"},
                "modelPolicy":{"mode":"fixed","model":{
                    "runtime":"acp", "provider":"local", "model_id":"example"
                }}
            });
            let input = Input::parse(body.clone(), create).unwrap();
            let metadata = input.metadata(json!({}), true).unwrap();
            assert_eq!(native_shell(&metadata["runtime"]), Some("ACP"));
            body["modelPolicy"]["model"]["source"] = json!("cloud");
            body["modelPolicy"]["model"]["cloud_model"] = json!({
                "name":"example", "namespace":"default","type":"public","resource_user_id":0
            });
            let error = Input::parse(body, create).err().unwrap();
            assert_eq!(
                error.body_json()["errors"][0]["loc"],
                json!(["body", "modelPolicy", "model"])
            );
        }
    }

    #[test]
    fn aliases_and_nullable_policies_are_round_trippable() {
        let input = Input::parse(
            json!({
                "name": "Example",
                "executionPolicy": {
                    "mode": "user_select"
                },
                "model_policy": {
                    "mode": "user_select"
                },
                "additionalSkills": [
                    {
                        "name": "docs"
                    }
                ]
            }),
            true,
        )
        .unwrap();
        let metadata = input.metadata(Value::Null, true).unwrap();
        assert_eq!(
            metadata["execution_policy"],
            json!({"mode":"user_select","environment_id":null})
        );
        assert_eq!(
            metadata["model_policy"],
            json!({"mode":"user_select","model":null})
        );
        assert_eq!(
            metadata["additional_skills"],
            json!([{"name":"docs","namespace":"default"}])
        );
    }

    #[test]
    fn editing_another_creators_definition_preserves_redacted_server_settings() {
        let input = Input::parse(
            json!({"version":3,"model":null,"mcpServers":{"calendar":{}}}),
            false,
        )
        .unwrap();
        let existing = json!({
            "model": "old",
            "model_options": {
                "effort": "high"
            },
            "mcp_servers": {
                "calendar": {
                    "enabled": true
                }
            }
        });
        let edited = input.metadata(existing.clone(), false).unwrap();
        assert!(edited["model"].is_null());
        assert_eq!(edited["model_options"], existing["model_options"]);
        assert_eq!(edited["mcp_servers"], existing["mcp_servers"]);
        assert_eq!(
            input.metadata(existing, true).unwrap()["mcp_servers"],
            json!({"calendar":{}})
        );
    }
    #[test]
    fn policy_pair_and_external_agent_edits_are_guarded() {
        let input = Input::parse(json!({"version":1,"executionPolicy":null}), false).unwrap();
        let e = input
            .metadata(
                json!({"runtime":"codex","model_policy":{"mode":"user_select"}}),
                true,
            )
            .unwrap_err();
        assert_eq!(
            e.detail_message(),
            Some("Environment and model policies must be configured together")
        );
        let e = input
            .metadata(json!({"runtime":"external"}), true)
            .unwrap_err();
        assert_eq!(
            e.detail_message(),
            Some("External agents use their own connection settings")
        );
        assert!(
            Input::parse(json!({"name":"a","executionPolicy":{"mode":"fixed"}}), true).is_err()
        );
    }
}
