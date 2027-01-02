// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    complete_request, config_options, remember_setup_update, AcpError, AcpSession, ApprovalMode,
};
use serde_json::{json, Map, Value};

const INVALID: AcpError =
    AcpError::InvalidResponse("ACP configuration changed. Review the session settings.");

// Only project display data and wire values. Extension metadata belongs to the agent.
fn choices(options: &Value, key: &str) -> Map<String, Value> {
    let mut result = Map::new();
    for entry in options.as_array().into_iter().flatten() {
        let group = entry["options"].as_array();
        let children = group.map_or_else(|| std::slice::from_ref(entry), Vec::as_slice);
        for item in children {
            if let Some(value) = item[key].as_str() {
                result.insert(
                    value.to_owned(),
                    json!({
                        "value":value, "name":item["name"].as_str().unwrap_or(value),
                        "description":item["description"].as_str(),
                        "group":group.and_then(|_| entry["name"].as_str())
                    }),
                );
            }
        }
    }
    result
}

fn option(entry: &Value, mode: bool, current_mode: Option<&str>) -> Option<Value> {
    let id = entry["id"].as_str().filter(|s| !s.is_empty())?;
    let mut current = &entry["currentValue"];
    let selected;
    if let Some(value) = current_mode.filter(|_| mode) {
        selected = json!(value);
        current = &selected;
    }
    let items = match entry["type"].as_str() {
        Some("boolean") if current.is_boolean() => Map::new(),
        Some("select") | None if current.is_string() => choices(&entry["options"], "value"),
        _ => return None,
    };
    if items.is_empty() && !current.is_boolean() {
        return None;
    }
    Some(json!({
        "id":id, "name":entry["name"].as_str().unwrap_or(id),
        "description":entry["description"].as_str(),
        "mode":mode, "current":current, "choices":items
    }))
}

fn snapshot(metadata: &Value, current_mode: Option<&str>, managed_modes: bool) -> Value {
    let mut options = Map::new();
    let mut has_mode = false;
    for entry in config_options(metadata)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        // Model and managed permission selectors have their own authority and validation.
        if entry["category"] == "model" || entry["id"] == "model" {
            continue;
        }
        let mode = entry["category"] == "mode" || entry["id"] == "mode";
        if mode && managed_modes {
            continue;
        }
        if let Some(item) = option(entry, mode, current_mode) {
            has_mode |= mode;
            options.insert(item["id"].as_str().unwrap().to_owned(), item);
        }
    }
    if let Some(current) = current_mode.filter(|_| !managed_modes && !has_mode) {
        let items = choices(&metadata["modes"]["availableModes"], "id");
        if !items.is_empty() {
            options.insert(
                "mode".into(),
                json!({"id":"mode", "mode":true, "legacy":true,
                "current":current, "choices":items}),
            );
        }
    }
    Value::Object(options)
}

pub fn valid_config_value(option: &Value, value: &Value) -> bool {
    if option["current"].is_boolean() {
        value.is_boolean()
    } else {
        value
            .as_str()
            .is_some_and(|id| option["choices"].get(id).is_some())
    }
}

impl AcpSession {
    pub fn configuration(&self) -> Value {
        snapshot(
            &self.metadata,
            self.modes.current_mode_id(),
            self.profile
                .approval_mode_id(
                    ApprovalMode::Default,
                    self.agent_capabilities(),
                    &self.modes,
                )
                .is_some(),
        )
    }

    // A configuration change can notify about dependent options before its
    // response. Only merge updates for the exact session being configured.
    pub(super) async fn config_request(
        &mut self,
        method: &'static str,
        mut params: Value,
    ) -> Result<Value, AcpError> {
        params["sessionId"] = json!(self.session_id);
        let mut updates = Value::Null;
        let result = complete_request(&mut self.transport, method, params, |params| {
            if params["sessionId"] == self.session_id {
                remember_setup_update(&mut updates, params);
            }
        })
        .await;
        // A rejected write does not invalidate a notification of actual agent state.
        if updates["configOptions"].is_array()
            && result.as_ref().ok().and_then(config_options).is_none()
        {
            self.refresh_config_options(updates["configOptions"].take());
        }
        if let Some(mode) = updates["currentModeId"].as_str() {
            self.set_current_mode(mode);
        }
        for field in ["availableCommands", "sessionInfo"] {
            if !updates[field].is_null() {
                self.metadata[field] = updates[field].take();
            }
        }
        result
    }

