// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::emitter::EventEnvelope;

#[derive(Default)]
pub(super) struct ResponseBlocks(BTreeMap<String, Value>);

impl ResponseBlocks {
    pub(super) fn record(&mut self, event: &EventEnvelope) {
        match event.event_type.as_str() {
            "response.block.created" => {
                let Some(block) = event.data.get("block").filter(|block| block.is_object()) else {
                    return;
                };
                let Some(id) = string_field(block, "id") else {
                    return;
                };
                self.0.insert(id, block.clone());
            }
            "response.block.updated" => {
                let Some(id) = string_field(&event.data, "block_id") else {
                    return;
                };
                let Some(updates) = event.data.get("updates").and_then(Value::as_object) else {
                    return;
                };
                let block = self
                    .0
                    .entry(id.clone())
                    .or_insert_with(|| json!({"id": id, "type": "tool"}));
                let Some(block) = block.as_object_mut() else {
                    return;
                };
                for (key, value) in updates {
                    if !matches!(key.as_str(), "content_delta" | "content_offset") {
                        block.insert(key.clone(), value.clone());
                    }
                }
                // The live block reducer appends content_delta to the current snapshot.
                // Keep the same materialized content when reopening a stored transcript.
                if let Some(Value::String(delta)) = updates.get("content_delta") {
                    if let Some(Value::String(content)) = block.get_mut("content") {
                        content.push_str(delta);
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) fn blocks(&self) -> Vec<Value> {
        self.0.values().cloned().collect()
    }
    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut Value> {
        self.0.values_mut()
    }
}
