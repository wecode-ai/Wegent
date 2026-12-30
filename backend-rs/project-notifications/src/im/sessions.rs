// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Select private sessions whose system Messager opted into notification cards.

use std::collections::BTreeSet;

use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use super::{IssueImRecipient, dingtalk_recipient, send_to};

#[derive(FromMysqlRow)]
struct Channel {
    kinds_id: i64,
    kinds_json: Json<Value>,
}

impl Channel {
    fn spec(&self) -> &Value {
        &self.kinds_json.0["spec"]
    }

    fn accepts_notifications(&self) -> bool {
        self.spec()["config"]["notification_card"].is_object()
    }
}

const SELECT_CHANNEL: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
    kinds.kind AS kinds_kind, kinds.name AS kinds_name, kinds.namespace AS kinds_namespace, \
    kinds.json AS kinds_json, kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
    kinds.updated_at AS kinds_updated_at \nFROM kinds \nWHERE kinds.id";
const SYSTEM_MESSAGER: &str =
    "AND kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true";

pub(super) fn selection(sessions: &[Value]) -> Option<String> {
    let ids = sessions
        .iter()
        .filter_map(|s| s["channel_id"].as_i64())
        .collect::<BTreeSet<_>>();
    if ids.is_empty() {
        return None;
    }
    let ids = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!("{SELECT_CHANNEL} IN ({ids}) {SYSTEM_MESSAGER}"))
}

fn channel_query(id: i64) -> String {
    format!("{SELECT_CHANNEL} = {id} {SYSTEM_MESSAGER} \n LIMIT 1")
}

pub(super) async fn deliver(
    mysql: &MysqlService,
    sessions: &[Value],
    notification: &Value,
    links: &[(String, String)],
) -> Result<()> {
    let Some(query) = selection(sessions) else {
        return Ok(());
    };
    transaction_outcome::run(
        mysql,
        async |tx| {
            deliver_on(tx, query, sessions, notification, links).await?;
            Ok(Completion::Rollback(()))
        },
        || anyhow::anyhow!("IM notification channel lookup failed"),
    )
    .await
}

pub(super) async fn deliver_on(
    tx: &mut impl MysqlTransaction,
    query: String,
    sessions: &[Value],
    notification: &Value,
    links: &[(String, String)],
) -> Result<()> {
    let channels: Vec<Channel> = tx.fetch_all(query, ()).await?;
    let enabled = channels
        .into_iter()
        .filter(|c| c.accepts_notifications())
        .map(|c| c.kinds_id)
        .collect::<BTreeSet<_>>();
    for session in sessions {
        let Some(id) = session["channel_id"]
            .as_i64()
            .filter(|id| enabled.contains(id))
        else {
            continue;
        };
        if let Err(error) = send_session(tx, id, session, notification, links).await {
            tracing::warn!(channel_id=id, %error, "private IM notification delivery failed");
        }
    }
    Ok(())
}

async fn send_session(
    tx: &mut impl MysqlTransaction,
    id: i64,
    session: &Value,
    notification: &Value,
    links: &[(String, String)],
) -> Result<()> {
    let channel: Channel = tx
        .fetch_optional(channel_query(id), ())
        .await?
        .context("IM channel not found")?;
    let spec = channel.spec();
    let kind = session["channel_type"]
        .as_str()
        .context("Missing IM channel type")?;
    anyhow::ensure!(
        spec["channelType"].as_str().unwrap_or("dingtalk") == kind,
        "IM channel does not match the session"
    );
    let recipient_id = match kind {
        "dingtalk" => dingtalk_recipient(tx, session).await?,
        "telegram" | "discord" => session["sender_id"]
            .as_str()
            .context("Missing IM sender id")?
            .to_owned(),
        _ => anyhow::bail!("Unsupported IM channel type"),
    };
    send_to(
        spec,
        IssueImRecipient {
            channel_id: id,
            recipient_id,
        },
        notification,
        links,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lookup_selects_only_unique_numeric_ids_and_active_system_channels() {
        assert!(selection(&[]).is_none());
        let input = json!([{"channel_id":5},{"channel_id":2},{"channel_id":5},{"channel_id":"9"}]);
        let query = selection(input.as_array().unwrap()).unwrap();
        assert!(query.ends_with("WHERE kinds.id IN (2, 5) AND kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true"));
        assert!(channel_query(5).ends_with("WHERE kinds.id = 5 AND kinds.kind = 'Messager' AND kinds.user_id = 0 AND kinds.is_active = true \n LIMIT 1"));
    }

    #[test]
    fn empty_card_block_uses_the_default_template_but_an_absent_card_opts_out() {
        let accepts = |config| {
            Channel {
                kinds_id: 7,
                kinds_json: Json(json!({"spec":{"config":config}})),
            }
            .accepts_notifications()
        };
        assert!(accepts(json!({"notification_card":{}})));
        assert!(accepts(
            json!({"notification_card":{"template_id":"custom"}})
        ));
        assert!(!accepts(json!({})));
        assert!(!accepts(json!({"notification_card":false})));
    }
}
