// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Result, ensure};
use brz_mysql::{Json, MysqlService, MysqlTransaction, MysqlTransactionService};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_channel_streaming::dingtalk_card::{
    DeliveredTemplateCard, TemplateCardConfig, TemplateCardDelivery,
};
use wegent_channel_streaming::dingtalk_card_inbox::CardActionInbox;

use crate::dingtalk_chatbot_owner::DingTalkDispatch;

#[derive(Serialize, Deserialize)]
pub(super) struct Plan {
    pub channel_id: i64,
    pub client_id: String,
    pub user_id: i64,
    #[serde(default)]
    pub owner_user_id: Option<i64>,
    pub task_id: i64,
    pub assistant_id: i64,
    pub user_subtask_id: i64,
    pub team_id: i64,
    pub bot_ids: Vec<i64>,
    #[serde(default)]
    pub task_mode: bool,
    #[serde(default)]
    pub image_turn: bool,
    #[serde(default)]
    pub attachment_ids: Vec<i64>,
    #[serde(default)]
    pub device_id: Option<String>,
    pub new_session: bool,
    pub request_id: String,
    pub card: TemplateCardDelivery,
    #[serde(default)]
    pub card_event_id: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Pending,
    OpeningCard,
    Delivered,
    Registered,
    SendingExecution,
    Acknowledged,
    RegisterRejectedCard,
    ModelNotFound,
    Failed,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::OpeningCard => "opening_card",
            Self::Delivered => "delivered",
            Self::Registered => "registered",
            Self::SendingExecution => "sending_execution",
            Self::Acknowledged => "acknowledged",
            Self::RegisterRejectedCard => "register_rejected_card",
            Self::ModelNotFound => "model_not_found",
            Self::Failed => "failed",
        }
    }

    fn may_advance(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Pending, Self::OpeningCard | Self::Registered)
                | (Self::OpeningCard, Self::Delivered)
                | (
                    Self::Delivered,
                    Self::Registered | Self::RegisterRejectedCard
                )
                | (Self::Registered, Self::SendingExecution)
                | (Self::SendingExecution, Self::Acknowledged)
                | (
                    Self::Pending | Self::RegisterRejectedCard | Self::Registered,
                    Self::ModelNotFound
                )
                | (Self::ModelNotFound, Self::Failed)
        )
    }
}

pub(super) enum Progress {
    OpeningCard,
    Delivered(Box<DeliveredTemplateCard>),
    Registered,
    SendingExecution,
    Acknowledged,
    RegisterRejectedCard,
    ModelNotFound,
    Failed,
}

impl Progress {
    fn phase(&self) -> Phase {
        match self {
            Self::OpeningCard => Phase::OpeningCard,
            Self::Delivered(_) => Phase::Delivered,
            Self::Registered => Phase::Registered,
            Self::SendingExecution => Phase::SendingExecution,
            Self::Acknowledged => Phase::Acknowledged,
            Self::RegisterRejectedCard => Phase::RegisterRejectedCard,
            Self::ModelNotFound => Phase::ModelNotFound,
            Self::Failed => Phase::Failed,
        }
    }
}

pub(super) struct Delivery {
    pub id: i64,
    pub plan: Plan,
    phase: Phase,
    delivered: Option<DeliveredTemplateCard>,
}

#[derive(Serialize, Deserialize)]
struct DeliveryDocument {
    plan: Plan,
    phase: Phase,
    delivered: Option<DeliveredTemplateCard>,
}

impl Delivery {
    pub(super) fn phase(&self) -> Phase {
        self.phase
    }

    pub(super) fn delivered(&self) -> Option<&DeliveredTemplateCard> {
        self.delivered.as_ref()
    }

