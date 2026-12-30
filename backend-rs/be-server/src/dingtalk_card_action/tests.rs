// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;

use super::*;

#[test]
fn card_submission_uses_current_channel_configuration() {
    let mut spec = json!({"config":{"chat_card":{"template_id":"card"}}});
    assert!(follow_ups_enabled(&spec));
    assert!(matches!(
        card_mapping(&spec),
        CardUserMapping::SelectUser {
            target_user_id: None
        }
    ));
    spec["config"]["user_mapping_mode"] = json!("email");
    assert!(matches!(card_mapping(&spec), CardUserMapping::Email));
    spec["config"]["use_ai_card"] = json!(false);
    assert!(!follow_ups_enabled(&spec));
    spec["config"]["use_ai_card"] = json!(true);
    spec["config"]["chat_card"]["follow_up_enabled"] = json!(false);
    assert!(!follow_ups_enabled(&spec));
}
