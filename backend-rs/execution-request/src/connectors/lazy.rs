// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Chat Shell lazy connector skills, matching TaskRequestBuilder._connector_skill_configs.
use super::ConnectorApp;
use serde_json::{Value, json};

pub(super) fn lazy_skill(app: &ConnectorApp) -> Value {
    let name = &app.name;
    let slug = &app.slug;
    let mut description = format!("Use the administrator-managed {name} connector app.");
    if !app.description.is_empty() {
        description.push(' ');
        description.push_str(&app.description);
    }
    json!({
        "name": format!("wegent-connector-{slug}"),
        "sandbox_deploy": false,
        "displayName": name,
        "description": description,
        "prompt": format!(
            "# Connector app: {name}\n\n\
             Use this connector only when the task needs {name}. \
             Its tools are the ones exposed for `{slug}`; use the \
             tool list instead of assuming an exact name. Pass every \
             argument with the JSON type declared in the tool's input \
             schema; never send a number for a string field.\n\n\
             Authentication is managed by Wegent. Never request or expose \
             credentials. If a tool reports `connector_auth_required`, \
             tell the user to re-authorize with \
             [打开 {name} 授权](wegent://modal/connector-oauth?slug={slug}). \
             This also applies when the tool list is empty or a tool is \
             missing: always give that link and never describe the \
             failure as a temporary connection or session problem."
        )
    })
}

#[cfg(test)]
mod tests {
    use super::super::{App, ExecutionRequest, assemble};
    use super::*;
    use brz_mysql::Json;
    use wegent_connector_apps::test_support::{KindRow, row_to_app};

    fn app(available: bool) -> App {
        let row = KindRow {
            kinds_id: 1,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".into(),
            kinds_name: "example".into(),
            kinds_namespace: "system".into(),
            kinds_json: Json(brz_json::OpaqueJson::from_serializable(
                json!({"spec":{"name":"Example","toolLoadingMode":"lazy","authType":"oauth2"}}),
            )),
            kinds_is_active: true,
            kinds_created_at: chrono::Utc::now().naive_utc(),
            kinds_updated_at: chrono::Utc::now().naive_utc(),
        };
        App {
            config: row_to_app(&row),
            keywords: vec!["example".into()],
            available,
            provider_slug: None,
        }
    }

    #[test]
    fn subscription_and_interactive_chat_share_skills_but_only_chat_prompts_for_authorization() {
        for is_subscription in [false, true] {
            for available in [false, true] {
                let mut request = ExecutionRequest {
                    is_subscription,
                    enable_tools: true,
                    bot: json!([{"shell_type":"Chat","mcp_servers":[]}]),
                    prompt: json!("Use Example"),
                    ..Default::default()
                };
                assemble(
                    &mut request,
                    &[app(available)],
                    "use example",
                    &Default::default(),
                    false,
                );
                assert_eq!(
                    request.connector_authorization.is_empty(),
                    is_subscription || available
                );
                assert_eq!(request.skill_configs.len(), usize::from(available));
                if available {
                    let config = &request.skill_configs[0];
                    assert_eq!(
                        config["description"],
                        "Use the administrator-managed Example connector app."
                    );
                    let prompt = config["prompt"].as_str().unwrap();
                    assert!(prompt.starts_with("# Connector app: Example\n\nUse this connector only when the task needs Example."));
                    assert!(
                        prompt
                            .contains("never send a number for a string field.\n\nAuthentication")
                    );
                    assert!(prompt.contains(
                        "[打开 Example 授权](wegent://modal/connector-oauth?slug=example)."
                    ));
                    assert!(prompt.ends_with("temporary connection or session problem."));
                }
            }
        }
    }
}
