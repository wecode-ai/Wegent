// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use serde_json::Value;
use tokio::sync::{mpsc, oneshot, Mutex};

use crate::logging::log_executor_event;

use super::diagnostics::raw_log_preview;

/// Receives user or MCP interaction answers destined for Codex requests.
pub type CodexRequestUserInputReceiver = mpsc::Receiver<Value>;

/// A response already in flight when the user leaves can still contain a
/// question. Skip it before either notification stream sees a pending request.
pub(super) fn suppress_user_question(message: &mut Value) -> Option<Value> {
    match message["method"].as_str()? {
        "item/started" | "item/completed" => {
            if message["params"]["item"]["type"] == "agentMessage" {
                message["params"]["item"]
                    .as_object_mut()?
                    .remove("questions");
            }
            None
        }
        "item/tool/requestUserInput" => {
            let request_id = super::json_rpc_request_id(message)?;
            let mut answers = serde_json::Map::new();
            for question in message["params"]["questions"].as_array()? {
                let id = question["id"].as_str()?;
                if id.starts_with(super::MCP_TOOL_CALL_APPROVAL_QUESTION_ID_PREFIX)
                    || matches!(
                        id,
                        super::CODEX_APPROVAL_QUESTION_ID
                            | super::MCP_ELICITATION_APPROVAL_QUESTION_ID
                            | "implement"
                    )
                {
                    return None;
                }
                answers.insert(id.to_owned(), serde_json::json!({"answers":[]}));
            }
            Some(serde_json::json!({"id":request_id,"result":{"answers":answers}}))
        }
        _ => None,
    }
}

#[derive(Default)]
pub(super) struct InteractionAnswerRouterState {
    pending: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    buffered: HashMap<String, Value>,
    claimed: HashSet<String>,
    pub(super) closed: bool,
}

/// Correlates asynchronous interaction answers with pending Codex requests.
pub(super) struct InteractionAnswerRouter {
    pub(super) state: Arc<Mutex<InteractionAnswerRouterState>>,
}

impl InteractionAnswerRouter {
    /// Starts an answer router backed by the provided response channel.
    pub(super) fn new(mut receiver: CodexRequestUserInputReceiver) -> Arc<Self> {
        let router = Arc::new(Self {
            state: Arc::new(Mutex::new(InteractionAnswerRouterState::default())),
        });
        let state = router.state.clone();
        tokio::spawn(async move {
            while let Some(answer) = receiver.recv().await {
                let mut state = state.lock().await;
                let key = interaction_answer_key(&answer).or_else(|| {
                    (state.pending.len() == 1)
                        .then(|| state.pending.keys().next().cloned())
                        .flatten()
                });
                let Some(key) = key else {
                    log_executor_event(
                        "codex interaction answer discarded",
                        &[
                            ("pending_count", state.pending.len().to_string()),
                            ("buffered_count", state.buffered.len().to_string()),
                            ("answer_preview", raw_log_preview(&answer)),
                        ],
                    );
                    continue;
                };
                if let Some(sender) = state.pending.remove(&key) {
                    let _ = sender.send(Ok(answer));
                } else if !state.claimed.contains(&key) {
                    state.buffered.insert(key, answer);
                } else {
                    log_executor_event(
                        "codex interaction late answer discarded",
                        &[("request_id", key)],
                    );
                }
            }
            let mut state = state.lock().await;
            state.closed = true;
            for (_, sender) in state.pending.drain() {
                let _ = sender.send(Err("request_user_input response channel closed".to_owned()));
            }
        });
        router
    }

    /// Removes the waiter when an interaction expires.
    pub(super) async fn expire(&self, key: &str) {
        let mut state = self.state.lock().await;
        state.pending.remove(key);
        state.buffered.remove(key);
    }

    /// Waits for exactly one answer associated with a correlation key.
    pub(super) async fn receive(&self, key: String) -> Result<Option<Value>, String> {
        let receiver = {
            let mut state = self.state.lock().await;
            if !state.claimed.insert(key.clone()) {
                return Ok(None);
            }
            if let Some(answer) = state.buffered.remove(&key) {
                return Ok(Some(answer));
            }
            if state.closed {
                return Err("request_user_input response router closed".to_owned());
            }
            let (sender, receiver) = oneshot::channel();
            state.pending.insert(key, sender);
            receiver
        };
        receiver
            .await
            .map_err(|_| "request_user_input response router closed".to_owned())?
            .map(Some)
    }
}

fn interaction_answer_key(answer: &Value) -> Option<String> {
    answer
        .get("requestId")
        .or_else(|| answer.get("request_id"))
        .or_else(|| answer.get("itemId"))
        .or_else(|| answer.get("item_id"))
        .and_then(interaction_value_key)
}

/// Normalizes supported JSON correlation identifiers to strings.
pub(super) fn interaction_value_key(value: &Value) -> Option<String> {
    match value {
        Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn away_mode_skips_business_questions_without_deciding_approvals() {
        use serde_json::json;

        let mut message = json!({"id":7, "method":"item/tool/requestUserInput",
            "params":{"questions":[{"id":"scope"}]}});
        assert_eq!(
            suppress_user_question(&mut message),
            Some(json!({
                "id":7, "result":{"answers":{"scope":{"answers":[]}}}
            }))
        );
        for id in [
            "__mcp_approval",
            "__codex_approval",
            "mcp_tool_call_approval_12",
            "implement",
        ] {
            message["params"]["questions"][0]["id"] = json!(id);
            assert!(suppress_user_question(&mut message).is_none());
        }
        let mut notification = json!({"method":"item/completed", "params":{"item":{
            "type":"agentMessage", "text":"Progress", "questions":[{"title":"Which scope?"}]
        }}});
        assert!(suppress_user_question(&mut notification).is_none());
        assert_eq!(
            notification["params"]["item"],
            json!({"type":"agentMessage","text":"Progress"})
        );
    }

    #[tokio::test]
    async fn duplicate_receive_is_ignored_and_preserves_original_waiter() {
        let (sender, receiver) = mpsc::channel(1);
        let router = InteractionAnswerRouter::new(receiver);
        let original = {
            let router = router.clone();
            tokio::spawn(async move { router.receive("request-1".to_owned()).await })
        };
        loop {
            if router.state.lock().await.pending.contains_key("request-1") {
                break;
            }
            tokio::task::yield_now().await;
        }

        let duplicate = router.receive("request-1".to_owned()).await;
        sender
            .send(serde_json::json!({
                "requestId": "request-1",
                "answers": {"choice": "original"},
            }))
            .await
            .unwrap();

        assert_eq!(duplicate.unwrap(), None);
        assert_eq!(
            original.await.unwrap().unwrap().unwrap()["answers"]["choice"],
            "original"
        );
    }

    #[tokio::test]
    async fn expired_interaction_drops_late_answers_instead_of_buffering_them() {
        let (sender, receiver) = mpsc::channel(1);
        let router = InteractionAnswerRouter::new(receiver);
        let waiter = {
            let router = router.clone();
            tokio::spawn(async move { router.receive("0".to_owned()).await })
        };
        while !router.state.lock().await.pending.contains_key("0") {
            tokio::task::yield_now().await;
        }
        router.expire("0").await;
        assert!(waiter.await.unwrap().is_err());
        sender
            .send(serde_json::json!({"requestId": 0, "answers": {}}))
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(router.state.lock().await.buffered.is_empty());
        assert!(router.receive("0".to_owned()).await.unwrap().is_none());
    }
}