    pub(super) async fn advance(
        &mut self,
        mysql: &MysqlService,
        progress: Progress,
    ) -> Result<bool> {
        let next = progress.phase();
        ensure!(
            self.phase.may_advance(next),
            "Invalid DingTalk delivery transition"
        );
        let receipt = match &progress {
            Progress::Delivered(card) => serde_json::to_value(card)?,
            _ => Value::Null,
        };
        let changed = if next == Phase::RegisterRejectedCard {
            mysql.execute(
                "UPDATE kinds SET json=JSON_SET(json, '$.phase', ?), updated_at=NOW() WHERE kind='DingTalkDelivery' AND namespace='internal' AND user_id=0 AND id=? AND is_active=true AND json->>'$.phase'=?",
                (next.as_str(), self.id, self.phase.as_str()),
            ).await?
        } else {
            mysql.execute(
                "UPDATE kinds SET json=JSON_SET(json, '$.phase', ?, '$.delivered', CAST(? AS JSON)), is_active=?, updated_at=NOW() WHERE kind='DingTalkDelivery' AND namespace='internal' AND user_id=0 AND id=? AND is_active=true AND json->>'$.phase'=?",
                (next.as_str(), Json(receipt), !matches!(next, Phase::Acknowledged | Phase::Failed), self.id, self.phase.as_str()),
            ).await?
        };
        if changed.rows_affected != 1 {
            return Ok(false);
        }
        match progress {
            Progress::Delivered(card) => self.delivered = Some(*card),
            Progress::RegisterRejectedCard => {}
            _ => self.delivered = None,
        }
        self.phase = next;
        Ok(true)
    }
}

pub(super) async fn stage(
    tx: &mut MysqlTransactionService,
    inbox: &CardActionInbox,
    turn: &DingTalkDispatch<'_>,
    client_id: &str,
    template: Option<TemplateCardConfig>,
) -> Result<Option<i64>> {
    let source = turn.message.message();
    let config = match template {
        Some(template) => TemplateCardDelivery::from_message(
            turn.message,
            template,
            &TemplateCardConfig::new_track_id(),
        )?,
        None => TemplateCardDelivery::from_builtin_message(turn.message)?,
    };
    let assistant_id = turn.setup.assistant_subtask_id;
    let plan = Plan {
        channel_id: source.channel_id(),
        client_id: client_id.to_owned(),
        user_id: turn.message.user_id(),
        owner_user_id: None,
        task_id: turn.setup.task_id,
        assistant_id,
        user_subtask_id: turn.setup.user_subtask_id,
        team_id: turn.team_id,
        bot_ids: turn.bot_ids.to_vec(),
        task_mode: turn.task_mode,
        image_turn: turn.image_turn,
        attachment_ids: turn.attachment_ids.to_vec(),
        device_id: turn.device_id.map(str::to_owned),
        new_session: turn.setup.existing_subtasks.is_empty(),
        request_id: format!("dingtalk-{}-{assistant_id}", turn.setup.task_id),
        card: config,
        card_event_id: None,
    };
    ensure!(
        assistant_id > 0 && plan.task_id > 0 && plan.user_subtask_id > 0,
        "Invalid DingTalk execution address"
    );
    let message_id = source.message_id();
    let key = receipt_name(
        plan.channel_id,
        message_id.as_deref().unwrap_or(source.stream_message_id()),
    );
    if already_staged(tx, plan.channel_id, &key).await? {
        return Ok(None);
    }
    insert_on(tx, inbox, &plan, key).await.map(Some)
}

fn receipt_name(channel: i64, id: &str) -> String {
    wegent_storage::s3_signing::hex_sha256(format!("{channel}:{id}").as_bytes())
}

// The name index is not unique. Serialize the final check and insert on the
// channel row. A locking read sees the newest commit even under repeatable read.
// Completed deliveries remain receipts after is_active becomes false.
async fn already_staged(
    tx: &mut impl MysqlTransaction,
    channel: i64,
    key: &str,
) -> brz_mysql::MysqlResult<bool> {
    let _: (i64,) = tx.fetch_one("SELECT id FROM kinds WHERE id=? AND kind='Messager' AND user_id=0 AND is_active=true FOR UPDATE", (channel,)).await?;
    let existing: Option<(i64,)> = tx.fetch_optional("SELECT id FROM kinds WHERE name=? AND kind='DingTalkDelivery' AND namespace='internal' AND user_id=0 LIMIT 1 FOR UPDATE", (key,)).await?;
    Ok(existing.is_some())
}

fn name(plan: &Plan) -> String {
    format!("{}:{}:{}", plan.user_id, plan.task_id, plan.assistant_id)
}

async fn insert_on(
    tx: &mut MysqlTransactionService,
    inbox: &CardActionInbox,
    plan: &Plan,
    key: String,
) -> Result<i64> {
    ensure!(
        plan.channel_id == inbox.channel_id(),
        "DingTalk index channel mismatch"
    );
    let doc = json!({"plan":plan,"phase":Phase::Pending,"delivered":null});
    let inserted = tx.execute(
        "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (0,'DingTalkDelivery',?,'internal',?,true,NOW(),NOW())",
        (key, Json(doc))
    ).await?;
    let id = i64::try_from(inserted.last_insert_id)?;
    inbox.index_native_delivery(id).await?;
    Ok(id)
}

