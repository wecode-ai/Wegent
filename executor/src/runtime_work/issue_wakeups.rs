// SPDX-License-Identifier: Apache-2.0

//! Index receipts by assignment ID in memory. Disk and RPC use the ordered ID list.
use serde_json::{json, Map, Value};

pub(super) const KEY: &str = "standInIssueWakeups";

pub(super) fn index_receipts(handle: &mut Value) {
    let Some(Value::Array(ids)) = handle.get_mut(KEY) else {
        return;
    };
    let receipts = std::mem::take(ids)
        .into_iter()
        .filter_map(|id| match id {
            Value::String(id) => Some((id, Value::Null)),
            _ => None,
        })
        .collect();
    handle[KEY] = Value::Object(receipts);
}

pub(super) fn record(handle: &mut Value, id: Option<&str>) {
    if !handle[KEY].is_object() {
        handle[KEY] = json!({});
    }
    if let Some(id) = id {
        handle[KEY][id] = Value::Null;
    }
}

pub(super) fn external_value(value: &Value) -> Value {
    match value.as_object() {
        Some(ids) => Value::Array(ids.keys().cloned().map(Value::String).collect()),
        None => value.clone(),
    }
}

pub(super) fn export(handle: &mut Map<String, Value>) {
    let Some(value) = handle.get_mut(KEY) else {
        return;
    };
    let Value::Object(ids) = value else { return };
    let ids = std::mem::take(ids)
        .into_iter()
        .map(|(id, _)| Value::String(id))
        .collect();
    *value = Value::Array(ids);
}
