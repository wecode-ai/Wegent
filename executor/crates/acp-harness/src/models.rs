// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{complete_request, transport::Transport, AcpError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionModel {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub family: Option<SessionModelFamily>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionModelFamily {
    pub id: String,
    pub label: String,
    pub effort: SessionModelEffort,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionModelEffort {
    pub id: String,
    pub label: String,
    pub order: usize,
}

pub(crate) struct Models {
    pub(crate) advertised: Choices,
    pub(crate) saved_config_choices: Option<Choices>,
}

pub(crate) struct Choices {
    config_id: Option<String>,
    pub(crate) current: Option<String>,
    default_index: Option<usize>,
    pub(crate) entries: Vec<SessionModel>,
    pub(crate) by_id: BTreeMap<String, usize>,
}

pub(crate) fn config_options(metadata: &Value) -> Option<&Value> {
    preferred_array(metadata, &["configOptions", "config_options"])
}

fn preferred_array<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let arrays = || {
        keys.iter()
            .filter_map(|key| value.get(key))
            .filter(|value| value.is_array())
    };
    arrays()
        .find(|value| value.as_array().is_some_and(|entries| !entries.is_empty()))
        .or_else(|| arrays().next())
}

pub(crate) fn select_config<'a>(metadata: &'a Value, name: &str) -> Option<&'a Value> {
    let configs = config_options(metadata)?.as_array()?;
    let candidates = || {
        configs.iter().filter(|option| {
            option["id"].as_str().is_some_and(|id| !id.is_empty())
                && (option["type"] == "select" || option["type"].is_null())
        })
    };
    // A selector can be identified by its option ID or category.
    candidates()
        .find(|option| option["id"] == name)
        .or_else(|| candidates().find(|option| option["category"] == name))
}

fn string<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|key| value[*key].as_str())
        .find(|text| !text.is_empty())
}

impl Models {
    pub(crate) fn from_metadata(metadata: &Value) -> Self {
        Self::from_choices(
            select_config(metadata, "model").map(Choices::from_config),
            Choices::from_legacy(metadata),
        )
    }

    pub(crate) fn from_choices(configured: Option<Choices>, legacy: Choices) -> Self {
        let advertised = match configured {
            Some(config) if !config.entries.is_empty() || legacy.entries.is_empty() => config,
            _ => legacy,
        };
        Self {
            advertised,
            saved_config_choices: None,
        }
    }

    pub(crate) fn entries(&self) -> &[SessionModel] {
        &self.advertised.entries
    }

    /// An empty session selector still identifies the write target. Only its
    /// choices come from the account-wide catalog.
    pub(crate) async fn load_catalog(
        &mut self,
        transport: &mut Transport,
        initialization: &Value,
        method: &'static str,
    ) -> Result<(), AcpError> {
        let mut choices = Choices::from_state(&initialization["_meta"]["modelState"]);
        if choices.entries.is_empty() {
            let reply = complete_request(transport, method, json!({}), |_| {}).await?;
            if let Some(models) = reply["models"].as_array() {
                for model in models {
                    choices.insert_option(model, &["value"]);
                }
            } else if reply.get("error").is_none_or(Value::is_null) {
                choices = Choices::from_state(&reply["result"]);
            }
        }
        if choices.entries.is_empty() {
            return Err(AcpError::InvalidResponse("missing ACP model catalog"));
        }
        choices.config_id = self.advertised.config_id.take();
        if let Some(current) = self.advertised.current.as_deref() {
            choices.set_current(current);
        }
        self.advertised = choices;
        Ok(())
    }

    pub(crate) fn compatible_model_ids(&self) -> impl Iterator<Item = &str> {
        self.saved_config_choices
            .iter()
            .flat_map(|choices| choices.by_id.keys())
            .filter(|id| !self.advertised.by_id.contains_key(*id))
            .map(String::as_str)
    }

    pub(crate) fn set_current(&mut self, model: &str) {
        self.advertised.set_current(model);
    }

    pub(crate) fn select(&self, model: &str) -> Result<Option<(&'static str, Value)>, AcpError> {
        self.advertised.select(model).or_else(|error| {
            self.saved_config_choices
                .as_ref()
                .map_or(Err(error), |choices| choices.select(model))
        })
    }
}