/// Must hold the durable action's lease across the read and insert.
pub(super) async fn stage_follow_up(
    mysql: &MysqlService,
    inbox: &CardActionInbox,
    plan: &Plan,
) -> Result<i64> {
    crate::transaction_outcome::run(mysql, async |tx| {
        let previous: Option<(i64, Json<Value>)> = tx.fetch_optional(
            "SELECT id,json FROM kinds WHERE user_id=0 AND kind='DingTalkDelivery' AND namespace='internal' AND name=? LIMIT 1 FOR UPDATE",
            (name(plan),)
        ).await?;
        let id = if let Some((id, document)) = previous {
            ensure!(
                document.0["plan"]["card_event_id"].as_str() == plan.card_event_id.as_deref()
                    && document.0["plan"]["channel_id"].as_i64() == Some(plan.channel_id),
                "DingTalk follow-up conflicts with an existing delivery"
            );
            id
        } else {
            insert_on(tx, inbox, plan, name(plan)).await?
        };
        Ok(crate::transaction_outcome::Completion::Commit(id))
    }, || anyhow::anyhow!("DingTalk follow-up dispatch staging failed")).await
}

pub(super) async fn awaiting_ack(
    mysql: &MysqlService,
    channel_id: i64,
    event_id: &str,
) -> Result<bool> {
    let exists: Option<(i64,)> = mysql.fetch_optional(
        "SELECT id FROM kinds WHERE user_id=0 AND kind='DingTalkDelivery' AND namespace='internal' AND is_active=true AND json->>'$.plan.channel_id'=? AND CAST(JSON_UNQUOTE(JSON_EXTRACT(json, '$.plan.card_event_id')) AS BINARY)=CAST(? AS BINARY) LIMIT 1",
        (channel_id.to_string(), event_id),
    ).await?;
    Ok(exists.is_some())
}

pub(super) enum IndexedDelivery {
    Absent,
    Uncertain,
    Ready(Box<Delivery>),
}

