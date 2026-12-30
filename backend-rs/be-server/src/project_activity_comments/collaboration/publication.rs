// SPDX-License-Identifier: Apache-2.0

//! Validate the turn, reuse already published messages, and close streaming guidance.
use super::super::{
    CommentBody,
    automation::{ReplyContext, reply_context_on},
    repository::{mysql_literal as lit, public_reply_key, sha256_hex},
    write::WriteError,
};
use super::{
    Identity, LIVE, Message, Phase, author::Author, conflict, invalid, messages, too_early,
};
use crate::{http_compat::FastApiError, json_compat::python_json_value};
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use wegent_project_coordination::{
    loop_item_executions::CommentExecution, project_group_access::manager_reply_decision_id,
};

pub(super) struct Publication<'a> {
    pub dispatch: &'a CommentExecution,
    pub identity: &'a Identity,
    pub author: &'a Author<'a>,
    pub scope: &'a str,
    pub body: &'a CommentBody<'a>,
    pub mentions: &'a [Value],
    pub target: Option<&'a str>,
}
pub(super) struct TurnStart {
    pub dispatch: i64,
    pub member: Option<i64>,
    id: i64,
    sender: String,
    key: String,
    metadata: Value,
}

// Only the server-recorded execution IDs select authority rows. A client
// reference never substitutes for dispatch, device or speaker verification.
pub(super) async fn load_start(
    tx: &mut impl MysqlTransaction,
    project: &str,
    item: &str,
    id: &str,
) -> Result<TurnStart, WriteError> {
    let sql = format!(
        "SELECT id,sender_id,client_message_id,metadata FROM project_chat_messages \
         WHERE project_id=? AND task_id=? AND message_id=? AND sender_type='agent' \
         AND {LIVE} FOR UPDATE"
    );
    let row: Option<(i64, String, String, brz_mysql::Json<Value>)> =
        tx.fetch_optional(sql, (project, item, id)).await?;
    let (id, sender, key, brz_mysql::Json(metadata)) =
        row.ok_or_else(|| conflict("Missing Issue turn start"))?;
    let dispatch = metadata["turn_dispatch_execution_id"]
        .as_i64()
        .filter(|_| metadata["collaboration_turn_start"] == true)
        .ok_or_else(|| conflict("Missing Issue turn binding"))?;
    Ok(TurnStart {
        dispatch,
        member: metadata["turn_member_execution_id"].as_i64(),
        id,
        sender,
        key,
        metadata,
    })
}

fn status_key() -> String {
    let field =
        r#"JSON_EXTRACT(project_chat_messages.metadata, '$.\"collaboration_public_reply_key\"')"#;
    format!("CASE {field} WHEN 'null' THEN NULL ELSE JSON_UNQUOTE({field}) END")
}
fn flag(key: &str) -> String {
    format!(
        r#"CASE JSON_EXTRACT(project_chat_messages.metadata, '$.\"{key}\"') WHEN 'null' THEN NULL WHEN true THEN true ELSE false END"#
    )
}
async fn first(
    tx: &mut impl MysqlTransaction,
    filter: &str,
) -> Result<Option<Message>, WriteError> {
    tx.fetch_optional(messages(&format!("{filter} LIMIT 1")), ())
        .await
        .map_err(WriteError::from)
}
fn matches_decision(row: &Message, body: &CommentBody<'_>) -> bool {
    let Some(digest) = row.meta()["collaboration_output_sha256"].as_str() else {
        return body.decision_digest().is_none() && row.content == body.normalized;
    };
    body.decision_digest() == Some(digest)
        && (row.content == body.text
            || wegent_protocol::collaboration::activity_preview(&row.content) == body.text)
}

