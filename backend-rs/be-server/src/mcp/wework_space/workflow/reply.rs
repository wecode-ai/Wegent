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
        let retained = current
            && match root.get("manager_answer") {
                Some(answer) => {
                    answer["execution_id"] == self.execution && answer["comment_id"] == self.comment
                }
                None => {
                    root["manager_reply_comment_id"] == self.comment
                        && root["pending_reply"].is_null()
                }
            };
        if self.comment <= root_id
            || (self.comment
                <= root["investigation_comment_id"]
                    .as_i64()
                    .unwrap_or_default()
                && !retained)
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

    // A read-only round must not consume a pending question or its answer.
    pub(super) fn admit_investigation(
        &self,
        root: &mut Value,
        root_id: i64,
        batch: &str,
        receipt: Option<&Value>,
    ) -> Result<(), Error> {
        if let Some(prior) = receipt {
            return (root["last_batch"] == batch
                && prior["investigation_execution_id"] == self.execution
                && root["investigation_comment_id"] == self.comment)
                .then_some(())
                .ok_or_else(denied);
        }
        if self.comment <= root_id
            || self.comment
                <= root["investigation_comment_id"]
                    .as_i64()
                    .unwrap_or_default()
            || self.comment
                < root["manager_reply_comment_id"]
                    .as_i64()
                    .unwrap_or_default()
            || self.comment
                <= root["pending_reply"]["question_id"]
                    .as_i64()
                    .unwrap_or_default()
            || (root["manager_reply_comment_id"] == self.comment
                && root["manager_reply_execution_id"] != self.execution)
        {
            return Err(denied());
        }
        root["investigation_comment_id"] = json!(self.comment);
        Ok(())
    }

    // The transaction already verified the actor, device and signed comment turn.
    // Never replace a blocking answer or advance the comment boundary on replay.
    pub(super) fn admit_plan(
        &self,
        root: &mut Value,
        root_id: i64,
        status: &str,
        batch: &str,
        receipt: Option<&Value>,
    ) -> Result<(), Error> {
        if status != "active" || !root["pending_reply"].is_null() {
            return Err(denied());
        }
        if receipt.is_none() && root.get("manager_answer").is_none() {
            return self.claim(root, root_id, status);
        }
        self.require_plan(root, root_id, batch, receipt)
    }

    fn require_plan(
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
fn investigation_preserves_confirmation_and_rejects_stale_or_duplicate_turns() {
    let reply = DecisionReply {
        execution: 18,
        comment: 15,
    };
    for mut root in [
        json!({"pending_reply":{"question_id":12,"thread":"a"}}),
        json!({"manager_answer":{"execution_id":16,"comment_id":13},"manager_reply_execution_id":16,"manager_reply_comment_id":13}),
    ] {
        let before = root.clone();
        assert!(
            reply
                .admit_plan(&mut root, 9, "active", "qa", None)
                .is_err()
        );
        reply.admit_investigation(&mut root, 9, "qa", None).unwrap();
        assert_eq!(root["pending_reply"], before["pending_reply"]);
        assert_eq!(root["manager_answer"], before["manager_answer"]);
        assert!(
            reply
                .admit_investigation(&mut root, 9, "again", None)
                .is_err()
        );
        assert!(reply.claim(&mut root, 9, "active").is_err());
        root["last_batch"] = json!("qa");
        reply
            .admit_investigation(
                &mut root,
                9,
                "qa",
                Some(&json!({"investigation_execution_id":18})),
            )
            .unwrap();
        assert!(
            reply
                .admit_investigation(
                    &mut root,
                    9,
                    "qa",
                    Some(&json!({"investigation_execution_id":19}))
                )
                .is_err()
        );
    }
    assert!(
        reply
            .admit_investigation(
                &mut json!({"pending_reply":{"question_id":16}}),
                9,
                "qa",
                None
            )
            .is_err()
    );
}

#[test]
fn retained_progress_reply_can_continue_once_after_investigation() {
    let reply = DecisionReply {
        execution: 16,
        comment: 13,
    };
    let mut root = json!({});
    reply.claim(&mut root, 9, "active").unwrap();
    reply
        .admit_investigation(&mut root, 9, "inspect", None)
        .unwrap();
    assert!(
        reply
            .admit_investigation(&mut root, 9, "duplicate", None)
            .is_err()
    );
    let newer = DecisionReply {
        execution: 17,
        comment: 15,
    };
    newer
        .admit_investigation(&mut root, 9, "other", None)
        .unwrap();
    assert!(newer.claim(&mut root, 9, "active").is_err());
    reply
        .admit_plan(&mut root, 9, "active", "next", None)
        .unwrap();
    reply.hand_back(&mut root, &mut json!({}));
    assert!(reply.claim(&mut root, 9, "active").is_err());
}

#[test]
fn designated_answer_survives_investigation_once() {
    let reply = DecisionReply {
        execution: 4,
        comment: 12,
    };
    let mut root = json!({"manager_reply_execution_id":4,"manager_reply_comment_id":12,"manager_answer":{"execution_id":4,"comment_id":12,"question":{"question_id":10,"thread":"q"}}});
    reply
        .admit_investigation(&mut root, 9, "inspect", None)
        .unwrap();
    reply.claim(&mut root, 9, "active").unwrap();
    reply
        .admit_plan(&mut root, 9, "active", "implement", None)
        .unwrap();
    reply.hand_back(&mut root, &mut json!({}));
    assert!(reply.claim(&mut root, 9, "active").is_err());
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

#[test]
fn ordinary_comment_can_resume_once_without_displacing_a_question() {
    let reply = DecisionReply {
        execution: 793,
        comment: 15,
    };
    let mut root = json!({"manager_reply_comment_id":12});
    let submit = |root: &mut Value| reply.admit_plan(root, 9, "active", "qa", None);
    assert!(
        reply
            .admit_plan(&mut root, 9, "completed", "qa", None)
            .is_err()
    );
    let mut pending = json!({"pending_reply":{"question_id":13}});
    assert!(submit(&mut pending).is_err());
    let mut answered = json!({"manager_answer":{"execution_id":792,"comment_id":14}});
    assert!(submit(&mut answered).is_err());
    submit(&mut root).unwrap();
    let mut receipt = json!({});
    reply.hand_back(&mut root, &mut receipt);
    root["last_batch"] = json!("qa");
    reply
        .admit_plan(&mut root, 9, "active", "qa", Some(&receipt))
        .unwrap();
    assert!(
        reply
            .admit_plan(&mut root, 9, "active", "duplicate", None)
            .is_err()
    );
    let stale = DecisionReply {
        execution: 791,
        comment: 14,
    };
    assert!(
        stale
            .admit_plan(&mut root, 9, "active", "next", None)
            .is_err()
    );
}
