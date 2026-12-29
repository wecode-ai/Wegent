// SPDX-License-Identifier: Apache-2.0

//! A dispatch activity is a progress card. Its log lives in the runtime,
//! and the manager reads the full report from the execution result.
use serde_json::Value;
use std::borrow::Cow;

pub(super) fn is_dispatch(metadata: &Value) -> bool {
    metadata["dispatch_protocol_version"] == 2
        && matches!(
            metadata["dispatch_role"].as_str(),
            Some("manager" | "member")
        )
}

pub fn summary<'a>(metadata: &Value, text: &'a str) -> Cow<'a, str> {
    if is_dispatch(metadata) {
        wegent_protocol::collaboration::activity_preview(text)
    } else {
        Cow::Borrowed(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bounds_only_dispatch_cards_and_respects_utf8() {
        let metadata = json!({"dispatch_protocol_version":2, "dispatch_role":"member"});
        let text = "测".repeat(wegent_protocol::collaboration::ACTIVITY_PREVIEW_CHARS);
        assert_eq!(summary(&metadata, &text), text);
        let full = format!("{text}试后续");
        assert_eq!(summary(&metadata, &full), format!("{text}…"));
        assert_eq!(
            summary(&metadata, &format!("Verified PR 42\n{full}")),
            "Verified PR 42…"
        );
        assert_eq!(summary(&json!({}), &full), full);
    }
}
