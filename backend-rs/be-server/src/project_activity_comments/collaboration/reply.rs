// SPDX-License-Identifier: Apache-2.0

//! One question belongs to a single live turn. Its storage location follows the
//! existing coordination structure: the root for a manager, a batch slot for a member.
use super::{
    Identity, WriteError, conflict, invalid, manager_reply::ManagerReply,
    member_reply::MemberReply, mentions::Staged,
};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::{
    loop_item_executions::CommentExecution, project_chat_message::MessageRow,
    project_execution::Execution,
};

// The runtime task ID can be followed by "-execution-" and an i64.
pub(crate) const MANAGER_TURN_LIMIT: usize = 255 + "-execution-".len() + 19;

pub(super) async fn authorize_recipients(
    tx: &mut impl MysqlTransaction,
    dispatch: &CommentExecution,
    source: &CommentExecution,
    recipients: &std::collections::BTreeSet<i32>,
) -> Result<(), WriteError> {
    let run = &source.execution;
    if recipients.is_empty() {
        return Err(invalid("A blocking question requires a user mention").into());
    }
    // The current dispatch and speaker were both checked on publication.
    // Another respondent must be eligible in their own right.
    if recipients.iter().all(|u| {
        i64::from(*u) == run.assigner_user_id
            && run.assigner_user_id == dispatch.execution.assigner_user_id
    }) {
        return Ok(());
    }
    if source.origin().get("project_coordination").is_some()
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
    source: &CommentExecution,
    (who, answer): (&Identity, Option<super::authority::VerifiedAnswer>),
    thread: &str,
    message: &str,
    question: i64,
    audience: &Staged,
) -> Result<(), WriteError> {
    let run = &source.execution;
    if !matches!(run.status.as_str(), "claimed" | "running") {
        return Err(conflict("A question requires an active collaboration turn").into());
    }
    let mut pending = json!({
        "thread":thread, "message_id":message, "question_id":question,
        "recipients":audience.recipients, "execution_id":run.id,
        "recipient_names":audience.recipient_names, "waiting_since":chrono::Utc::now().to_rfc3339(),
    });
    let (row, path) = if source.is_dispatch() {
        let id = match answer {
            Some(signed) if signed.waiting => {
                return Err(conflict("The manager is already waiting").into());
            }
            Some(signed) => {
                if let Some(round) = signed.resumed_round {
                    if !super::manager_reply::registered_resume(tx, run, who, &round).await? {
                        return Err(conflict("The manager resume is no longer active").into());
                    }
                }
                signed.root
            }
            None => ManagerReply::target(tx, source, who).await?,
        };
        pending["runtime_task_id"] = json!(who.task_id);
        pending["turn_id"] = json!(who.turn_id);
        (id, "$.pending_reply".to_owned())
    } else {
        MemberReply::target(tx, source, thread).await?
    };
    tx.execute(
        "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,?,CAST(? AS JSON)) WHERE id=?",
        (path, Json(pending), row),
    )
    .await?;
    Ok(())
}

// Persistence and dispatch are separate requests. A delayed comment cannot
// answer a newer question, even if both questions share the same thread.
pub(super) fn accepts_reply(pending: &Value, trigger: i64, user: i64) -> bool {
    pending["question_id"]
        .as_i64()
        .is_some_and(|id| trigger > id)
        && trigger > pending["after_comment_id"].as_i64().unwrap_or_default()
        && pending["recipients"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| *id == user))
}

pub(crate) enum ReplyRoute {
    Ordinary,
    Discussion,
    Member(MemberReply),
    Manager(ManagerReply),
}

impl ReplyRoute {
    pub(crate) async fn resolve(
        tx: &mut impl MysqlTransaction,
        original: &Execution,
        origin: &Value,
        bound: &MessageRow,
        trigger: &MessageRow,
        user: i64,
    ) -> MysqlResult<Self> {
        if origin["dispatch_role"] == "manager" {
            return ManagerReply::route(tx, original, origin, bound, trigger, user).await;
        }
        let Some(member) = MemberReply::in_thread(tx, original, origin, thread(trigger)).await?
        else {
            return Ok(Self::Ordinary);
        };
        Ok(if member.accepts(trigger.id, user) {
            Self::Member(member)
        } else {
            Self::Discussion
        })
    }

    pub(crate) async fn enqueued(
        self,
        tx: &mut impl MysqlTransaction,
        comment: i64,
        execution: i64,
    ) -> MysqlResult<()> {
        match self {
            Self::Member(member) => member.answered(tx, Some(execution)).await,
            Self::Manager(manager) => manager.answered(tx, comment, execution).await,
            Self::Ordinary | Self::Discussion => Ok(()),
        }
    }
}

pub(super) fn thread(trigger: &MessageRow) -> &str {
    if trigger.thread_root_message_id.is_empty() {
        &trigger.reply_to_message_id
    } else {
        &trigger.thread_root_message_id
    }
}
