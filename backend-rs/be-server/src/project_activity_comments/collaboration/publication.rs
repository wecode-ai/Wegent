// SPDX-License-Identifier: Apache-2.0

//! Validate the turn, reuse already published messages, and close streaming guidance.
use super::super::{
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
use wegent_project_coordination::loop_item_executions::CommentExecution;

pub(super) struct Publication<'a> {
    pub dispatch: &'a CommentExecution,
    pub identity: &'a Identity,
    pub author: &'a Author<'a>,
    pub scope: &'a str,
    pub body: &'a str,
    pub mentions: &'a [Value],
    pub target: Option<&'a str>,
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
fn verify(
    row: &Message,
    key: &str,
    body: &str,
    mentions: &[Value],
    target: &str,
    explicit: bool,
) -> Result<(), FastApiError> {
    if row.content != body {
        return Err(conflict(
            "The public message identity already has different content",
        ));
    }
    let alias = row.meta()["collaboration_public_reply_key"] == key;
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
    ) -> Result<Option<String>, WriteError> {
        let who = self.identity;
        let fallback = || self.author.activity.as_ref().map(|a| a.message_id.clone());
        let Some(trigger) = who
            .execution_trigger_comment_id
            .as_ref()
            .or(who.trigger_comment_id.as_ref())
        else {
            return Ok(fallback());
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
        Ok(found.map(|m| m.message_id).or_else(fallback))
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
        let filter = format!(
            "{} AND project_chat_messages.agent_id = {agent}",
            self.scope
        );
        if let Some(row) = first(tx, &format!("{filter} AND {} = {client}", status_key())).await? {
            verify(
                &row,
                key,
                self.body.trim(),
                self.mentions,
                &reply.message_id,
                self.target.is_some(),
            )?;
            return Ok(Some(row.id));
        }
        if self.target.is_some()
            || !self.mentions.is_empty()
            || self.identity.phase == Some(Phase::Start)
        {
            return Ok(None);
        }
        let boundary = self
            .author
            .activity
            .as_ref()
            .map(|m| format!(" AND project_chat_messages.id > {}", m.id))
            .unwrap_or_default();
        let filter = format!(
            "{filter} AND project_chat_messages.runtime_task_id = {} AND \
             project_chat_messages.content = {} AND {LIVE} AND {} IS NULL AND \
             JSON_UNQUOTE(JSON_EXTRACT(project_chat_messages.metadata, '$.activity_type')) = \
             'manager_status_comment' AND JSON_UNQUOTE(JSON_EXTRACT(project_chat_messages.metadata, \
             '$.dispatch_id')) = {}{boundary} ORDER BY project_chat_messages.id DESC",
            lit(&self.identity.task_id),
            lit(self.body.trim()),
            status_key(),
            lit(&self.identity.dispatch_id)
        );
        let status = first(tx, &filter).await?;
        let Some(row) = status else { return Ok(None) };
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
        metadata(self.identity, self.author, self.mentions, mirror)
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
            lit(self.body),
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
        meta["collaboration_turn_start"] = json!(true)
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
    fn retries_compare_body_mentions_and_explicit_target() {
        let mut row = Message {
            content: "answer".into(),
            ..Default::default()
        };
        assert!(verify(&row, "key", "answer", &[], "", false).is_ok());
        assert!(verify(&row, "key", "other", &[], "", false).is_err());
        assert!(verify(&row, "key", "answer", &[json!({"type":"user"})], "", false).is_err());
        assert!(verify(&row, "key", "answer", &[], "start", false).is_err());
        row.metadata = Some(brz_mysql::Json(
            json!({"collaboration_public_reply_key":"key"}),
        ));
        assert!(verify(&row, "key", "answer", &[], "start", false).is_ok());
        assert!(verify(&row, "key", "answer", &[], "start", true).is_err());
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
