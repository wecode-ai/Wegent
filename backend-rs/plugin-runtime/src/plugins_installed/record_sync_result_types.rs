// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The `DeviceCapabilitySyncResult` / item result types and their ack mapping.

use serde_json::{Map, Value};

use super::raw_item_failure_message;

/// One `DeviceCapabilityItemResult`, serialized with every declared field.
#[derive(Debug, Clone, PartialEq)]
pub struct SyncItem {
    pub id: Value,
    pub name: Value,
    pub server_name: Value,
    pub status: Value,
    pub stage: Value,
    pub error_code: Value,
    pub retryable: Value,
    pub error: Value,
    /// Plugin-only fields the device ack may carry for a synced item.
    pub generation: Value,
    pub version: Value,
    pub checksum: Value,
    pub operation: Value,
    pub source: Value,
}

impl SyncItem {
    /// `DeviceCapabilityItemResult(**item)`: absent fields take their schema
    /// defaults (`status="ok"`, everything else `None`).
    #[must_use]
    pub fn from_value(item: &Value) -> Self {
        let field = |name: &str| item.get(name).cloned().unwrap_or(Value::Null);
        let status = item
            .get("status")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("ok".to_string()));
        Self {
            id: field("id"),
            name: field("name"),
            server_name: field("server_name"),
            status,
            stage: field("stage"),
            error_code: field("error_code"),
            retryable: field("retryable"),
            error: field("error"),
            generation: field("generation"),
            version: field("version"),
            checksum: field("checksum"),
            operation: field("operation"),
            source: field("source"),
        }
    }

    #[must_use]
    pub fn to_value(&self) -> Value {
        let mut value = Map::new();
        value.insert("id".to_string(), self.id.clone());
        value.insert("name".to_string(), self.name.clone());
        value.insert("server_name".to_string(), self.server_name.clone());
        value.insert("status".to_string(), self.status.clone());
        value.insert("stage".to_string(), self.stage.clone());
        value.insert("error_code".to_string(), self.error_code.clone());
        value.insert("retryable".to_string(), self.retryable.clone());
        value.insert("error".to_string(), self.error.clone());
        // `serialize_item` drops these four when they are `None`, so an ack
        // without them keeps the shorter object.
        for (name, value_field) in [
            ("generation", &self.generation),
            ("version", &self.version),
            ("checksum", &self.checksum),
            ("operation", &self.operation),
            ("source", &self.source),
        ] {
            if !value_field.is_null() {
                value.insert(name.to_string(), value_field.clone());
            }
        }
        Value::Object(value)
    }

    pub(super) fn status_text(&self) -> &str {
        self.status.as_str().unwrap_or_default()
    }

    pub(super) fn text(value: &Value) -> Option<String> {
        value
            .as_str()
            .map(str::to_string)
            .or_else(|| value.as_i64().map(|id| id.to_string()))
            .filter(|text| !text.is_empty())
    }
}

// These are deliberate refusals to overwrite or follow user-owned paths. Older
// executors report them under the same code as I/O and configuration failures.
// Only recognize exact, path-free reasons from a validated upsert.
fn local_conflict(item: &SyncItem) -> Option<(&'static str, &'static str)> {
    if item.operation != "upsert"
        || item.stage != "runtime_metadata"
        || item.error_code != "PLUGIN_RUNTIME_METADATA_FAILED"
        || item.retryable != false
    {
        return None;
    }
    match item.error.as_str()? {
        "Refusing to traverse a managed plugin path symlink" => Some((
            "managed_path_symlink",
            "A managed plugin path contains a symbolic link",
        )),
        "Plugin runtime destination is occupied by an unmanaged item" => Some((
            "runtime_occupied",
            "The plugin runtime path contains an unmanaged item",
        )),
        "Plugin marketplace entry is occupied by an unrelated source" => Some((
            "marketplace_occupied",
            "The marketplace entry belongs to another source",
        )),
        "A newer unmanaged Codex cache prevents selecting this plugin version; preserving it" => {
            Some((
                "unmanaged_cache",
                "A newer unmanaged Codex cache takes precedence",
            ))
        }
        _ => None,
    }
}

