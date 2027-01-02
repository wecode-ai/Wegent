// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::AcpSession;
use serde_json::{json, Value};
use std::collections::BTreeMap;

// Child identities are owned by one connection. Dropping a session revokes all
// associations, including descendants. Never infer ownership from a message.
#[derive(Default)]
pub(super) struct ChildSessions(BTreeMap<String, String>);

impl ChildSessions {
    fn accepts(&mut self, root: &str, sender: &str, update: &Value) -> bool {
        if update["sessionUpdate"] == "_child_event"
            || (sender != root && !self.0.contains_key(sender))
        {
            return false;
        }
        if update["sessionUpdate"] == "subagent_update" {
            let Some(child) = update["sessionId"].as_str() else {
                return false;
            };
            if child.is_empty() || child == root || child.len() > 1024 {
                return false;
            }
            if let Some(owner) = self.0.get(child) {
                return owner == sender;
            }
            if self.0.len() >= 1024 || sender.len() > 1024 {
                return false;
            }
            self.0.insert(child.into(), sender.into());
        }
        true
    }
}

impl AcpSession {
    pub(super) fn route_update(&mut self, frame: &mut Value) -> bool {
        let params = &mut frame["params"];
        let Some(sender) = params["sessionId"].as_str() else {
            return false;
        };
        if !self
            .children
            .accepts(&self.session_id, sender, &params["update"])
        {
            return false;
        }
        if sender != self.session_id {
            let sender = sender.to_owned();
            let update = params["update"].take();
            params["update"] = json!({"sessionUpdate":"_child_event","sender":sender});
            params["update"]["event"] = update;
        } else if params["update"]["sessionUpdate"] == "session_info_update" {
            patch_info(&mut self.metadata, &params["update"]);
        }
        true
    }
}

pub(super) fn patch_info(metadata: &mut Value, update: &Value) {
    for key in ["title", "updatedAt"] {
        if let Some(value) = update
            .get(key)
            .filter(|v| v.is_null() || v.as_str().is_some_and(|s| s.len() <= 4096))
        {
            metadata["sessionInfo"][key] = value.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn children_require_announcement_and_cannot_be_reparented() {
        let mut children = ChildSessions::default();
        let announce = |id| json!({"sessionUpdate":"subagent_update","sessionId":id});
        assert!(!children.accepts("a", "b", &announce("c")));
        assert!(children.accepts("a", "a", &announce("b")));
        assert!(children.accepts("a", "b", &announce("c")));
        assert!(!children.accepts("a", "a", &announce("c")));
        assert!(!children.accepts("a", "c", &announce("a")));
        assert!(children.accepts("a", "c", &json!({"sessionUpdate":"agent_message_chunk"})));
    }
}