impl Choices {
    pub(crate) fn from_config(config: &Value) -> Self {
        let mut models = Self::new(
            config["id"].as_str().map(str::to_owned),
            string(config, &["currentValue", "current_value"]),
        );
        for option in config["options"].as_array().into_iter().flatten() {
            if let Some(group) = option["options"].as_array() {
                for option in group {
                    models.insert_option(option, &["value"]);
                }
            } else {
                models.insert_option(option, &["value"]);
            }
        }
        models
    }

    pub(crate) fn from_legacy(metadata: &Value) -> Self {
        Self::from_state(&metadata["models"])
    }

    fn from_state(value: &Value) -> Self {
        let mut models = Self::new(None, string(value, &["currentModelId", "current_model_id"]));
        if let Some(entries) = preferred_array(value, &["availableModels", "available_models"])
            .and_then(Value::as_array)
        {
            for option in entries {
                models.insert_option(option, &["modelId", "model_id"]);
            }
        }
        models
    }

    fn new(config_id: Option<String>, current: Option<&str>) -> Self {
        Self {
            config_id,
            current: current.map(str::to_owned),
            default_index: None,
            entries: Vec::new(),
            by_id: BTreeMap::new(),
        }
    }

    fn insert_option(&mut self, option: &Value, identity_keys: &[&str]) {
        let Some(id) = string(option, identity_keys) else {
            return;
        };
        if self.by_id.contains_key(id) {
            return;
        }
        let index = self.entries.len();
        let is_default = self.current.as_deref() == Some(id);
        self.by_id.insert(id.to_owned(), index);
        if is_default {
            self.default_index = Some(index);
        }
        self.entries.push(SessionModel {
            id: id.to_owned(),
            name: string(option, &["name"]).unwrap_or(id).to_owned(),
            is_default,
            family: None,
        });
    }

    fn clear_current(&mut self) {
        if let Some(previous) = self.default_index.take() {
            if let Some(entry) = self.entries.get_mut(previous) {
                entry.is_default = false;
            }
        }
        self.current = None;
    }

    pub(crate) fn set_current(&mut self, model: &str) {
        self.clear_current();
        self.current = Some(model.to_owned());
        if let Some(&current) = self.by_id.get(model) {
            self.entries[current].is_default = true;
            self.default_index = Some(current);
        }
    }

    pub(crate) fn retain_entries(&mut self, filter: impl FnOnce(&mut Vec<SessionModel>)) {
        let before = self.entries.len();
        filter(&mut self.entries);
        if self.entries.len() == before {
            return;
        }
        self.by_id.clear();
        self.default_index = None;
        for (index, entry) in self.entries.iter().enumerate() {
            self.by_id.insert(entry.id.clone(), index);
            if entry.is_default {
                self.default_index = Some(index);
            }
        }
        if self
            .current
            .as_ref()
            .is_some_and(|id| !self.by_id.contains_key(id))
        {
            // Clear the observed server current model (marking it unknown) instead
            // of synthesizing a server switch, so selecting the catalog fallback
            // still emits a model-change RPC and selecting the removed ID is rejected.
            self.current = None;
            if let Some(first) = self.entries.first_mut() {
                first.is_default = true;
                self.default_index = Some(0);
            }
        }
    }

    fn select(&self, model: &str) -> Result<Option<(&'static str, Value)>, AcpError> {
        if self.current.as_deref() != Some(model) && !self.by_id.contains_key(model) {
            return Err(AcpError::ModelUnavailable);
        }
        Ok(self.change_request(model))
    }

