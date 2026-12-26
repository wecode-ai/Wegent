// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The assignment outlives a member turn. Keep the original execution id for
//! the manager's receipt and follow only an authenticated reply in this thread.
use super::{WriteError, conflict, invalid};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::{
    loop_item_executions::CommentExecution, project_execution::Execution,
    project_group_access::coordination_key,
};

pub(crate) struct MemberReply {
    batch: i64,
    index: i64,
    anchor: i64,
    pending: Value,
}

impl MemberReply {
    // Both callers already hold the Issue lock. Resolve only the current
    // dispatch's last batch, never a historical discussion on the same Issue.
    async fn current(
        tx: &mut impl MysqlTransaction,
        execution: &Execution,
        origin: &Value,
        thread: &str,
    ) -> MysqlResult<Option<Self>> {
        let (Some(dispatch), Some(round), Some(assignment)) = (
            origin["dispatch_id"].as_str(),
            origin["coordination_round_id"].as_str(),
            origin["assignment_id"].as_str(),
        ) else {
            return Ok(None);
        };
        let project = execution.cloud_project_id.as_str();
        let issue = execution.loop_item_id.as_str();
        let root = coordination_key("issue_coordination", &[project, issue, dispatch]);
        let batch = coordination_key("manager_assignment", &[project, issue, dispatch, round]);
        let row: Option<(i64, i64, i64, Json<Value>)> = tx.fetch_optional(
            "SELECT b.id, CAST(e.ord-1 AS SIGNED), latest.id, JSON_OBJECT('question',e.pending)
             FROM project_chat_messages r
             JOIN project_chat_messages b ON b.message_id=? AND b.project_id=? AND b.task_id=?
             JOIN JSON_TABLE(b.metadata,'$.dispatch_assignments[*]' COLUMNS(ord FOR ORDINALITY,
                assignment_id VARCHAR(128) PATH '$.assignment_id', agent_id VARCHAR(128) PATH '$.agent_id',
                original BIGINT PATH '$.execution_id', continuation BIGINT PATH '$.continuation_execution_id',
                pending JSON PATH '$.pending_reply')) e ON BINARY e.assignment_id=BINARY ?
             JOIN loop_item_executions anchor ON anchor.id=COALESCE(e.continuation,e.original)
             JOIN project_chat_messages t ON t.message_id=? AND t.project_id=b.project_id
                AND t.task_id=b.task_id AND t.sender_type='agent' AND t.agent_id=e.agent_id
             JOIN loop_item_executions owner ON owner.id=CAST(COALESCE(
                t.metadata->>'$.collaboration_member_execution_id',t.metadata->>'$.execution_id') AS SIGNED)
                AND owner.cloud_project_id=b.project_id AND owner.loop_item_id=b.task_id
                AND owner.agent_id=e.agent_id AND owner.runtime_task_id=anchor.runtime_task_id
             JOIN loop_item_executions latest ON latest.id=(
                SELECT a.id FROM loop_item_executions a WHERE a.execution_scope=anchor.execution_scope
                AND a.cloud_project_id=b.project_id AND a.loop_item_id=b.task_id ORDER BY a.id DESC LIMIT 1)
             WHERE r.message_id=? AND r.status='active' AND r.message_type='coordination'
             AND r.metadata->>'$.project_id'=b.project_id AND r.metadata->>'$.issue_id'=b.task_id
             AND r.metadata->>'$.last_batch'=b.message_id AND b.metadata->>'$.activity_type'='manager_assignment'
             AND e.agent_id=? AND latest.agent_id=e.agent_id AND latest.runtime_task_id=?
             AND latest.status IN ('claimed','running','completed') FOR UPDATE OF b",
            (batch, project, issue, assignment, thread, root, execution.agent_id.as_str(), execution.runtime_task_id.as_str()),
        ).await?;
        Ok(row.map(|(batch, index, anchor, Json(mut data))| Self {
            batch,
            index,
            anchor,
            pending: data["question"].take(),
        }))
    }

    fn path(&self, field: &str) -> String {
        format!("$.dispatch_assignments[{}].{field}", self.index)
    }

