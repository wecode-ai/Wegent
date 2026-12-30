//! Count confirmed logical messages once, including after queue acknowledgement.
use super::*;
use rusqlite::Transaction;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy)]
pub enum MessageDirection {
    Received,
    Sent,
}

fn digest(identity: Value) -> String {
    format!("{:x}", Sha256::digest(identity.to_string().as_bytes()))
}

pub(super) fn assistant_key(user: i64, origin: &Value) -> Option<String> {
    // Direct use of a published assistant keeps its owner's identity across recipients.
    // Shared team conversations execute the published team as a single identity.
    if let Some(shared) = origin["conversationScope"]
        .as_str()
        .and_then(|scope| scope.strip_prefix("shared:"))
    {
        let mut fields = shared.splitn(3, ':');
        let owner = fields.next()?.parse::<i64>().ok()?;
        let kind = fields.next()?;
        let source = fields.next()?;
        return Some(digest(json!([
            if kind == "team" {
                "wework.team.v1"
            } else {
                "wework.assistant.v1"
            },
            owner,
            source
        ])));
    }
    let role = origin["standInId"]
        .as_str()
        .or_else(|| (origin["type"] == "stand_in_identity").then_some("@primary"))?;
    Some(digest(json!(["wework.assistant.v1", user, role])))
}

fn git_channel(provider: &str) -> Option<&'static str> {
    match provider {
        "@wegent/dsh-connection-git/github" => Some("github"),
        "@wegent/dsh-connection-git/gitlab" => Some("gitlab"),
        _ => None,
    }
}

pub(in super::super) fn connection_received(
    tx: &mut Transaction<'_>,
    user: i64,
    role: &str,
    source: &Value,
    message: &Value,
) {
    let provider = personal_stand_in::source_provider(source);
    let external = &message["external"];
    let channel = match provider {
        _ if personal_stand_in::is_email_source(source) => "email",
        personal_stand_in::DINGTALK_PROVIDER => "dingtalk",
        _ if external["objectKind"] == "comment" => {
            let Some(channel) = git_channel(provider) else {
                return;
            };
            if matches!(
                external["action"].as_str(),
                Some("deleted" | "edited" | "update" | "delete")
            ) {
                return;
            }
            channel
        }
        _ => return,
    };
    let logical_id = message.get("objectId").unwrap_or(&message["id"]);
    if logical_id.is_null() {
        return;
    }
    let resource_id = if message["objectId"].is_null() {
        &source["id"]
    } else {
        &Value::Null
    };
    let identity = if channel == "email" && provider != personal_stand_in::EMAIL_PROVIDER {
        json!([
            provider,
            role,
            source["profile"],
            source["accountId"],
            resource_id,
            logical_id
        ])
    } else {
        json!([
            role,
            source["profile"],
            source["accountId"],
            resource_id,
            logical_id
        ])
    };
    observe(tx, user, MessageDirection::Received, channel, &identity);
}

pub(in super::super) fn git_comment_sent(
    tx: &mut Transaction<'_>,
    user: i64,
    action: &Value,
    result: &Value,
) {
    if action["method"] != "POST" {
        return;
    }
    if let (Some(channel), Some(id)) = (
        action["providerId"].as_str().and_then(git_channel),
        result["canonicalEventId"].as_str(),
    ) {
        observe(
            tx,
            user,
            MessageDirection::Sent,
            channel,
            &json!([action["profile"], id]),
        );
    }
}

fn observe(
    tx: &mut Transaction<'_>,
    user: i64,
    direction: MessageDirection,
    channel: &str,
    identity: &Value,
) {
    // Isolate optional analytics from the transaction that records business acceptance.
    let result = (|| -> Result<(), TaskRuntimeError> {
        let at = Utc::now().timestamp_millis();
        if !consent_allows(tx, user, at)? {
            return Ok(());
        }
        let name = match direction {
            MessageDirection::Received => "stand_in_message_received",
            MessageDirection::Sent => "stand_in_message_sent",
        };
        let key = digest(json!([user, name, channel, identity]));
        let savepoint = tx.savepoint()?;
        if savepoint.execute(
            "INSERT OR IGNORE INTO stand_in_message_receipts(user_id, receipt) VALUES(?1, ?2)",
            params![user, key],
        )? != 0
        {
            append_allowed(
                &savepoint,
                user,
                name,
                &json!({"domain":"stand_in","channel":channel}),
                at,
            )?;
        }
        savepoint.commit()?;
        Ok(())
    })();
    if result.is_err() {
        crate::logging::log_executor_event("Stand-in message telemetry persistence failed", &[]);
    }
}

