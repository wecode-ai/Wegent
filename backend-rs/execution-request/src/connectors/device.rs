// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Device guidance uses the authenticated user refreshed before dispatch.
use super::{App, ExecutionApps, ExecutionRequest, FastApiError, HashSet, MysqlService, assemble};
use wegent_identity::user_reader::UserRecord;
use wegent_mcp_providers::{
    mcp_provider_registry::list_mcp_providers, mcp_user_service::enabled_provider_server,
};

pub(crate) async fn attach(
    mysql: &MysqlService,
    request: &mut ExecutionRequest,
    user: &UserRecord,
    message: &str,
    requested: &HashSet<&str>,
) -> Result<(), FastApiError> {
    if !user.is_active || user.id != request.user_id || user.user_name != request.user_name {
        return Err(FastApiError::internal());
    }
    if request.auth_token.is_empty() {
        return Ok(());
    }
    // The local executor supplies its own transports. Catalog discovery for
    // guidance must not block a turn when an optional integration is down.
    let catalog = wegent_connector_apps::subscription_apps(mysql, user.id, &user.role).await;
    let apps = match catalog {
        Ok(ExecutionApps::Visible(apps)) => apps,
        Ok(ExecutionApps::InactiveCaller) => return Err(FastApiError::internal()),
        Ok(ExecutionApps::EmptyCatalog) => return Ok(()),
        Err(error) => {
            tracing::warn!(%error, "device connector guidance unavailable");
            return Ok(());
        }
    };

    let mut visible = Vec::with_capacity(apps.len());
    for app in apps {
        if app.needs_authorization() {
            // A revoked grant supersedes a personal MCP URL too. Check this
            // before matching the message, in the catalog's publication order.
            let slug = app.config.slug.as_str();
            let provider_slug = app.provider_slug.unwrap_or(slug);
            if let Some((provider, service)) = service_for(provider_slug) {
                let history = provider == "dingtalk"
                    && wegent_connector_apps::has_connector_history(mysql, user.id, slug)
                        .await
                        .map_err(crate::request::dependency)?;
                if history {
                    remove_superseded_transport(request, &app);
                } else if enabled_provider_server(&user.preferences, provider, service)?.is_some() {
                    continue;
                }
            }
        }
        visible.push(app);
    }
    assemble(request, &visible, message, requested, true);
    Ok(())
}

fn service_for(slug: &str) -> Option<(&'static str, &'static str)> {
    list_mcp_providers().into_iter().find_map(|provider| {
        provider
            .services
            .iter()
            .find(|service| service.connector_slug == Some(slug))
            .map(|service| (provider.provider_id, service.service_id))
    })
}

fn remove_superseded_transport(request: &mut ExecutionRequest, app: &App) {
    for skill in &mut request.skill_configs {
        if let Some(slug) = skill["connector_slug"].as_str()
            && (slug == app.config.slug || Some(slug) == app.provider_slug)
            && let Some(fields) = skill.as_object_mut()
        {
            fields.remove("mcpServers");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};

    fn caller() -> UserRecord {
        UserRecord {
            id: 7,
            user_name: "caller".into(),
            password_hash: String::new(),
            email: None,
            git_info: json!({}),
            is_active: true,
            role: "user".into(),
            auth_source: String::new(),
            preferences: "{}".into(),
            created_at: Default::default(),
            updated_at: Default::default(),
        }
    }

    fn request() -> ExecutionRequest {
        ExecutionRequest {
            user_id: 7,
            user_name: "caller".into(),
            auth_token: "task".into(),
            bot: json!([{"shell_type":"Codex"}]),
            prompt: json!("hello"),
            ..Default::default()
        }
    }

    fn row(id: i64, name: &str, kind: &str, auth: &str) -> Row {
        vec![
            ("kinds_id", Cell::I64(id)),
            (
                "kinds_user_id",
                Cell::I64(if kind == "ConnectorApp" { 0 } else { 7 }),
            ),
            ("kinds_kind", Cell::Text(kind.into())),
            ("kinds_name", Cell::Text(name.into())),
            ("kinds_namespace", Cell::Text("system".into())),
            (
                "kinds_json",
                Cell::Text(json!({"spec":{"authType":auth,"toolLoadingMode":"lazy"}}).to_string()),
            ),
            (
                "kinds_is_active",
                Cell::I8(i8::from(kind == "ConnectorApp")),
            ),
            ("kinds_created_at", Cell::DateTime),
            ("kinds_updated_at", Cell::DateTime),
        ]
    }

    #[tokio::test]
    async fn device_guidance_checks_only_pending_provider_history_after_batch() {
        let db = MysqlRows::start_results(|sql| {
            if sql.contains("'ConnectorApp'") {
                let apps = [
                    "custom",
                    "dingtalk_aitable",
                    "dingtalk_docs",
                    "dingtalk_sheet",
                    "github",
                    "dingtalk_wiki",
                    "free",
                ]
                .iter()
                .enumerate()
                .map(|(i, slug)| {
                    row(
                        i as i64 + 1,
                        slug,
                        "ConnectorApp",
                        if *slug == "free" { "none" } else { "oauth2" },
                    )
                })
                .collect::<Vec<_>>();
                return (apps[0].clone(), apps);
            }
            assert!(sql.contains("'ConnectorConnection'") && sql.contains("kinds.user_id = 7"));
            let grant = row(12, "dingtalk_docs", "ConnectorConnection", "oauth2");
            if sql.contains(" IN (") {
                assert!(sql.contains("kinds.is_active = 1") && !sql.contains("'free'"));
                return (grant, vec![]);
            }
            assert!(!sql.contains("AND kinds.is_active"));
            let rows = if sql.contains("'dingtalk_docs'") {
                vec![grant.clone()]
            } else {
                vec![]
            };
            (grant, rows)
        })
        .await;
        let mut turn = request();
        turn.skill_configs = vec![
            json!({"name":"doc","connector_slug":"dingtalk_docs","mcpServers":{"personal":{}}}),
        ];
        attach(&db.mysql, &mut turn, &caller(), "hello", &HashSet::new())
            .await
            .unwrap();
        assert!(turn.skill_configs[0].get("mcpServers").is_none());
        let queries = db.queries();
        assert_eq!(queries.len(), 6);
        for (sql, slug) in queries[2..].iter().zip([
            "dingtalk_aitable",
            "dingtalk_docs",
            "dingtalk_sheet",
            "dingtalk_wiki",
        ]) {
            assert!(sql.contains(slug));
        }
    }

    #[tokio::test]
    async fn device_guidance_rejects_inactive_or_mismatched_callers_without_lookup() {
        let db = MysqlRows::start_results(|_| panic!("unauthorized catalog read")).await;
        for user in [
            UserRecord {
                is_active: false,
                ..caller()
            },
            UserRecord { id: 8, ..caller() },
            UserRecord {
                user_name: "another".into(),
                ..caller()
            },
        ] {
            assert!(
                attach(&db.mysql, &mut request(), &user, "", &HashSet::new())
                    .await
                    .is_err()
            );
        }
    }
}
