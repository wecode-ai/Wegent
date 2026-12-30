// SPDX-License-Identifier: Apache-2.0

//! A2A content is untrusted data. Only the envelope and its size are checked
//! here. No part is fetched, decoded, or interpreted as a routing instruction.
use serde_json::Value;
use std::io::{self, Write};

pub const MAX_CONTENT_BYTES: usize = 16 * 1024;

pub fn valid_text(text: &str) -> bool {
    text.len() <= MAX_CONTENT_BYTES && !text.trim().is_empty()
}

// A single address key binds an immediate response, a stored receipt and an
// out-of-order delegation. Read only routing fields, never the nested payload.
#[derive(Clone, Copy, serde::Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Address<'a> {
    Agent {
        team_id: i64,
        instance_id: &'a str,
    },
    Assistant {
        group_id: &'a str,
        user_id: &'a str,
        address: &'a str,
    },
    External {
        project_id: &'a str,
        agent_id: &'a str,
    },
}

impl Address<'_> {
    /// Distinct recipients are counted once, even with different capabilities.
    pub fn identity(&self) -> String {
        match self {
            Self::Agent { team_id, .. } => format!("team:{team_id}"),
            Self::Assistant { user_id, .. } => format!("assistant:{user_id}"),
            Self::External {
                project_id,
                agent_id,
            } => format!("external:{project_id}:{agent_id}"),
        }
    }
}

/// Plain text is the compact form of a single unadorned text part.
pub fn valid_content(content: &Value) -> bool {
    match content {
        Value::String(text) => valid_text(text),
        Value::Array(parts) => {
            !parts.is_empty()
                && serde_json::to_writer(Budget(MAX_CONTENT_BYTES), parts).is_ok()
                && parts.iter().all(valid_part)
        }
        _ => false,
    }
}

fn valid_part(part: &Value) -> bool {
    let Some(fields) = part.as_object() else {
        return false;
    };
    let mut payloads = 0;
    for (field, value) in fields {
        match field.as_str() {
            "mediaType" | "filename" if value.as_str().is_some_and(valid_text) => (),
            "text" | "raw" | "url" if value.as_str().is_some_and(valid_text) => payloads += 1,
            "data" if !value.is_null() => payloads += 1,
            _ => return false,
        }
    }
    payloads == 1
}

// Stop at the wire budget without allocating a second copy of arbitrary JSON.
struct Budget(usize);
impl Write for Budget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or(io::ErrorKind::FileTooLarge)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn each_part_has_one_payload_and_shares_the_message_budget() {
        assert!(valid_content(&json!([
            {"text":"Review"}, {"data":{"targets":[1],"items":[]}},
            {"raw":"YQ==","filename":"a.txt","mediaType":"text/plain"},
            {"url":"https://example.org/asset"}
        ])));
        for invalid in [
            json!([]),
            json!([{"text":"  "}]),
            json!([{"filename":"empty"}]),
            json!([{"data":true,"text":"two"}]),
            json!([{"data":{},"role":"ROLE_AGENT"}]),
            json!([{"data":{"a":"x".repeat(MAX_CONTENT_BYTES / 2)}},
                   {"raw":"y".repeat(MAX_CONTENT_BYTES / 2)}]),
        ] {
            assert!(!valid_content(&invalid));
        }
    }
}
