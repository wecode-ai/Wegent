// SPDX-License-Identifier: Apache-2.0

//! A directed answer is held by one execution until it submits work, asks a
//! newer question or finishes. Only the elected attempt may transfer or return it.
use brz_mysql::{MysqlResult, MysqlTransaction};
use serde_json::Value;

pub struct ManagerAnswer {
    root: i64,
    execution: i64,
    dispatch: i64,
}

const CURRENT: &str = "id=? AND message_type='coordination' AND status='active'
    AND metadata->'$.manager_reply_execution_id'=CAST(? AS SIGNED)
    AND metadata->'$.manager_answer.execution_id'=metadata->'$.manager_reply_execution_id'
    AND metadata->'$.manager_answer.comment_id'=metadata->'$.manager_reply_comment_id'
    AND metadata->'$.manager_answer.question.execution_id'=CAST(? AS SIGNED)
    AND metadata->'$.pending_reply' IS NULL";

impl ManagerAnswer {
    pub fn from_origin(execution: i64, origin: &Value) -> Option<Self> {
        let root = origin["manager_question_root_id"].as_i64()?;
        let dispatch = origin["collaboration_dispatch_execution_id"].as_i64()?;
        (origin["dispatch_role"] == "manager" && root > 0 && dispatch > 0).then_some(Self {
            root,
            execution,
            dispatch,
        })
    }

    /// Lock before allocating another attempt. A hand-back, new question or
    /// closed dispatch invalidates both the retry and its authority.
    pub async fn lock_current(&self, tx: &mut impl MysqlTransaction) -> MysqlResult<bool> {
        let current: Option<(i64,)> = tx
            .fetch_optional(
                format!("SELECT id FROM project_chat_messages WHERE {CURRENT} FOR UPDATE"),
                (self.root, self.execution, self.dispatch),
            )
            .await?;
        Ok(current.is_some())
    }

    pub async fn transfer(&self, tx: &mut impl MysqlTransaction, retry: i64) -> MysqlResult<()> {
        let result = tx
            .execute(
                format!(
                    "UPDATE project_chat_messages SET metadata=JSON_SET(metadata,
                '$.manager_reply_execution_id',CAST(? AS SIGNED),
                '$.manager_answer.execution_id',CAST(? AS SIGNED)) WHERE {CURRENT}"
                ),
                (retry, retry, self.root, self.execution, self.dispatch),
            )
            .await?;
        if result.rows_affected != 1 {
            return Err(brz_mysql::MysqlError::InvalidQuery {
                reason: "The locked manager answer changed before retry".into(),
            });
        }
        Ok(())
    }

    /// Move the previous answer boundary onto the question. A delayed delivery
    /// of the same reply must never start another continuation.
    pub async fn restore(&self, tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
        tx.execute(
            format!(
                "UPDATE project_chat_messages SET metadata=JSON_SET(
                JSON_REMOVE(metadata,'$.manager_reply_execution_id','$.manager_reply_comment_id',
                    '$.manager_answer','$.progress_decision'),
                '$.pending_reply',JSON_SET(metadata->'$.manager_answer.question',
                    '$.after_comment_id',metadata->'$.manager_reply_comment_id')) WHERE {CURRENT}"
            ),
            (self.root, self.execution, self.dispatch),
        )
        .await?;
        Ok(())
    }
}
