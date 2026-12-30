// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_connector_apps::test_support::{KindRow, row_to_app};

fn connector(name: &str, available: bool) -> App {
    App {
        config: row_to_app(&KindRow {
            kinds_id: 1,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".into(),
            kinds_name: name.into(),
            kinds_namespace: "system".into(),
            kinds_json: brz_mysql::Json(brz_json::OpaqueJson::from_serializable(
                json!({"spec": {"name":name,"toolLoadingMode":"static"}}),
            )),
            kinds_is_active: true,
            kinds_created_at: Default::default(),
            kinds_updated_at: Default::default(),
        }),
        keywords: vec![],
        available,
        provider_slug: None,
    }
}

#[test]
fn scheduled_turns_keep_tools_without_interactive_authorization_guidance() {
    let apps = [connector("pending", false), connector("granted", true)];
    for shell in ["Chat", "Codex"] {
        let mut request = ExecutionRequest {
            user_id: 7,
            is_subscription: true,
            enable_tools: true,
            system_prompt: "instructions".into(),
            prompt: json!("read pending"),
            bot: json!([{"shell_type":shell, "mcp_servers":[]}]),
            ..Default::default()
        };
        assemble(&mut request, &apps, "read pending", &HashSet::new(), false);
        assert_eq!(request.system_prompt, "instructions");
        assert_eq!(request.prompt, json!("read pending"));
        assert!(request.connector_authorization.is_empty());
        if shell == "Chat" {
            assert!(!request.mcp_servers.is_empty());
        } else {
            assert_ne!(request.bot[0]["mcp_servers"], json!([]));
        }
    }
}