    pub async fn apply_configuration(
        &mut self,
        changes: &Map<String, Value>,
    ) -> Result<(), AcpError> {
        if !self.ready {
            return Err(AcpError::Closed);
        }
        let mut options = self.configuration();
        if changes
            .iter()
            .any(|(id, value)| !valid_config_value(&options[id], value))
        {
            return Err(INVALID);
        }
        for (id, value) in changes {
            let item = &options[id];
            if !valid_config_value(item, value) {
                return Err(INVALID);
            }
            if item["current"] == *value {
                continue;
            }
            if item["legacy"] == true {
                let mode = value.as_str().ok_or(INVALID)?;
                self.config_request("session/set_mode", json!({"modeId":mode}))
                    .await?;
                self.set_current_mode(mode);
            } else {
                let mut params = json!({"configId":id, "value":value});
                if value.is_boolean() {
                    params["type"] = json!("boolean");
                }
                let mut result = self
                    .config_request("session/set_config_option", params)
                    .await?;
                if !result["configOptions"].is_array() {
                    return Err(INVALID);
                }
                let updated = result["configOptions"].take();
                if item["mode"] == true {
                    self.refresh_config_options_for_mode_change(
                        updated,
                        value.as_str().ok_or(INVALID)?,
                    );
                } else {
                    self.refresh_config_options(updated);
                }
            }
            options = self.configuration();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_values_and_boolean_types_are_scoped_to_the_advertised_option() {
        let metadata = json!({"configOptions":[
            {"id":"speed","type":"boolean","currentValue":false,"_meta":{"hidden":true}},
            {"id":"level","category":"_custom","type":"select","currentValue":"low",
             "options":[{"group":"g","name":"Levels","options":[{"value":"low"},{"value":"high"}]}]},
            {"id":"model","type":"select","currentValue":"a","options":[{"value":"a"}]}
        ],"modes":{"availableModes":[{"id":"build"},{"id":"plan"}]}});
        let options = snapshot(&metadata, Some("build"), false);
        assert!(valid_config_value(&options["speed"], &json!(true)));
        assert!(!valid_config_value(&options["speed"], &json!("true")));
        assert!(options["speed"].get("_meta").is_none());
        assert!(valid_config_value(&options["level"], &json!("high")));
        assert!(!valid_config_value(&options["level"], &json!("plan")));
        assert!(options.get("model").is_none());
        assert!(valid_config_value(&options["mode"], &json!("plan")));
        assert!(snapshot(&metadata, Some("build"), true)
            .get("mode")
            .is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn boolean_configuration_replaces_dependent_choices_before_the_next_write() {
        let script = r#"
        read -r init || exit 1
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r start || exit 2
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s","configOptions":[{"id":"a","type":"boolean","currentValue":false},{"id":"b","type":"select","currentValue":"one","options":[{"value":"one"},{"value":"two"}]}]}}'
        read -r update || exit 3
        for key in '"method":"session/set_config_option"' '"sessionId":"s"' '"configId":"a"' '"type":"boolean"' '"value":true'; do
            case "$update" in *"$key"*) ;; *) exit 4 ;; esac
        done
        echo '{"jsonrpc":"2.0","id":2,"result":{"configOptions":[{"id":"a","type":"boolean","currentValue":true}]}}'
        read -r reset || exit 5
        echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"a","type":"boolean","currentValue":false}]}}}'
        echo '{"jsonrpc":"2.0","id":3,"error":{"code":-32001,"message":"Rejected"}}'
        "#;
        let launch = crate::Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            std::env::current_dir().unwrap(),
        );
        let mut session = AcpSession::launch(&launch, None).await.unwrap();
        let changes = json!({"a":true,"b":"two"});
        let result = session
            .apply_configuration(changes.as_object().unwrap())
            .await;
        assert!(matches!(result, Err(AcpError::InvalidResponse(_))));
        let current = session.configuration();
        assert_eq!(current["a"]["current"], true);
        assert!(current.get("b").is_none());

        let reset = json!({"a":false});
        let error = session
            .apply_configuration(reset.as_object().unwrap())
            .await
            .unwrap_err();
        assert!(matches!(error, AcpError::Rpc { code: -32001, .. }));
        assert_eq!(session.configuration()["a"]["current"], false);
    }
}