/// The Redis index can be visible before the inserting transaction commits.
/// A primary-key locking read waits for its outcome before removing an index.
pub(super) async fn indexed(
    mysql: &MysqlService,
    channel_id: i64,
    id: i64,
) -> Result<IndexedDelivery> {
    type IndexedRow = (i64, String, String, Option<bool>, Json<Value>);
    let row: Option<IndexedRow> =
        crate::transaction_outcome::run(
            mysql,
            async |tx| {
                let row = tx.fetch_optional(
                "SELECT user_id,kind,namespace,is_active,json FROM kinds WHERE id=? FOR UPDATE",
                (id,),
            ).await?;
                Ok(crate::transaction_outcome::Completion::Rollback(row))
            },
            || anyhow::anyhow!("DingTalk delivery lookup transaction failed"),
        )
        .await?;
    let Some((0, kind, namespace, Some(true), document)) = row else {
        return Ok(IndexedDelivery::Absent);
    };
    if kind != "DingTalkDelivery" || namespace != "internal" {
        return Ok(IndexedDelivery::Absent);
    }
    let doc: DeliveryDocument = serde_json::from_value(document.0)?;
    if doc.plan.channel_id != channel_id {
        return Ok(IndexedDelivery::Absent);
    }
    ensure!(
        doc.plan.user_id > 0 && doc.plan.card.belongs_to(channel_id, doc.plan.user_id),
        "DingTalk delivery inventory record has an invalid owner"
    );
    match doc.phase {
        Phase::OpeningCard | Phase::SendingExecution => return Ok(IndexedDelivery::Uncertain),
        Phase::Acknowledged | Phase::Failed => return Ok(IndexedDelivery::Absent),
        _ => {}
    }
    let requires_receipt = matches!(doc.phase, Phase::Delivered | Phase::RegisterRejectedCard);
    ensure!(
        match &doc.delivered {
            Some(receipt) => requires_receipt && receipt.confirms(&doc.plan.card),
            None => !requires_receipt,
        },
        "DingTalk delivery inventory has an invalid receipt"
    );
    Ok(IndexedDelivery::Ready(Box::new(Delivery {
        id,
        plan: doc.plan,
        phase: doc.phase,
        delivered: doc.delivered,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uncertain_remote_phases_cannot_return_to_a_retryable_phase() {
        assert!(Phase::Pending.may_advance(Phase::OpeningCard));
        assert!(Phase::OpeningCard.may_advance(Phase::Delivered));
        assert!(!Phase::OpeningCard.may_advance(Phase::Pending));
        assert!(!Phase::OpeningCard.may_advance(Phase::Registered));
        assert!(Phase::Registered.may_advance(Phase::SendingExecution));
        assert!(!Phase::SendingExecution.may_advance(Phase::Registered));
        assert!(Phase::SendingExecution.may_advance(Phase::Acknowledged));
        assert!(Phase::Delivered.may_advance(Phase::RegisterRejectedCard));
        assert!(!Phase::Delivered.may_advance(Phase::ModelNotFound));
        for phase in [
            Phase::Pending,
            Phase::RegisterRejectedCard,
            Phase::Registered,
        ] {
            assert!(phase.may_advance(Phase::ModelNotFound));
        }
        assert!(!Phase::OpeningCard.may_advance(Phase::ModelNotFound));
        assert!(!Phase::SendingExecution.may_advance(Phase::ModelNotFound));
        assert!(!Phase::ModelNotFound.may_advance(Phase::SendingExecution));
        assert!(Phase::ModelNotFound.may_advance(Phase::Failed));
    }

    #[tokio::test]
    #[ignore = "requires disposable WEGENT_TEST_MYSQL_ADDRESS"]
    async fn redelivery_after_lease_loss_commits_one_turn() -> Result<()> {
        crate::migrations::mysql_tests::isolated(async |mysql| {
            mysql.execute("CREATE TABLE kinds (id INT PRIMARY KEY AUTO_INCREMENT,user_id INT,kind VARCHAR(32),name VARCHAR(64),namespace VARCHAR(32),is_active BOOL,KEY(name,kind,namespace,is_active))",()).await?;
            mysql.execute("INSERT INTO kinds VALUES (1,0,'Messager','channel','internal',true)",()).await?;
            mysql.execute("CREATE TABLE turns (id INT PRIMARY KEY AUTO_INCREMENT)",()).await?;
            let key = receipt_name(1,"message");
            let submit = async || -> Result<bool> {
                use crate::transaction_outcome::{run, Completion};
                run(mysql, async |tx| {
                    tx.execute("INSERT INTO turns VALUES (NULL)",()).await?;
                    if already_staged(tx,1,&key).await? {
                        return Ok(Completion::Rollback(false));
                    }
                    tx.execute("INSERT INTO kinds VALUES (NULL,0,'DingTalkDelivery',?,'internal',false)", (key.as_str(),)).await?;
                    Ok(Completion::Commit(true))
                }, || anyhow::anyhow!("transaction failed")).await
            };
            let (first,second) = tokio::join!(submit(),submit());
            assert_ne!(first?,second?);
            assert!(!submit().await?);
            let (count,):(i64,) = mysql.fetch_one("SELECT COUNT(*) FROM turns",()).await?;
            assert_eq!(count,1);
            Ok(())
        }).await
    }

    #[tokio::test]
    #[ignore = "requires an explicit disposable WEGENT_TEST_MYSQL_ADDRESS"]
    async fn concurrent_native_claim_is_atomic_and_uncertain_attempts_stay_unclaimed() -> Result<()>
    {
        crate::migrations::mysql_tests::isolated(async |mysql| {
            mysql.with_transaction(async |tx| {
                tx.execute("CREATE TABLE kinds (id BIGINT AUTO_INCREMENT PRIMARY KEY, user_id BIGINT NOT NULL, kind VARCHAR(32) NOT NULL, name VARCHAR(64) NOT NULL, namespace VARCHAR(32) NOT NULL, json JSON NOT NULL, is_active TINYINT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL)", ()).await?;
                Ok(())
            }).await?;
            let document = json!({
                "plan": {
                    "channel_id": 8971,
                    "client_id": "offline-client",
                    "user_id": 611,
                    "task_id": 3441,
                    "assistant_id": 3442,
                    "user_subtask_id": 3443,
                    "team_id": 44,
                    "bot_ids": [43],
                    "new_session": true,
                    "request_id": "offline-native-executor",
                    "card":{
                        "channel_id":8971,"user_id":611,
                        "address":{"conversationType":"1","senderStaffId":"offline-staff"},
                        "out_track_id":"01234567890123456789012345678901","config":null,
                    }
                },
                "phase": "pending",
                "delivered": null,
            });
            let mut ids = Vec::new();
            for (name, channel, user) in [
                ("native-fixture", 8971, 0),
                ("other-channel", 8972, 0),
                ("user-owned-lookalike", 8971, 611),
            ] {
                let mut document = document.clone();
                document["plan"]["channel_id"] = json!(channel);
                document["plan"]["card"]["channel_id"] = json!(channel);
                let inserted = mysql.execute(
                    "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'DingTalkDelivery',?,'internal',?,true,NOW(),NOW())",
                    (user, name, Json(document)),
                ).await?;
                ids.push(i64::try_from(inserted.last_insert_id)?);
            }
            let [id, other, lookalike] = ids[..] else { panic!("Unexpected fixture count") };
            assert!(matches!(indexed(mysql, 8971, other).await?, IndexedDelivery::Absent));
            assert!(matches!(indexed(mysql, 8971, lookalike).await?, IndexedDelivery::Absent));
            let IndexedDelivery::Ready(mut first) = indexed(mysql, 8971, id).await? else {
                panic!("Expected native delivery")
            };
            let IndexedDelivery::Ready(mut stale) = indexed(mysql, 8971, id).await? else {
                panic!("Expected native delivery")
            };
            let (first, stale) = tokio::join!(
                first.advance(mysql, Progress::OpeningCard),
                stale.advance(mysql, Progress::OpeningCard),
            );
            assert_ne!(first?, stale?);
            assert!(matches!(indexed(mysql, 8971, id).await?, IndexedDelivery::Uncertain));
            let IndexedDelivery::Ready(mut rejected) = indexed(mysql, 8972, other).await? else {
                panic!("Expected pending delivery")
            };
            let IndexedDelivery::Ready(mut competitor) = indexed(mysql, 8972, other).await? else {
                panic!("Expected concurrent reader")
            };
            assert!(rejected.advance(mysql, Progress::ModelNotFound).await?);
            assert!(!competitor.advance(mysql, Progress::OpeningCard).await?);
            let IndexedDelivery::Ready(mut resumed) = indexed(mysql, 8972, other).await? else {
                panic!("Expected unfinished settlement after worker restart")
            };
            assert_eq!(resumed.phase(), Phase::ModelNotFound);
            assert!(resumed.advance(mysql, Progress::Failed).await?);
            assert!(matches!(indexed(mysql, 8972, other).await?, IndexedDelivery::Absent));
            resolves_rolled_back_index(mysql, &document).await

        }).await
    }
    async fn resolves_rolled_back_index(mysql: &MysqlService, document: &Value) -> Result<()> {
        let (schema,): (String,) = mysql.fetch_one("SELECT DATABASE()", ()).await?;
        let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
        let reader = crate::migrations::connect(&format!(
            "mysql://root@{address}/{schema}?ssl-mode=disabled"
        ))?;
        let _: (i64,) = reader.fetch_one("SELECT 1", ()).await?;
        let (inserted, id) = tokio::sync::oneshot::channel();
        let (finished_lookup, finish_insert) = tokio::sync::oneshot::channel();
        let (writer, recovery) = tokio::join!(
            crate::transaction_outcome::run(
                mysql,
                async |tx| {
                    let row = tx.execute(
                    "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (0,'DingTalkDelivery','uncommitted','internal',?,true,NOW(),NOW())",
                    (Json(document),),
                ).await?;
                    let id = i64::try_from(row.last_insert_id)?;
                    inserted
                        .send(id)
                        .map_err(|_| anyhow::anyhow!("Recovery receiver closed"))?;
                    finish_insert.await?;
                    Ok(crate::transaction_outcome::Completion::Rollback(()))
                },
                || anyhow::anyhow!("Fixture insert transaction failed")
            ),
            async {
                let id = id.await?;
                let lookup = indexed(&reader, 8971, id);
                tokio::pin!(lookup);
                assert!(
                    tokio::time::timeout(std::time::Duration::from_millis(50), &mut lookup)
                        .await
                        .is_err(),
                    "The index must survive while the inserting transaction is unresolved",
                );
                finished_lookup
                    .send(())
                    .map_err(|_| anyhow::anyhow!("Writer receiver closed"))?;
                assert!(matches!(lookup.await?, IndexedDelivery::Absent));
                Ok::<(), anyhow::Error>(())
            }
        );
        reader.close().await;
        writer?;
        recovery
    }
}