/// Summary of the original device reply, never serialized or persisted.
#[derive(Debug, Clone)]
pub(crate) struct PluginFailure {
    pub index: usize,
    pub count: usize,
    pub conflict: Option<(&'static str, &'static str)>,
}

impl PluginFailure {
    fn observe(first: &mut Option<Self>, index: usize, item: &SyncItem) {
        if item.status != "failed" {
            return;
        }
        match first {
            None => {
                *first = Some(Self {
                    index,
                    count: 1,
                    conflict: local_conflict(item),
                })
            }
            Some(failure) => {
                failure.count += 1;
                if failure.conflict.is_some() && local_conflict(item).is_none() {
                    failure.conflict = None;
                }
            }
        }
    }
}

/// Device capability sync result after `sync_device_payload` maps the ack.
#[derive(Debug, Clone)]
pub struct SyncResult {
    /// Internal resolved identity; omitted from the public response.
    pub device_binding: Option<crate::device_identity::DeviceBinding>,
    /// Dispatch-time diagnostics only. Never included in the response or receipt.
    pub executor_version: Option<String>,
    pub(crate) plugin_failure: Option<PluginFailure>,
    /// A bare versioned rejection is a received reply, but cannot confirm the snapshot.
    pub(crate) versioned_rejection: bool,
    pub scope: Value,
    /// `plugin_sync`: the acknowledged versioned snapshot metadata.
    pub plugin_sync: Option<Value>,
    /// `desired_plugin_snapshot` (`exclude=True`): the payload whose versioned
    /// acknowledgement this result records.
    pub desired_plugin_snapshot: Option<Value>,
    pub device_id: String,
    pub success: bool,
    /// `acknowledged` (`exclude=True`): a false value stops the desired-state
    /// retry loop without considering the snapshot stable.
    pub acknowledged: bool,
    pub error: Option<String>,
    pub skills: Vec<SyncItem>,
    pub plugins: Vec<SyncItem>,
    pub mcps: Vec<SyncItem>,
    pub errors: Vec<Value>,
}

impl SyncResult {
    pub(crate) fn with_binding(
        mut self,
        binding: Option<&crate::device_identity::DeviceBinding>,
    ) -> Self {
        self.device_binding = binding.cloned();
        self
    }
    /// `DeviceCapabilitySyncResult(...)` from the RPC acknowledgement.
    ///
    /// `false` acks keep `acknowledged=True` so `sync_latest_device_capabilities`
    /// reloads the desired snapshot, exactly like the source.
    #[must_use]
    pub fn from_ack(device_id: &str, ack: &Value) -> Self {
        if !ack.is_object() {
            return Self {
                device_binding: None,
                executor_version: None,
                plugin_failure: None,
                versioned_rejection: false,
                scope: Value::Null,
                plugin_sync: None,
                desired_plugin_snapshot: None,
                device_id: device_id.to_string(),
                success: false,
                acknowledged: false,
                error: Some("Capability sync RPC returned invalid data".to_string()),
                skills: Vec::new(),
                plugins: Vec::new(),
                mcps: Vec::new(),
                errors: Vec::new(),
            };
        }
        let items = |field: &str| {
            ack.get(field)
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default()
                .iter()
                .map(SyncItem::from_value)
        };
        let errors = ack
            .get("errors")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut plugin_failure = None;
        let plugins = items("plugins")
            .enumerate()
            .map(|(index, item)| {
                PluginFailure::observe(&mut plugin_failure, index, &item);
                item
            })
            .collect();
        let mut result = Self {
            device_binding: None,
            plugin_failure,
            executor_version: None,
            versioned_rejection: false,
            scope: ack.get("scope").cloned().unwrap_or(Value::Null),
            plugin_sync: ack.get("plugin_sync").cloned(),
            desired_plugin_snapshot: None,
            device_id: device_id.to_string(),
            success: ack.get("success") != Some(&Value::Bool(false)),
            acknowledged: true,
            error: None,
            skills: items("skills").collect(),
            plugins,
            mcps: items("mcps").collect(),
            errors,
        };
        if ack.get("success") == Some(&Value::Bool(false)) {
            // Source's rejection branch builds a fresh result with
            // `scope=response.get("scope")` (`capability_sync_service.py:642`),
            // so a rejected acknowledgement keeps the device's scope exactly
            // like an accepted one. Only `error` differs.
            result.error = Some(
                ack.get("error")
                    .and_then(Value::as_str)
                    .filter(|error| !error.is_empty())
                    .map(str::to_string)
                    .or_else(|| raw_item_failure_message(ack))
                    .unwrap_or_else(|| "device rejected sync".to_string()),
            );
        }
        result
    }

