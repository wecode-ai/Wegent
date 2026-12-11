// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::AcpError;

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
        let value = &metadata["models"];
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
        self.by_id.insert(id.to_owned(), self.entries.len());
        self.entries.push(SessionModel {
            id: id.to_owned(),
            name: string(option, &["name"]).unwrap_or(id).to_owned(),
            is_default: self.current.as_deref() == Some(id),
            family: None,
        });
    }

    pub(crate) fn set_current(&mut self, model: &str) {
        if let Some(previous) = self.current.as_ref().and_then(|id| self.by_id.get(id)) {
            self.entries[*previous].is_default = false;
        }
        self.current = Some(model.to_owned());
        if let Some(current) = self.by_id.get(model) {
            self.entries[*current].is_default = true;
        }
    }

    fn select(&self, model: &str) -> Result<Option<(&'static str, Value)>, AcpError> {
        if self.current.as_deref() == Some(model) {
            return Ok(None);
        }
        if !self.by_id.contains_key(model) {
            return Err(AcpError::ModelUnavailable);
        }
        Ok(Some(match &self.config_id {
            Some(config_id) => (
                "session/set_config_option",
                json!({"configId":config_id,"value":model}),
            ),
            None => ("session/set_model", json!({"modelId":model})),
        }))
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
}