fn verify(
    row: &Message,
    key: &str,
    body: &CommentBody<'_>,
    mentions: &[Value],
    target: &str,
    explicit: bool,
) -> Result<(), FastApiError> {
    let alias = row.meta()["collaboration_public_reply_key"] == key;
    // Existing, non-summarized comments still require an exact body match.
    let matches = if alias {
        matches_decision(row, body)
    } else if let Some(digest) = row.meta()["collaboration_output_sha256"].as_str() {
        body.digest.as_deref() == Some(digest) && row.content == body.text
    } else {
        row.content == body.original
    };
    if !matches {
        return Err(conflict(
            "The public message identity already has different content",
        ));
    }
    let expected = if alias && !explicit { "" } else { target };
    if row.reply != expected {
        return Err(conflict(
            "The public message identity has another reply target",
        ));
    }
    if row
        .meta()
        .get("mentions")
        .map_or(!mentions.is_empty(), |v| {
            v.as_array().map(Vec::as_slice) != Some(mentions)
        })
    {
        return Err(conflict(
            "The public message identity has different mentions",
        ));
    }
    Ok(())
}
impl Publication<'_> {
    pub fn key(&self, id: &str) -> String {
        let row = &self.dispatch.execution;
        public_reply_key(
            &row.cloud_project_id,
            &row.loop_item_id,
            &row.runtime_device_id,
            &self.identity.task_id,
            id,
        )
    }
    pub async fn mirror(
        &self,
        tx: &mut impl MysqlTransaction,
        runs: &[CommentExecution],
    ) -> Result<(Option<String>, Option<i64>), WriteError> {
        let who = self.identity;
        let fallback = || self.author.activity.as_ref().map(|a| a.message_id.clone());
        let Some(trigger) = who
            .execution_trigger_comment_id
            .as_ref()
            .or(who.trigger_comment_id.as_ref())
        else {
            return Ok((fallback(), None));
        };
        if who
            .trigger_comment_id
            .as_ref()
            .is_some_and(|id| id != trigger)
        {
            return Err(invalid("The reply and execution have different triggers").into());
        }
        let run = runs
            .iter()
            .find(|r| {
                r.execution.executor_owner_user_id == self.dispatch.execution.executor_owner_user_id
                    && r.execution.runtime_task_id == who.task_id
                    && r.origin()["comment_trigger_message_id"] == *trigger
                    && r.origin()["dispatch_id"] == who.dispatch_id
            })
            .ok_or_else(|| conflict("The comment does not match this execution turn"))?;
        let filter = format!(
            "{} AND project_chat_messages.sender_type = 'agent' AND project_chat_messages.agent_id = \
             {} AND project_chat_messages.trigger_message_id = {} AND {LIVE} AND \
             CAST(JSON_EXTRACT(project_chat_messages.metadata, '$.execution_id') AS SIGNED INTEGER) \
             = {}",
            self.scope,
            lit(&self.author.id),
            lit(trigger),
            run.execution.id
        );
        let found = first(tx, &filter).await?;
        // Only automatic replies carry the execution trigger as well as the
        // reply target. Explicit replies must keep their own thread identity.
        let execution = who
            .execution_trigger_comment_id
            .as_deref()
            .filter(|id| Some(*id) == who.trigger_comment_id.as_deref())
            .map(|_| run.execution.id);
        Ok((found.map(|m| m.message_id).or_else(fallback), execution))
    }
    // The Issue lock serializes this transition with starts, duplicates and late replies.
    pub(super) async fn settle_turn(
        &self,
        tx: &mut impl MysqlTransaction,
        start: TurnStart,
    ) -> Result<i64, WriteError> {
        let who = self.identity;
        let status = who
            .turn_status
            .as_deref()
            .ok_or_else(|| invalid("Missing turn outcome"))?;
        let meta = &start.metadata;
        if start.sender != self.author.id
            || start.key != self.key(&who.message_id)
            || meta["dispatch_id"] != who.dispatch_id
            || self.target.is_some()
            || !self.mentions.is_empty()
        {
            return Err(conflict("Turn receipt does not match the original dispatch").into());
        }
        match meta["collaboration_turn_status"].as_str() {
            Some(previous) if previous == status => return Ok(start.id),
            Some("running") => {}
            _ => return Err(conflict("Invalid Issue turn transition").into()),
        }
        // The start has no stream revision. Its single terminal revision wins
        // over a stale start even when both timestamps have the same precision.
        tx.execute(
            "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,\
             '$.collaboration_turn_status',?,'$.runtime_event_sequence','1'), updated_at=CURRENT_TIMESTAMP(6) WHERE id=?",
            (status, start.id),
        ).await?;
        Ok(start.id)
    }

    pub async fn reply(&self, tx: &mut impl MysqlTransaction) -> Result<ReplyContext, WriteError> {
        let who = self.identity;
        let mut target = self.target.map(str::to_owned);
        if target.is_none()
            && who.phase == Some(Phase::Output)
            && let Some(turn) = &who.turn_id
        {
            let filter = format!(
                "{} AND project_chat_messages.sender_type = 'agent' AND project_chat_messages.sender_id \
                 = {} AND project_chat_messages.client_message_id = {} AND {LIVE} AND {} IS true",
                self.scope,
                lit(&self.author.id),
                lit(&self.key(turn)),
                flag("collaboration_turn_start")
            );
            let start = first(tx, &filter)
                .await?
                .ok_or_else(|| too_early("Issue turn start comment has not been published"))?;
            target = Some(start.message_id);
        }
        let row = &self.dispatch.execution;
        reply_context_on(
            tx,
            &row.cloud_project_id,
            &row.loop_item_id,
            target.as_deref(),
        )
        .await?
        .map_err(WriteError::from)
    }

    pub async fn previous(
        &self,
        tx: &mut impl MysqlTransaction,
        key: &str,
        reply: &ReplyContext,
        reply_execution: Option<i64>,
    ) -> Result<Option<i64>, WriteError> {
        let agent = lit(&self.author.id);
        let client = lit(key);
        let existing = first(
            tx,
            &format!(
                "project_chat_messages.sender_type = 'agent' AND project_chat_messages.sender_id = \
             {agent} AND project_chat_messages.client_message_id = {client}"
            ),
        )
        .await?;
        if let Some(row) = existing {
            verify(
                &row,
                key,
                self.body,
                self.mentions,
                &reply.message_id,
                self.target.is_some(),
            )?;
            return Ok(Some(row.id));
        }
        // A question has its own retry key and can never mirror a status decision.
        if self.identity.wait_for_reply || self.author.member().is_some() {
            return Ok(None);
        }
        let mut filter = format!(
            "{} AND project_chat_messages.agent_id = {agent}",
            self.scope
        );
        // Limit a resumed manager's automatic output to this execution's
        // two receipts, including on retries after the dispatch has moved on.
        if let Some(execution) = reply_execution {
            let row = &self.dispatch.execution;
            let id = |receipt| {
                lit(&manager_reply_decision_id(
                    &row.cloud_project_id,
                    &row.loop_item_id,
                    &self.identity.dispatch_id,
                    execution,
                    receipt,
                ))
            };
            filter.push_str(&format!(
                " AND project_chat_messages.message_id IN ({}, {})",
                id("progress_decision"),
                id("final_decision")
            ));
        }
        if let Some(row) = first(tx, &format!("{filter} AND {} = {client}", status_key())).await? {
            verify(
                &row,
                key,
                self.body,
                self.mentions,
                &reply.message_id,
                self.target.is_some() && reply_execution.is_none(),
            )?;
            return Ok(Some(row.id));
        }
        if (self.target.is_some() && reply_execution.is_none())
            || !self.mentions.is_empty()
            || self.identity.phase == Some(Phase::Start)
        {
            return Ok(None);
        }
        // A large decision was stored as a preview. Match the original
        // digest, never a shared prefix or a case-insensitive SQL match.
        let content = if let Some(digest) = self.body.decision_digest() {
            format!(
                "project_chat_messages.metadata->>'$.collaboration_output_sha256' = {}",
                lit(digest)
            )
        } else {
            format!(
                "project_chat_messages.content = {} AND project_chat_messages.metadata->>'$.collaboration_output_sha256' IS NULL",
                lit(self.body.normalized)
            )
        };
        let boundary = self
            .author
            .activity
            .as_ref()
            .map(|m| format!(" AND project_chat_messages.id > {}", m.id))
            .unwrap_or_default();
        let filter = format!(
            "{filter} AND project_chat_messages.runtime_task_id = {} AND \
             {content} AND {LIVE} AND {} IS NULL AND \
             JSON_UNQUOTE(JSON_EXTRACT(project_chat_messages.metadata, '$.activity_type')) = \
             'manager_status_comment' AND JSON_UNQUOTE(JSON_EXTRACT(project_chat_messages.metadata, \
             '$.dispatch_id')) = {}{boundary} ORDER BY project_chat_messages.id DESC",
            lit(&self.identity.task_id),
            status_key(),
            lit(&self.identity.dispatch_id)
        );
        let status = first(tx, &filter).await?;
        let Some(row) = status else { return Ok(None) };
        if !matches_decision(&row, self.body) {
            return Ok(None);
        }
        let mut meta = row.meta().clone();
        meta["collaboration_public_reply_key"] = json!(key);
        tx.execute(
            format!(
                "UPDATE project_chat_messages SET metadata={}, updated_at=now() WHERE \
             project_chat_messages.id = {}",
                lit(&python_json_value(&meta)),
                row.id
            ),
            (),
        )
        .await?;
        Ok(Some(row.id))
    }
    pub fn metadata(&self, mirror: Option<String>) -> Value {
        let mut meta = metadata(self.identity, self.author, self.mentions, mirror);
        if self.identity.turn_status.is_some() && self.identity.phase == Some(Phase::Start) {
            meta["turn_dispatch_execution_id"] = json!(self.dispatch.execution.id);
            if let Some(run) = self.author.execution {
                meta["turn_member_execution_id"] = json!(run.execution.id);
            }
        }
        self.body.record_digest(&mut meta);
        meta
    }

    pub async fn close_guidance(
        &self,
        tx: &mut impl MysqlTransaction,
        reply: &ReplyContext,
    ) -> Result<(), WriteError> {
        if reply.message_id.is_empty() {
            return Ok(());
        }
        let filter = format!(
            "{} AND project_chat_messages.trigger_message_id = {} AND \
             project_chat_messages.runtime_task_id = {} AND project_chat_messages.agent_id = {} AND \
             project_chat_messages.status = 'streaming' AND {} = true",
            self.scope,
            lit(&reply.message_id),
            lit(&self.identity.task_id),
            lit(&self.author.id),
            flag("collaboration_guidance")
        );
        let Some(row) = first(tx, &filter).await? else {
            return Ok(());
        };
        let mut meta = row.meta().clone();
        meta["run_status"] = json!("completed");
        let sql = format!(
            "UPDATE project_chat_messages SET metadata={}, status='completed', updated_at=now() \
             WHERE project_chat_messages.id = {}",
            lit(&python_json_value(&meta)),
            row.id
        );
        tx.execute(sql, ()).await?;
        Ok(())
    }
    pub fn insert(&self, id: &str, key: &str, reply: &ReplyContext, meta: &Value) -> String {
        let row = &self.dispatch.execution;
        let agent = lit(&self.author.id);
        let trigger = lit(&reply.message_id);
        let root = if reply.root_id.is_empty() {
            id
        } else {
            &reply.root_id
        };
        format!(
            "INSERT INTO project_chat_messages (message_id, client_message_id, project_id, task_id, \
             sender_type, sender_id, sender_name, message_type, content, metadata, trigger_message_id, \
             reply_to_message_id, thread_root_message_id, agent_id, runtime_device_id, runtime_task_id, \
             runtime_activity_key, status, deleted_at) VALUES ({}, {}, {}, {}, 'agent', {agent}, {}, 'text', \
             {}, {}, {trigger}, {trigger}, {}, {agent}, '', '', {}, 'completed', '1970-01-01 00:00:00')",
            lit(id),
            lit(key),
            lit(&row.cloud_project_id),
            lit(&row.loop_item_id),
            lit(&self.author.name),
            lit(&self.body.text),
            lit(&python_json_value(meta)),
            lit(root),
            lit(&sha256_hex(format!("message\0{id}").as_bytes()))
        )
    }
}

