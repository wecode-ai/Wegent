// SPDX-License-Identifier: Apache-2.0

//! Public Issue projection of runtime responses. The native transcript keeps all phases.

use std::{borrow::Cow, ops::Deref, sync::OnceLock};

use super::RuntimeIdentity;
use serde_json::Value;

/// Execution, chat, replay and notification delivery share one extraction.
/// Keep it lazy so discarded events and stream deltas need no completion parsing.
pub(super) struct IssueEvent<'a> {
    identity: &'a RuntimeIdentity<'a>,
    text: OnceLock<Option<Cow<'a, str>>>,
}

impl RuntimeIdentity<'_> {
    pub(super) fn for_issue(&self) -> IssueEvent<'_> {
        IssueEvent {
            identity: self,
            text: OnceLock::new(),
        }
    }
}

impl<'a> Deref for IssueEvent<'a> {
    type Target = RuntimeIdentity<'a>;

    fn deref(&self) -> &Self::Target {
        self.identity
    }
}

impl IssueEvent<'_> {
    pub(super) fn final_text(&self) -> Option<&str> {
        self.text
            .get_or_init(|| final_text(self.identity.payload))
            .as_deref()
    }
}

fn private_output(source: &Value) -> bool {
    ["valueOrigin", "value_origin"]
        .into_iter()
        .any(|key| matches!(source[key].as_str(), Some("process_fallback" | "empty")))
        || ["phase", "channel"].into_iter().any(|key| {
            source[key].as_str().is_some_and(|phase| {
                let phase = phase.trim();
                phase.eq_ignore_ascii_case("commentary") || phase.eq_ignore_ascii_case("analysis")
            })
        })
}

pub(super) fn private_event(payload: &Value) -> bool {
    private_output(payload) || private_output(&payload["data"])
}

fn output_parts(item: &Value) -> impl Iterator<Item = &Value> {
    item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "output_text")
}

/// None preserves a legacy stream with no terminal text. An explicit empty
/// result clears its preview so a process message cannot become the answer.
pub(super) fn final_text(payload: &Value) -> Option<Cow<'_, str>> {
    let data = &payload["data"];
    let response = &data["response"];
    let sources = [data, &data["result"], payload, &payload["result"]];
    if sources.into_iter().any(private_output) || private_output(response) {
        return Some(Cow::Borrowed(""));
    }
    let direct = sources.into_iter().find_map(|source| {
        ["value", "text", "content", "output_text"]
            .into_iter()
            .find_map(|key| source[key].as_str().filter(|text| !text.is_empty()))
    });
    let Some(output) = response["output"].as_array() else {
        return direct.map(Cow::Borrowed);
    };
    let items = output
        .iter()
        .filter(|item| item["type"] == "message" && item["role"] == "assistant");
    // A flattened value may include private parts. Only rebuild mixed output.
    if let Some(text) = direct
        && !items
            .clone()
            .any(|item| private_output(item) || output_parts(item).any(private_output))
    {
        return Some(Cow::Borrowed(text));
    }

    let mut text: Option<Cow<'_, str>> = None;
    for item in items {
        if private_output(item) {
            text.get_or_insert(Cow::Borrowed(""));
            continue;
        }
        for part in output_parts(item) {
            if private_output(part) {
                text.get_or_insert(Cow::Borrowed(""));
            } else if let Some(value) = part["text"].as_str() {
                match &mut text {
                    Some(result) if !result.is_empty() => result.to_mut().push_str(value),
                    _ => text = Some(Cow::Borrowed(value)),
                }
            }
        }
    }
    text
}