    pub(crate) fn change_request(&self, model: &str) -> Option<(&'static str, Value)> {
        if self.current.as_deref() == Some(model) {
            return None;
        }
        Some(match &self.config_id {
            Some(config_id) => (
                "session/set_config_option",
                json!({"configId":config_id,"value":model}),
            ),
            None => ("session/set_model", json!({"modelId":model})),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_selects_uncategorized_model_options_from_all_groups() {
        let models = Models::from_metadata(&json!({
            "configOptions": [],
            "config_options": [
                {"id":"model","type":"select","current_value":"second","options":[
                    {"group":"one","options":[{"value":"first","name":"First"}]},
                    {"group":"two","options":[{"value":"second","name":"Second"},{"value":"first","name":"Duplicate"}]}
                ]}
            ]
        }));
        assert_eq!(
            models
                .entries()
                .iter()
                .map(|m| (m.id.as_str(), m.is_default))
                .collect::<Vec<_>>(),
            [("first", false), ("second", true)]
        );
        assert_eq!(
            models.select("first").unwrap(),
            Some((
                "session/set_config_option",
                json!({"configId":"model", "value":"first"})
            ))
        );
        assert_eq!(models.select("second").unwrap(), None);
    }

    #[test]
    fn uses_the_legacy_catalog_when_config_option_models_are_absent() {
        let models = Models::from_metadata(&json!({
            "configOptions":[{"id":"model","type":"select","options":[]}],
            "models": {"current_model_id":"one","available_models":[{"model_id":"one"},{"model_id":"two"}]}
        }));
        assert_eq!(models.entries().len(), 2);
        assert_eq!(
            models.select("two").unwrap(),
            Some(("session/set_model", json!({"modelId":"two"})))
        );
    }

    #[test]
    fn antigravity_advertises_native_variants_and_keeps_saved_family_selection() {
        let metadata = json!({
            "configOptions": [
                {"id":"model","category":"model","type":"select","currentValue":"hydrogen",
                 "options":[{"group":"g","options":[{"value":"hydrogen","name":"Hydrogen"},
                            {"value":"hydrogen-mid"},{"value":"other"}]}]},
                {"id":"thought_level","category":"thought_level","type":"select","currentValue":"high",
                 "options":[{"group":"g","options":[{"value":"low","name":"Lower"},
                            {"value":"medium"},{"value":"high"},{"value":"xhigh"},{"value":"mid-low"}]}]}
            ],
            "models":{"currentModelId":"hydrogen","availableModels":[
                {"modelId":"hydrogen-low","name":"Hydrogen (Low)"},
                {"modelId":"hydrogen-medium","name":"Hydrogen (Medium)"},
                {"modelId":"hydrogen-high","name":"Hydrogen (High)"},
                {"modelId":"hydrogen-xhigh","name":"Hydrogen (Extra High)"},
                {"modelId":"other-low"},
                {"modelId":"hydrogen-ultra"},
                {"modelId":"hydrogen-mid-low"}
            ]}
        });
        let models = crate::providers::SessionProfile::Antigravity.models(&metadata);
        assert_eq!(models.entries().len(), 7);
        assert_eq!(models.entries()[2].id, "hydrogen-high");
        assert!(models.entries()[2].is_default);
        let family = models.entries()[0].family.as_ref().unwrap();
        assert_eq!(family.id, "hydrogen");
        assert_eq!(family.label, "Hydrogen");
        assert_eq!(family.effort.id, "low");
        assert_eq!(family.effort.label, "Lower");
        assert_eq!(family.effort.order, 0);
        assert_eq!(models.entries()[2].family.as_ref().unwrap().effort.order, 2);
        assert!(models.entries()[4..]
            .iter()
            .all(|model| model.family.is_none()));
        assert_eq!(
            models.compatible_model_ids().collect::<Vec<_>>(),
            ["hydrogen", "hydrogen-mid", "other"]
        );
        assert_eq!(models.select("hydrogen").unwrap(), None);
        assert_eq!(
            models.select("hydrogen-low").unwrap(),
            Some(("session/set_model", json!({"modelId":"hydrogen-low"})))
        );
        assert!(matches!(
            models.select("unlisted"),
            Err(AcpError::ModelUnavailable)
        ));
        let generic = Models::from_metadata(&metadata);
        assert_eq!(generic.entries()[0].id, "hydrogen");
        assert_eq!(generic.entries().len(), 3);
        assert!(generic.entries().iter().all(|model| model.family.is_none()));
    }

    #[test]
    fn antigravity_filters_unavailable_orchestrator_planners_only() {
        let consumer = json!({
            "configOptions": [
                {"id":"model","category":"model","type":"select","currentValue":"gemini-pro-orchestrator-argon",
                 "options":[
                    {"value":"gemini-4-neon","name":"Gemini 4 Neon"},
                    {"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},
                    {"value":"gemini-4-hydrogen","name":"Gemini 4 Hydrogen"},
                    {"value":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"},
                    {"value":"gemini-pro-orchestrator","name":"Orchestrator (Carbon)"},
                    {"value":"gemini-pro-orchestrator-argon","name":"Orchestrator (Argon)"},
                    {"value":"claude-opus-5-5","name":"Claude Opus 5.5"}
                 ]},
                {"id":"thought_level","category":"thought_level","type":"select","currentValue":"high",
                 "options":[
                    {"value":"low","name":"Low"},
                    {"value":"medium","name":"Medium"},
                    {"value":"high","name":"High"}
                 ]}
            ],
            "models":{
                "currentModelId":"gemini-pro-orchestrator-argon",
                "availableModels":[
                    {"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},
                    {"modelId":"gemini-4-neon-low","name":"Gemini 4 Neon (Low)"},
                    {"modelId":"gemini-4-carbon-high","name":"Gemini 4 Carbon (High)"},
                    {"modelId":"gemini-4-carbon-low","name":"Gemini 4 Carbon (Low)"},
                    {"modelId":"gemini-4-hydrogen-high","name":"Gemini 4 Hydrogen (High)"},
                    {"modelId":"gemini-4-hydrogen-low","name":"Gemini 4 Hydrogen (Low)"},
                    {"modelId":"gemini-pro-orchestrator-neon","name":"Orchestrator (Neon)"},
                    {"modelId":"gemini-pro-orchestrator","name":"Orchestrator (Carbon)"},
                    {"modelId":"gemini-pro-orchestrator-argon","name":"Orchestrator (Argon)"},
                    {"modelId":"claude-opus-5-5-high","name":"Claude Opus 5.5 (High)"},
                    {"modelId":"claude-opus-5-5-low","name":"Claude Opus 5.5 (Low)"}
                ]
            }
        });
        let mut consumer_models = crate::providers::SessionProfile::Antigravity.models(&consumer);
        let ids: Vec<&str> = consumer_models
            .entries()
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert!(!ids.contains(&"gemini-pro-orchestrator-argon"));
        assert!(ids.contains(&"gemini-pro-orchestrator-neon"));
        assert!(ids.contains(&"gemini-pro-orchestrator"));
        assert!(consumer_models.entries()[0].is_default);
        assert_eq!(
            consumer_models.select("gemini-4-neon-high").unwrap(),
            Some((
                "session/set_model",
                json!({"modelId": "gemini-4-neon-high"})
            ))
        );
        assert_eq!(
            consumer_models.select("gemini-4-neon").unwrap(),
            Some((
                "session/set_config_option",
                json!({"configId": "model", "value": "gemini-4-neon"})
            ))
        );
        assert!(!consumer_models
            .compatible_model_ids()
            .any(|id| id == "gemini-pro-orchestrator-argon"));
        assert!(matches!(
            consumer_models.select("gemini-pro-orchestrator-argon"),
            Err(AcpError::ModelUnavailable)
        ));
        // Switching away after the previous current model was removed clears the
        // fallback default in O(1) via `default_index` without scanning all entries.
        consumer_models.set_current("gemini-4-carbon-high");
        assert!(!consumer_models.entries()[0].is_default);
        assert_eq!(
            consumer_models
                .entries()
                .iter()
                .filter(|m| m.is_default)
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["gemini-4-carbon-high"]
        );
        assert_eq!(
            consumer_models.select("gemini-4-carbon-high").unwrap(),
            None
        );

        let enterprise = json!({
            "models":{
                "currentModelId":"gemini-4-neon-high",
                "availableModels":[
                    {"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},
                    {"modelId":"gemini-4-argon-high","name":"Gemini 4 Argon (High)"},
                    {"modelId":"gemini-pro-orchestrator-argon","name":"Orchestrator (Argon)"}
                ]
            }
        });
        let enterprise_models = crate::providers::SessionProfile::Antigravity.models(&enterprise);
        assert!(enterprise_models
            .entries()
            .iter()
            .any(|m| m.id == "gemini-pro-orchestrator-argon"));
    }
}