fn metadata(
    identity: &Identity,
    author: &Author<'_>,
    mentions: &[Value],
    mirror: Option<String>,
) -> Value {
    let mut meta = json!({"execution_dispatch":"comment_only","collaboration_public_reply":true,"dispatch_id":identity.dispatch_id});
    if !mentions.is_empty() {
        meta["mentions"] = json!(mentions)
    }
    if identity.phase == Some(Phase::Start) {
        meta["collaboration_turn_start"] = json!(true);
        if identity.turn_status.is_some() {
            meta["collaboration_turn_status"] = json!("running");
        }
    } else if identity.phase == Some(Phase::Output) {
        meta["collaboration_turn_output"] = json!(true)
    }
    if let Some(id) = mirror {
        meta["collaboration_execution_activity_id"] = json!(id)
    }
    if let Some(member) = author.member() {
        meta["collaboration_member_activity_id"] = json!(member.message_id);
        if member.meta()["activity_type"] != "member_execution" {
            meta["collaboration_member_execution_id"] = member.meta()["execution_id"].clone()
        }
    } else {
        meta["manager_runtime_task_id"] = json!(identity.task_id)
    }
    meta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_output_is_bounded_without_losing_retry_identity() {
        let identity = Identity::decode(&json!({
            "device_id":"d","task_id":"t","dispatch_id":"g","message_id":"m","phase":"output"
        }))
        .unwrap();
        let mut input = crate::project_activity_comments::decode_body(json!({
            "body":format!("定位完成\n{}甲", "证据".repeat(12000))
        }))
        .unwrap();
        let body = identity.public_body(&input).unwrap();
        assert!(body.original.len() > usize::from(u16::MAX));
        assert_eq!(body.text, "定位完成…");
        let mut meta = json!({});
        body.record_digest(&mut meta);
        let mut row = Message {
            content: body.text.to_string(),
            metadata: Some(brz_mysql::Json(meta)),
            ..Default::default()
        };
        assert!(verify(&row, "key", &body, &[], "", false).is_ok());
        let spaced = format!(" \n{}\n", input.body);
        let repeated = CommentBody::prepare(&spaced, true).unwrap();
        assert!(verify(&row, "key", &repeated, &[], "", false).is_err());
        row.metadata.as_mut().unwrap().0["collaboration_public_reply_key"] = json!("key");
        assert!(verify(&row, "key", &repeated, &[], "", false).is_ok());
        input.body.pop();
        input.body.push('乙');
        assert_eq!(identity.public_body(&input).unwrap().text, row.content);
        assert!(
            verify(
                &row,
                "key",
                &identity.public_body(&input).unwrap(),
                &[],
                "",
                false
            )
            .is_err()
        );
    }

    #[test]
    fn executor_preview_requires_matching_decision_text_and_full_digest() {
        let exact = "a".repeat(500);
        let spaced = format!(" {exact}\n");
        let row = Message {
            content: exact,
            ..Default::default()
        };
        assert!(matches_decision(
            &row,
            &CommentBody::prepare(&spaced, true).unwrap()
        ));
        for n in [600, 24000] {
            let full = format!("结论\n{}", "证".repeat(n));
            let decision = CommentBody::decision(&full, true).unwrap();
            let mut meta = json!({"collaboration_public_reply_key":"key"});
            decision.record_digest(&mut meta);
            let row = Message {
                content: decision.text.to_string(),
                metadata: Some(brz_mysql::Json(meta)),
                ..Default::default()
            };
            let mut identity = Identity::decode(&json!({
                "device_id":"d","task_id":"t","dispatch_id":"g","message_id":"m",
                "phase":"output","output_sha256":sha256_hex(full.as_bytes())
            }))
            .unwrap();
            let mut input =
                crate::project_activity_comments::decode_body(json!({"body":"结论…"})).unwrap();
            let check =
                |who: &Identity,
                 input: &crate::project_activity_comments::ActivityCommentCreate| {
                    verify(
                        &row,
                        "key",
                        &who.public_body(input).unwrap(),
                        &[],
                        "",
                        false,
                    )
                    .is_ok()
                };
            assert!(check(&identity, &input));
            input.body = "其他…".into();
            assert!(!check(&identity, &input));
            input.body = "结论…".into();
            identity.output_sha256 = Some(sha256_hex(format!("{full}2").as_bytes()));
            assert!(!check(&identity, &input));
            identity.wait_for_reply = true;
            assert!(identity.public_body(&input).is_err());
        }
    }

    #[test]
    fn explicit_questions_and_replies_are_not_automatic_reports() {
        let source = json!({
            "device_id":"d","task_id":"t","dispatch_id":"g","message_id":"m","phase":"output"
        });
        let mut input =
            crate::project_activity_comments::decode_body(json!({"body":"长".repeat(600)}))
                .unwrap();
        for (field, value) in [
            ("phase", Value::Null),
            ("wait_for_reply", json!(true)),
            ("trigger_comment_id", json!("question")),
            ("execution_trigger_comment_id", json!("guidance")),
        ] {
            let mut target = source.clone();
            target[field] = value;
            let identity = Identity::decode(&target).unwrap();
            assert_eq!(identity.public_body(&input).unwrap().text, input.body);
        }
        let identity = Identity::decode(&source).unwrap();
        input.reply_to_comment_id = Some("question".into());
        assert_eq!(identity.public_body(&input).unwrap().text, input.body);
        input.reply_to_comment_id = None;
        input
            .mentions
            .push(json!({"type":"user","id":"9","label":"dev"}));
        assert_eq!(identity.public_body(&input).unwrap().text, input.body);
    }

    #[test]
    fn retries_compare_body_mentions_and_explicit_target() {
        let answer = CommentBody::prepare("answer", false).unwrap();
        let mut row = Message {
            content: "answer".into(),
            ..Default::default()
        };
        assert!(verify(&row, "key", &answer, &[], "", false).is_ok());
        assert!(
            verify(
                &row,
                "key",
                &CommentBody::prepare("other", false).unwrap(),
                &[],
                "",
                false
            )
            .is_err()
        );
        assert!(verify(&row, "key", &answer, &[json!({"type":"user"})], "", false).is_err());
        assert!(verify(&row, "key", &answer, &[], "start", false).is_err());
        row.metadata = Some(brz_mysql::Json(
            json!({"collaboration_public_reply_key":"key"}),
        ));
        assert!(verify(&row, "key", &answer, &[], "start", false).is_ok());
        assert!(verify(&row, "key", &answer, &[], "start", true).is_err());
    }

    #[test]
    fn turn_start_and_member_mirror_retain_distinct_execution_bindings() {
        let identity = Identity::decode(&json!({
            "device_id":"runner","task_id":"session","dispatch_id":"dispatch",
            "message_id":"turn","phase":"start"
        }))
        .expect("valid identity");
        let mut author = Author {
            id: "agent".into(),
            name: "Display".into(),
            activity: None,
            execution: None,
        };
        let manager = metadata(&identity, &author, &[], None);
        assert_eq!(manager["manager_runtime_task_id"], "session");
        assert_eq!(manager["collaboration_turn_start"], true);
        assert_eq!(manager["execution_dispatch"], "comment_only");
        assert!(manager.get("mentions").is_none());
        author.activity = Some(Message {
            message_id: "activity".into(),
            metadata: Some(brz_mysql::Json(
                json!({"dispatch_role":"member","execution_id":71}),
            )),
            ..Default::default()
        });
        let mentions = [json!({"type":"user","id":"9","label":"dev"})];
        let member = metadata(&identity, &author, &mentions, Some("mirror".into()));
        assert_eq!(member["collaboration_execution_activity_id"], "mirror");
        assert_eq!(member["collaboration_member_execution_id"], 71);
        assert_eq!(member["collaboration_member_activity_id"], "activity");
        assert_eq!(member["mentions"], json!(mentions));
        assert!(member.get("manager_runtime_task_id").is_none());
    }
}
