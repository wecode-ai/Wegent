// SPDX-License-Identifier: Apache-2.0

//! An Issue question suspends one manager turn, without closing the dispatch.
//! Publication and reply admission both hold the Issue lock before the root.
use super::{
    super::repository::sha256_hex,
    Identity, WriteError, conflict, invalid,
    reply::{ReplyRoute, accepts_reply, thread},
};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::{
    loop_item_executions::CommentExecution, project_chat_message::MessageRow,
    project_execution::Execution, project_group_access::coordination_key,
};

// An answer may be admitted after the investigation locked the Issue, even
// when its comment was published before the batch. Match the locked question.
pub(crate) fn investigation_matches(root: &Value, batch: &Value) -> bool {
    if !batch["investigation_execution_id"]
        .as_i64()
        .is_some_and(|id| id > 0)
    {
        return false;
    }
    let current = &root["manager_reply_execution_id"];
    let saved = &batch["manager_reply_execution_id"];
    let question = &batch["investigation_question_id"];
    if question.is_null() {
        return current == saved && root["pending_reply"].is_null();
    }
    if !question.as_i64().is_some_and(|id| id > 0) {
        return false;
    }
    if root["pending_reply"].is_object() {
        let pending = &root["pending_reply"];
        // Exhausted answer retries restore the original question and remove
        // reply authority. Only the same question can resume without that ID.
        let restored = current.is_null()
            && root["manager_answer"].is_null()
            && pending["after_comment_id"]
                .as_i64()
                .is_some_and(|id| id > question.as_i64().unwrap_or_default());
        return (current == saved || restored) && pending["question_id"] == *question;
    }
    let answer = &root["manager_answer"];
    current.as_i64().is_some_and(|id| id > 0)
        && answer["execution_id"] == *current
        && answer["comment_id"]
            .as_i64()
            .is_some_and(|id| id > question.as_i64().unwrap_or_default())
        && answer["comment_id"] == root["manager_reply_comment_id"]
        && (batch["manager_reply_comment_id"].is_null()
            || batch["manager_reply_comment_id"] == answer["comment_id"])
        && answer["question"]["question_id"] == *question
}

pub(crate) fn manager_resume_id(dispatch: &str, round: &str) -> String {
    sha256_hex(format!("manager-resume:{dispatch}:{round}").as_bytes())
}

pub(crate) fn manager_round_turn(dispatch: &str, round: &str) -> String {
    sha256_hex(json!([dispatch, round]).to_string().as_bytes())
}

pub(crate) struct ManagerReply {
    pub(crate) root: i64,
}

async fn active_root(
    tx: &mut impl MysqlTransaction,
    run: &Execution,
    dispatch: &str,
) -> MysqlResult<Option<(i64, Json<Value>)>> {
    let project = run.cloud_project_id.as_str();
    let issue = run.loop_item_id.as_str();
    let key = coordination_key("issue_coordination", &[project, issue, dispatch]);
    tx.fetch_optional(
        "SELECT id, JSON_OBJECT('pending_reply',metadata->'$.pending_reply',
         'reply',metadata->'$.manager_reply_execution_id','last_turn',metadata->'$.last_manager_turn',
         'batch',metadata->'$.last_batch') FROM project_chat_messages
         WHERE message_id=? AND message_type='coordination' AND status='active'
         AND metadata->>'$.project_id'=? AND metadata->>'$.issue_id'=? FOR UPDATE",
        (key,project,issue),
    ).await
}

// Only the original manager, a server-accepted resume after the latest batch,
// or the active answer execution may suspend the current round.
async fn current_turn(
    tx: &mut impl MysqlTransaction,
    run: &Execution,
    who: &Identity,
    root: &Value,
    turn: &str,
) -> MysqlResult<bool> {
    let task = who.task_id.as_str();
    if !root["pending_reply"].is_null() || root["last_turn"] == turn {
        return Ok(false);
    }
    if let Some(id) = root["reply"].as_i64() {
        if turn != format!("{task}-execution-{id}") {
            return Ok(false);
        }
        let active:Option<(i64,)> = tx.fetch_optional(
            "SELECT id FROM loop_item_executions WHERE id=? AND runtime_task_id=?
             AND cloud_project_id=? AND loop_item_id=? AND agent_id=? AND status IN ('claimed','running') FOR UPDATE",
            (id,task,run.cloud_project_id.as_str(),run.loop_item_id.as_str(),run.agent_id.as_str()),
        ).await?;
        return Ok(active.is_some());
    }
    let Some(batch) = root["batch"].as_str() else {
        return Ok(task == run.conversation_id() && turn == format!("{task}-initial"));
    };
    let round: Option<(String,)> = tx
        .fetch_optional(
            "SELECT CAST(metadata->>'$.coordination_round_id' AS CHAR CHARACTER SET utf8mb4)
         FROM project_chat_messages
         WHERE message_id=? AND project_id=? AND task_id=? AND agent_id=?
         AND metadata->>'$.dispatch_id'=? AND metadata->>'$.activity_type'='manager_assignment'",
            (
                batch,
                run.cloud_project_id.as_str(),
                run.loop_item_id.as_str(),
                run.agent_id.as_str(),
                who.dispatch_id.as_str(),
            ),
        )
        .await?;
    let Some((round,)) = round else {
        return Ok(false);
    };
    if turn != manager_round_turn(&who.dispatch_id, &round) {
        return Ok(false);
    }
    registered_resume(tx, run, who, &round).await
}

