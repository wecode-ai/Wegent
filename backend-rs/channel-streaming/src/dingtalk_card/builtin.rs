// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Source SDK Markdown AI-card fields and state transitions.

use serde_json::{Value, json};
use wegent_python_compat::json_compat::python_json_value;

use super::{CardAuthorization, CardRef, DingTalkCardTransport};

pub(crate) struct BuiltinCardRef<'a> {
    pub input_started: bool,
    pub hosting_nick: Option<&'a str>,
}

pub(super) fn create_body(track: &str) -> Value {
    json!({
        "cardTemplateId":"382e4302-551d-4880-bf29-a30acfab2e71.schema",
        "outTrackId":track,
        "cardData":{"cardParamMap":{"flowStatus":"1"}},
        "callbackType":"STREAM",
        "imGroupOpenSpaceModel":{"supportForward":true},
        "imRobotOpenSpaceModel":{"supportForward":true},
    })
}

fn status_body(track: &str, nick: Option<&str>, content: &str, status: &str) -> Value {
    let mut layout = json!({"order":["msgContent"]});
    if let Some(nick) = nick {
        layout["source"] = json!({"text":format!("由{nick}的数字助理回答")});
    }
    json!({
        "outTrackId":track,
        "cardData":{"cardParamMap":{
            "msgContent":content, "staticMsgContent":"", "flowStatus":status,
            "sys_full_json_obj":python_json_value(&layout)
        }}
    })
}

impl<A: CardAuthorization> DingTalkCardTransport<A> {
    pub(super) async fn builtin_status(
        &self,
        card: &CardRef<'_>,
        builtin: &BuiltinCardRef<'_>,
        content: &str,
        status: &str,
    ) -> Result<(), String> {
        self.request_with_success(
            "PUT",
            "instances",
            &status_body(card.out_track_id, builtin.hosting_nick, content, status),
            card.channel_id,
            false,
        )
        .await
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_sdk_wire_uses_state_updates_for_delivery_and_finalization() {
        let create = create_body("track");
        assert_eq!(
            create["cardData"]["cardParamMap"],
            json!({"flowStatus":"1"})
        );
        assert_eq!(
            create["imGroupOpenSpaceModel"],
            json!({"supportForward":true})
        );
        let finished = status_body("track", Some("DingTalk User"), "answer", "3");
        let params = &finished["cardData"]["cardParamMap"];
        assert_eq!(params["msgContent"], "answer");
        assert_eq!(params["flowStatus"], "3");
        assert_eq!(
            serde_json::from_str::<Value>(params["sys_full_json_obj"].as_str().unwrap()).unwrap(),
            json!({"order":["msgContent"],"source":{"text":"由DingTalk User的数字助理回答"}})
        );
    }
}