impl LocalTaskStore {
    pub fn record_stand_in_message(
        &self,
        user: i64,
        direction: MessageDirection,
        channel: &str,
        identity: Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let mut tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        observe(&mut tx, user, direction, channel, &identity);
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assistant_keys_follow_the_owner_and_role_across_devices_and_recipients() {
        let key = |user, role: &str, device: &str| {
            assistant_key(user, &json!({"standInId":role,"deviceId":device})).unwrap()
        };
        assert_eq!(key(1, "role", "mac"), key(1, "role", "cloud"));
        assert_ne!(key(1, "role", "mac"), key(2, "role", "mac"));
        assert_ne!(key(1, "role", "mac"), key(1, "@primary", "mac"));
        assert_eq!(
            Some(key(1, "@primary", "mac")),
            assistant_key(1, &json!({"type":"stand_in_identity"}))
        );
        assert_eq!(
            Some(key(1, "role", "mac")),
            assistant_key(2, &json!({"conversationScope":"shared:1:assistant:role"}))
        );
    }

    #[test]
    fn message_receipts_survive_queue_ack_and_separate_direction_and_roles() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let source = json!({"providerId":personal_stand_in::EMAIL_PROVIDER,"profile":"mailbox","id":"inbox"});
        let message = json!({"id":"incoming","text":"private text"});
        let intake =
            json!({"kind":"connection","roleIds":["A","B"],"source":source,"message":message});
        store
            .enqueue_stand_in_event(7, json!("delivery"), intake)
            .unwrap();
        let rows = store.list_stand_in_telemetry(7).unwrap();
        let rows = rows["items"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        for row in rows {
            assert_eq!(row["name"], "stand_in_message_received");
            assert_eq!(
                row["properties"],
                json!({"domain":"stand_in","channel":"email"})
            );
        }
        store
            .ack_stand_in_telemetry(
                7,
                &rows
                    .iter()
                    .map(|row| row["id"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>(),
            )
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(path).unwrap();
        store
            .ingest_stand_in_message(7, "A", &source, &message, None)
            .unwrap();
        for _ in 0..2 {
            store
                .record_stand_in_message(7, MessageDirection::Sent, "email", json!("receipt"))
                .unwrap();
        }
        let rows = store.list_stand_in_telemetry(7).unwrap();
        assert_eq!(rows["items"].as_array().unwrap().len(), 1);
        assert_eq!(rows["items"][0]["name"], "stand_in_message_sent");
    }

    #[test]
    fn custom_email_channel_provider_records_email_telemetry() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        store.configure_stand_in_telemetry(7, true, None).unwrap();
        let source = json!({
            "providerId": "@example/custom-mail/inbox",
            "channel": "email",
            "profile": "acct",
            "id": "INBOX"
        });
        let message = json!({"id": "m-1", "text": "hello"});
        let intake = json!({
            "kind": "connection",
            "roleIds": ["@primary"],
            "source": source,
            "message": message
        });
        store
            .enqueue_stand_in_event(7, json!("delivery-custom"), intake)
            .unwrap();
        let rows = store.list_stand_in_telemetry(7).unwrap();
        let rows = rows["items"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0]["properties"],
            json!({"domain": "stand_in", "channel": "email"})
        );

        // A second custom email provider with the same profile/resource/messageId must get a
        // distinct receipt key rather than being deduplicated away by INSERT OR IGNORE.
        let other_source = json!({
            "providerId": "@example/other-mail/inbox",
            "channel": "email",
            "profile": "acct",
            "id": "INBOX"
        });
        store
            .enqueue_stand_in_event(
                7,
                json!("delivery-custom-2"),
                json!({
                    "kind": "connection",
                    "roleIds": ["@primary"],
                    "source": other_source,
                    "message": message
                }),
            )
            .unwrap();
        let rows = store.list_stand_in_telemetry(7).unwrap();
        assert_eq!(rows["items"].as_array().unwrap().len(), 2);
    }
}