    pub(super) async fn authorize_recipients(
        tx: &mut impl MysqlTransaction,
        dispatch: &CommentExecution,
        member: &CommentExecution,
        recipients: &std::collections::BTreeSet<i32>,
    ) -> Result<(), WriteError> {
        let run = &member.execution;
        if recipients.is_empty() {
            return Err(invalid("A blocking question requires a user mention").into());
        }
        // The current dispatch and member were both checked on publication.
        // Another respondent must be eligible in their own right.
        if recipients.iter().all(|u| {
            i64::from(*u) == run.assigner_user_id
                && run.assigner_user_id == dispatch.execution.assigner_user_id
        }) {
            return Ok(());
        }
        if member.origin().get("project_coordination").is_some()
            || !wegent_project_coordination::project_group_access::can_answer_on(
                &mut &mut *tx,
                &run.cloud_project_id,
                &dispatch.origin()["collaboration_group"],
                &run.agent_id,
                recipients,
            )
            .await?
        {
            return Err(invalid("The recipient cannot continue this collaboration group").into());
        }
        Ok(())
    }

    pub(super) async fn ask(
        tx: &mut impl MysqlTransaction,
        member: &CommentExecution,
        thread: &str,
        question_id: i64,
        recipients: &std::collections::BTreeSet<i32>,
    ) -> Result<(), WriteError> {
        if thread.is_empty() || recipients.is_empty() {
            return Err(invalid("A blocking question requires a thread and a user mention").into());
        }
        let run = &member.execution;
        let origin = member.origin();
        if origin["dispatch_role"] != "member"
            || !matches!(run.status.as_str(), "claimed" | "running")
        {
            return Err(conflict("A question requires a running member turn").into());
        }
        let current = Self::current(tx, run, origin, thread)
            .await?
            .ok_or_else(|| conflict("The member assignment is no longer active"))?;
        if current.anchor != run.id || current.pending["execution_id"] == run.id {
            return Err(conflict("The member turn is superseded or already waiting").into());
        }
        let pending = json!({"thread":thread,"question_id":question_id,"recipients":recipients,"execution_id":run.id});
        tx.execute(
            "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,?,CAST(? AS JSON)) WHERE id=?",
            (current.path("pending_reply"), Json(pending), current.batch),
        ).await?;
        Ok(())
    }

    pub(crate) async fn in_thread(
        tx: &mut impl MysqlTransaction,
        original: &Execution,
        origin: &Value,
        thread: &str,
    ) -> MysqlResult<Option<Self>> {
        if origin["dispatch_role"] != "member" || thread.is_empty() {
            return Ok(None);
        }
        Ok(Self::current(tx, original, origin, thread)
            .await?
            .filter(|current| {
                let pending = &current.pending;
                pending["execution_id"] == current.anchor && pending["thread"] == thread
            }))
    }

    // Comment persistence and execution are separate requests. A delayed
    // execution request must never answer a later question on the same card.
    pub(crate) fn accepts(&self, trigger: i64, user: i64) -> bool {
        self.pending["question_id"]
            .as_i64()
            .is_some_and(|id| trigger > id)
            && self.pending["recipients"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| *id == user))
    }

    pub(crate) async fn answered(
        self,
        tx: &mut impl MysqlTransaction,
        continuation: Option<i64>,
    ) -> MysqlResult<()> {
        let pending = self.path("pending_reply");
        if let Some(id) = continuation {
            tx.execute(
                "UPDATE project_chat_messages SET metadata=JSON_SET(JSON_REMOVE(metadata,?),?,CAST(? AS SIGNED)) WHERE id=?",
                (pending,self.path("continuation_execution_id"),id,self.batch),
            ).await?;
        } else {
            tx.execute(
                "UPDATE project_chat_messages SET metadata=JSON_REMOVE(metadata,?) WHERE id=?",
                (pending, self.batch),
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_newer_comment_from_a_recipient_can_answer_the_current_question() {
        let reply = MemberReply {
            batch: 1,
            index: 0,
            anchor: 2,
            pending: json!({"question_id":42, "recipients":[7,8]}),
        };
        assert!(!reply.accepts(41, 7));
        assert!(!reply.accepts(42, 7));
        assert!(!reply.accepts(43, 9));
        assert!(reply.accepts(43, 8));
    }
}
