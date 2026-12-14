// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{CARD_REQUEST_TIMEOUT, CardAuthorization, DingTalkCardTransport};
use serde_json::{Value, json};

fn payload(client: &str, address: &Value, text: &str) -> Result<(&'static str, Value), String> {
    let mut body = json!({"robotCode":client,"msgKey":"sampleText","msgParam":json!({"content":text}).to_string()});
    let field = |key: &str| {
        address[key]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| format!("Missing DingTalk {key}"))
    };
    let path = match field("conversationType")? {
        "1" => {
            body["userIds"] = json!([field("senderStaffId")?]);
            "oToMessages/batchSend"
        }
        "2" => {
            body["openConversationId"] = json!(field("conversationId")?);
            "groupMessages/send"
        }
        _ => return Err("Unknown DingTalk conversation type".into()),
    };
    Ok((path, body))
}

impl<A: CardAuthorization> DingTalkCardTransport<A> {
    pub(super) async fn robot_text(
        &self,
        channel_id: i64,
        address: &Value,
        text: &str,
    ) -> Result<(), String> {
        tokio::time::timeout(CARD_REQUEST_TIMEOUT, async {
            let config = self.channel_config(channel_id).await?;
            let (path, body) = payload(&config.client_id, address, text)?;
            let result = self
                .request_for_channel("POST", path, &body, &config, false)
                .await?;
            if result["invalidStaffIdList"]
                .as_array()
                .is_some_and(|ids| !ids.is_empty())
            {
                return Err("DingTalk rejected the staff address".to_owned());
            }
            Ok(())
        })
        .await
        .map_err(|_| "DingTalk text delivery timed out".to_owned())?
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_reply_cannot_switch_recipient_kind() {
        let mut addr =
            json!({"conversationType":"1","senderStaffId":"staff","conversationId":"group"});
        let (path, body) = payload("app", &addr, "ok").unwrap();
        assert_eq!(path, "oToMessages/batchSend");
        assert_eq!(body["userIds"], json!(["staff"]));
        assert!(body.get("openConversationId").is_none());
        addr["conversationType"] = json!("2");
        let (path, body) = payload("app", &addr, "ok").unwrap();
        assert_eq!(path, "groupMessages/send");
        assert_eq!(body["openConversationId"], "group");
        assert!(body.get("userIds").is_none());
        addr["conversationId"] = Value::Null;
        assert!(payload("app", &addr, "ok").is_err());
    }
}
