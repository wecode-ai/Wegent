// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::models::select_config;

/// Indexed ACP session mode metadata built once on session setup and refreshed
/// whenever `configOptions` or `current_mode_update` frames arrive.
#[derive(Default)]
pub(crate) struct SessionModes {
    available_modes: BTreeSet<String>,
    current_mode: Option<String>,
    config_id: Option<String>,
    config_modes: BTreeSet<String>,
    last_config_current_mode: Option<String>,
}

impl SessionModes {
    pub(crate) fn from_metadata(metadata: &Value) -> Self {
        let mut modes = Self::default();
        if let Some(list) = metadata["modes"]["availableModes"].as_array() {
            for entry in list {
                if let Some(id) = entry["id"].as_str().filter(|value| !value.is_empty()) {
                    modes.available_modes.insert(id.to_owned());
                }
            }
        }
        modes.current_mode = metadata["modes"]["currentModeId"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        modes.refresh_config(metadata);
        modes
    }

    pub(crate) fn refresh_config(&mut self, metadata: &Value) {
        self.refresh_config_inner(metadata, None);
    }

    /// Refreshes `configOptions` after an explicit `session/set_config_option`
    /// mode change, unconditionally synchronizing `current_mode` even when the
    /// returned `currentValue` matches an earlier `configOptions` value seen
    /// before an intervening `session/set_mode` transition.
    pub(crate) fn refresh_config_for_mode_change(&mut self, metadata: &Value, target_mode: &str) {
        self.refresh_config_inner(metadata, Some(target_mode));
    }

    fn refresh_config_inner(&mut self, metadata: &Value, explicit_target: Option<&str>) {
        self.config_id = None;
        self.config_modes.clear();
        let Some(option) = select_config(metadata, "mode") else {
            self.last_config_current_mode = None;
            if let Some(target) = explicit_target {
                self.set_config_current_mode(target);
            }
            return;
        };
        self.config_id = option["id"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let new_config_current = option["currentValue"]
            .as_str()
            .or_else(|| option["current_value"].as_str())
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        if let Some(target) = explicit_target {
            let resolved = new_config_current
                .clone()
                .or_else(|| (!target.is_empty()).then(|| target.to_owned()));
            if let Some(mode) = resolved {
                self.current_mode = Some(mode.clone());
                self.last_config_current_mode = Some(mode);
            } else {
                self.last_config_current_mode = None;
            }
        } else {
            if self.current_mode.is_none() || new_config_current != self.last_config_current_mode {
                if let Some(mode) = new_config_current.as_ref() {
                    self.current_mode = Some(mode.clone());
                }
            }
            self.last_config_current_mode = new_config_current;
        }
        let Some(options) = option["options"].as_array() else {
            return;
        };
        for entry in options {
            if let Some(value) = entry["value"].as_str().filter(|value| !value.is_empty()) {
                self.config_modes.insert(value.to_owned());
            }
            if let Some(group) = entry["options"].as_array() {
                for item in group {
                    if let Some(value) = item["value"].as_str().filter(|value| !value.is_empty()) {
                        self.config_modes.insert(value.to_owned());
                    }
                }
            }
        }
    }

    pub(crate) fn has_advertised_modes(&self) -> bool {
        !self.available_modes.is_empty() || !self.config_modes.is_empty()
    }

    pub(crate) fn has_mode(&self, mode_id: &str) -> bool {
        self.available_modes.contains(mode_id) || self.config_modes.contains(mode_id)
    }

    pub(crate) fn current_mode_id(&self) -> Option<&str> {
        self.current_mode.as_deref()
    }

    pub(crate) fn set_current_mode(&mut self, mode_id: &str) {
        if !mode_id.is_empty() {
            self.current_mode = Some(mode_id.to_owned());
        }
    }

    pub(crate) fn set_config_current_mode(&mut self, mode_id: &str) {
        if !mode_id.is_empty() {
            self.current_mode = Some(mode_id.to_owned());
            self.last_config_current_mode = Some(mode_id.to_owned());
        }
    }

    /// Chooses `session/set_mode` for modes listed in `availableModes` and
    /// `session/set_config_option` when the mode is advertised only via a
    /// `category: "mode"` config option.
    pub(crate) fn select_request(&self, mode_id: &str) -> (&'static str, Value) {
        if self.available_modes.contains(mode_id) {
            return ("session/set_mode", json!({"modeId": mode_id}));
        }
        if let Some(config_id) = self
            .config_id
            .as_deref()
            .filter(|_| self.config_modes.contains(mode_id))
        {
            return (
                "session/set_config_option",
                json!({"configId": config_id, "value": mode_id}),
            );
        }
        ("session/set_mode", json!({"modeId": mode_id}))
    }
}
