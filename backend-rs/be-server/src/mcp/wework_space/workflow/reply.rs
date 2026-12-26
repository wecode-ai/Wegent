// SPDX-License-Identifier: Apache-2.0

use super::*;

impl DeviceManager {
    pub(super) fn active(&self, issue: &store::Node) -> bool {
        matches!(self.dispatch.status.as_str(), "claimed" | "running")
            && !matches!(issue.status.as_str(), "completed" | "cancelled")
    }
}

impl DecisionReply {
    pub(super) fn claim(&self, root: &mut Value, root_id: i64, status: &str) -> Result<(), Error> {
        let current = root["manager_reply_execution_id"] == self.execution;
        if self.comment <= root_id
            || (current && root["manager_reply_comment_id"] != self.comment)
            || (!current
                && (status != "active"
                    || root["manager_answer"].is_object()
                    || self.comment
                        <= root["manager_reply_comment_id"]
                            .as_i64()
                            .unwrap_or_default()))
        {
            return Err(denied());
        }
        if !current {
            if let Some(fields) = root.as_object_mut() {
                fields.remove("progress_decision");
            }
            root["manager_reply_execution_id"] = json!(self.execution);
            root["manager_reply_comment_id"] = json!(self.comment);
        }
        Ok(())
    }

    /// The server records the matching question and reply when it enqueues the
    /// continuation. An ordinary signed comment has no delegation authority.
    pub(super) fn require_plan(
        &self,
        root: &Value,
        root_id: i64,
        batch: &str,
        receipt: Option<&Value>,
    ) -> Result<(), Error> {
        if self.comment <= root_id || root["manager_reply_comment_id"] != self.comment {
            return Err(denied());
        }
        let answer = &root["manager_answer"];
        let allowed = if let Some(prior) = receipt {
            // The usual digest check still applies to a retry after handoff.
            root["last_batch"] == batch
                && root["manager_reply_execution_id"].is_null()
                && prior["manager_answer_execution_id"] == self.execution
        } else {
            root["manager_reply_execution_id"] == self.execution
                && answer["execution_id"] == self.execution
                && answer["comment_id"] == self.comment
                && answer["question"]["question_id"]
                    .as_i64()
                    .is_some_and(|id| id > 0 && id < self.comment)
                && answer["question"]["thread"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty())
        };
        allowed.then_some(()).ok_or_else(denied)
    }

    /// The answer authorizes this batch only. Subsequent turns must refresh
    /// the original dispatch grant. Keep the monotonic comment boundary.
    pub(super) fn hand_back(&self, root: &mut Value, batch: &mut Value) {
        batch["manager_answer_execution_id"] = json!(self.execution);
        if let Some(fields) = root.as_object_mut() {
            fields.remove("manager_answer");
            fields.remove("manager_reply_execution_id");
            fields.remove("progress_decision");
        }
    }
}

#[test]
fn only_the_matching_answer_can_submit_once_and_replay_its_current_receipt() {
    let reply = DecisionReply {
        execution: 4,
        comment: 12,
    };
    let mut root = json!({"manager_reply_execution_id":4,"manager_reply_comment_id":12});
    assert!(reply.require_plan(&root, 9, "r1", None).is_err());
    root["manager_answer"] =
        json!({"execution_id":4,"comment_id":12,"question":{"question_id":10,"thread":"thread"}});
    let other = DecisionReply {
        execution: 5,
        comment: 14,
    };
    assert!(other.claim(&mut root, 9, "active").is_err());
    for field in [
        "/execution_id",
        "/comment_id",
        "/question/question_id",
        "/question/thread",
    ] {
        let mut mismatch = root.clone();
        *mismatch["manager_answer"].pointer_mut(field).unwrap() = Value::Null;
        assert!(reply.require_plan(&mismatch, 9, "r1", None).is_err());
    }
    reply.require_plan(&root, 9, "r1", None).unwrap();
    let mut receipt = json!({});
    reply.hand_back(&mut root, &mut receipt);
    root["last_batch"] = json!("r1");
    assert!(root["manager_reply_execution_id"].is_null());
    assert!(root["manager_answer"].is_null());
    assert_eq!(root["manager_reply_comment_id"], 12);
    assert!(reply.claim(&mut root, 9, "active").is_err());
    assert!(reply.require_plan(&root, 9, "r2", None).is_err());
    reply.require_plan(&root, 9, "r1", Some(&receipt)).unwrap();
    root["last_batch"] = json!("r2");
    assert!(reply.require_plan(&root, 9, "r1", Some(&receipt)).is_err());
}