pub(super) async fn registered_resume(
    tx: &mut impl MysqlTransaction,
    run: &Execution,
    who: &Identity,
    round: &str,
) -> MysqlResult<bool> {
    let task = who.task_id.as_str();
    let resume:Option<(i64,)> = tx.fetch_optional(
        "SELECT id FROM project_chat_messages WHERE message_id=? AND runtime_task_id=?
         AND project_id=? AND task_id=? AND agent_id=? AND metadata->>'$.activity_type'='manager_execution'
         AND status IN ('pending','streaming') FOR UPDATE",
        (manager_resume_id(&who.dispatch_id,round),task,run.cloud_project_id.as_str(),run.loop_item_id.as_str(),run.agent_id.as_str()),
    ).await?;
    Ok(resume.is_some())
}

impl ManagerReply {
    pub(super) async fn target(
        tx: &mut impl MysqlTransaction,
        dispatch: &CommentExecution,
        who: &Identity,
    ) -> Result<i64, WriteError> {
        let turn = who
            .turn_id
            .as_deref()
            .ok_or_else(|| invalid("Manager turn is required"))?;
        let run = &dispatch.execution;
        let (id, Json(root)) = active_root(tx, run, &who.dispatch_id)
            .await?
            .ok_or_else(|| conflict("The collaboration is no longer active"))?;
        if dispatch.origin()["dispatch_protocol_version"] != 2
            || !current_turn(tx, run, who, &root, turn).await?
        {
            return Err(conflict("The manager turn is superseded or already waiting").into());
        }
        Ok(id)
    }

    pub(crate) async fn route(
        tx: &mut impl MysqlTransaction,
        original: &Execution,
        origin: &Value,
        bound: &MessageRow,
        trigger: &MessageRow,
        user: i64,
    ) -> MysqlResult<ReplyRoute> {
        let Some(dispatch) = origin["dispatch_id"]
            .as_str()
            .filter(|_| origin["dispatch_role"] == "manager")
        else {
            return Ok(ReplyRoute::Ordinary);
        };
        let question = bound
            .metadata
            .as_ref()
            .is_some_and(|m| m.0["wait_for_reply"] == true);
        let Some((root, Json(data))) = active_root(tx, original, dispatch).await? else {
            return Ok(if question {
                ReplyRoute::Discussion
            } else {
                ReplyRoute::Ordinary
            });
        };
        let pending = &data["pending_reply"];
        if pending.is_null() && !question {
            return Ok(ReplyRoute::Ordinary);
        }
        let thread = thread(trigger);
        // Another discussion may resume a signed read-only investigation. It
        // must never be treated as an answer to the outstanding question.
        if !question
            && pending.is_object()
            && pending["thread"] != thread
            && !thread.is_empty()
            && trigger.id > pending["question_id"].as_i64().unwrap_or(i64::MAX)
            && pending["execution_id"] == original.id
            && pending["runtime_task_id"] == bound.runtime_task_id
        {
            return Ok(ReplyRoute::Ordinary);
        }
        if pending["execution_id"] != original.id
            || pending["runtime_task_id"] != bound.runtime_task_id
            || pending["thread"] != thread
            || (question && pending["question_id"] != bound.id)
            || !accepts_reply(pending, trigger.id, user)
        {
            return Ok(ReplyRoute::Discussion);
        }
        Ok(ReplyRoute::Manager(Self { root }))
    }

    pub(crate) async fn answered(
        self,
        tx: &mut impl MysqlTransaction,
        comment: i64,
        execution: i64,
    ) -> MysqlResult<()> {
        // Move the locked question intact so terminal failure can reopen it
        // without reconstructing its recipients from a possibly edited comment.
        tx.execute(
            "UPDATE project_chat_messages SET metadata=JSON_SET(
             JSON_REMOVE(metadata,'$.pending_reply','$.progress_decision'),
             '$.manager_reply_execution_id',CAST(? AS SIGNED),'$.manager_reply_comment_id',CAST(? AS SIGNED),
             '$.manager_answer',JSON_OBJECT('question',metadata->'$.pending_reply',
             'execution_id',CAST(? AS SIGNED),'comment_id',CAST(? AS SIGNED))) WHERE id=?",
            (execution,comment,execution,comment,self.root),
        ).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
