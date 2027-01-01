// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeMap;

use super::{json, sse, Value};

// Responses items can end out of order. Claude snapshots, however, belong to
// the last started block. Seal each run of prose before changing blocks and
// allocate contiguous wire indices independently of upstream item indices.
#[derive(Default)]
pub(super) struct Blocks {
    next: usize,
    prose: Option<(u64, &'static str, usize)>,
    tools: BTreeMap<u64, usize>,
    pub(super) tool_seen: bool,
}

impl Blocks {
    pub(super) fn text(&mut self, source: u64, field: &'static str, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let mut output = String::new();
        let index = match self.prose {
            Some((item, kind, index)) if (item, kind) == (source, field) => index,
            _ => {
                let index = self.start(json!({"type": field, field: ""}), &mut output);
                self.prose = Some((source, field, index));
                index
            }
        };
        let kind = if field == "thinking" {
            "thinking_delta"
        } else {
            "text_delta"
        };
        output.push_str(&delta(index, kind, field, text));
        output
    }

    pub(super) fn tool(&mut self, source: u64, id: &Value, name: &str) -> String {
        let mut output = String::new();
        let index = self.start(
            json!({
                "type": "tool_use", "id": id.as_str().unwrap_or("tool-call"),
                "name": name, "input": {}
            }),
            &mut output,
        );
        self.tools.insert(source, index);
        self.tool_seen = true;
        output
    }

    pub(super) fn arguments(&self, source: u64, arguments: &str) -> String {
        self.tools.get(&source).map_or_else(String::new, |&index| {
            delta(index, "input_json_delta", "partial_json", arguments)
        })
    }

    pub(super) fn done(&mut self, source: u64) -> String {
        if self.prose.is_some_and(|(item, ..)| item == source) {
            return self.close_prose();
        }
        self.tools.remove(&source).map(stop).unwrap_or_default()
    }

    pub(super) fn finish(&mut self) -> String {
        let mut output = self.close_prose();
        for index in std::mem::take(&mut self.tools).into_values() {
            output.push_str(&stop(index));
        }
        output
    }

    fn start(&mut self, block: Value, output: &mut String) -> usize {
        output.push_str(&self.close_prose());
        let index = self.next;
        self.next += 1;
        output.push_str(&sse(
            "content_block_start",
            json!({
                "type": "content_block_start", "index": index, "content_block": block
            }),
        ));
        index
    }

    fn close_prose(&mut self) -> String {
        self.prose
            .take()
            .map(|(_, _, index)| stop(index))
            .unwrap_or_default()
    }
}

fn delta(index: usize, kind: &str, field: &str, text: &str) -> String {
    sse(
        "content_block_delta",
        json!({"type": "content_block_delta", "index": index, "delta": {"type": kind, field: text}}),
    )
}

fn stop(index: usize) -> String {
    sse(
        "content_block_stop",
        json!({"type": "content_block_stop", "index": index}),
    )
}