    /// A dispatch failure (`sync_device_payload`'s error branches) or the
    /// exhausted retry loop. The loop's result keeps the last acknowledgement's
    /// scope, items and versioned snapshot, exactly like the source.
    #[must_use]
    pub fn failure(device_id: &str, last: Option<Self>, error: &str) -> Self {
        match last {
            Some(mut last) => {
                last.success = false;
                last.acknowledged = true;
                last.error = Some(error.to_string());
                last
            }
            None => Self {
                device_binding: None,
                executor_version: None,
                plugin_failure: None,
                versioned_rejection: false,
                scope: Value::Null,
                plugin_sync: None,
                desired_plugin_snapshot: None,
                device_id: device_id.to_string(),
                success: false,
                acknowledged: false,
                error: Some(error.to_string()),
                skills: Vec::new(),
                plugins: Vec::new(),
                mcps: Vec::new(),
                errors: Vec::new(),
            },
        }
    }

    /// `DeviceCapabilitySyncResult` serialization (the `results[0]` body).
    #[must_use]
    pub fn to_value(&self) -> Value {
        let mut value = Map::new();
        value.insert("scope".to_string(), self.scope.clone());
        if let Some(plugin_sync) = &self.plugin_sync {
            value.insert("plugin_sync".to_string(), plugin_sync.clone());
        }
        value.insert(
            "device_id".to_string(),
            Value::String(self.device_id.clone()),
        );
        value.insert("success".to_string(), Value::Bool(self.success));
        value.insert(
            "error".to_string(),
            self.error.clone().map_or(Value::Null, Value::String),
        );
        value.insert(
            "skills".to_string(),
            Value::Array(self.skills.iter().map(SyncItem::to_value).collect()),
        );
        value.insert(
            "plugins".to_string(),
            Value::Array(self.plugins.iter().map(SyncItem::to_value).collect()),
        );
        value.insert(
            "mcps".to_string(),
            Value::Array(self.mcps.iter().map(SyncItem::to_value).collect()),
        );
        value.insert("errors".to_string(), Value::Array(self.errors.clone()));
        Value::Object(value)
    }

    /// `DeviceCapabilitySyncResponse` for the single-device round trip.
    #[must_use]
    pub fn response(&self, mode: &str) -> Value {
        let mut errors = self.errors.clone();
        if let Some(error) = &self.error {
            let mut entry = Map::new();
            entry.insert(
                "device_id".to_string(),
                Value::String(self.device_id.clone()),
            );
            entry.insert("error".to_string(), Value::String(error.clone()));
            errors.push(Value::Object(entry));
        }
        let synced = i64::from(self.success);
        let mut value = Map::new();
        value.insert("success".to_string(), Value::Bool(self.success));
        value.insert(
            "device_id".to_string(),
            Value::String(self.device_id.clone()),
        );
        value.insert("mode".to_string(), Value::String(mode.to_string()));
        value.insert(
            "skills".to_string(),
            Value::Array(self.skills.iter().map(SyncItem::to_value).collect()),
        );
        value.insert(
            "plugins".to_string(),
            Value::Array(self.plugins.iter().map(SyncItem::to_value).collect()),
        );
        value.insert(
            "mcps".to_string(),
            Value::Array(self.mcps.iter().map(SyncItem::to_value).collect()),
        );
        value.insert("errors".to_string(), Value::Array(errors));
        value.insert("synced".to_string(), Value::from(synced));
        value.insert("failed".to_string(), Value::from(1 - synced));
        value.insert("skipped".to_string(), Value::from(0));
        value.insert("results".to_string(), Value::Array(vec![self.to_value()]));
        Value::Object(value)
    }
}
