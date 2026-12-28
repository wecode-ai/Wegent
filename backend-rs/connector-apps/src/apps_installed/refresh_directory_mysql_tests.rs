// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::apps_installed::connection::ConnectorConnection;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn stale_binding_blocks_use_of_unexpired_grant_in_all_catalog_modes() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            async fn catalog_app(mysql: &MysqlService) -> ConnectorApp {
                let row = db::find_connector_app_by_slug(mysql, SLUG).await.unwrap().unwrap();
                service::row_to_app(&row)
            }
            mysql.execute(
                "INSERT INTO kinds (id, user_id, kind, name, namespace, json, created_at, updated_at) \
                 VALUES (2, 0, 'ConnectorApp', ?, 'system', \
                 JSON_OBJECT('spec', JSON_OBJECT('authType', 'oauth2', 'oauthClientEpoch', 'old', 'toolLoadingMode', 'lazy', 'mcpUrl', ?)), NOW(), NOW()), \
                 (9002, 0, 'ConnectorOAuthRegistration', 'dcr', 'system', \
                 JSON_OBJECT('spec', JSON_OBJECT('appId', 2, 'epoch', 'old')), NOW(), NOW())",
                (SLUG, "http://127.0.0.1:1"),
            ).await.unwrap();
            let apps = [catalog_app(&mysql).await];
            assert_eq!(apps[0].oauth_epoch, "old");
            let before = service::installed_apps(&mysql, &apps, &user(), service::Inventory::Compact)
                .await
                .unwrap();
            assert!(before.apps[0].callable);
            assert_eq!(
                crate::connected_access_token(&mysql, SLUG, USER_ID).await.ok().as_deref(),
                Some("A0")
            );
            assert!(service::available_app_ids(&mysql, apps.iter(), USER_ID)
                .await
                .unwrap()
                .contains(&apps[0].id));
            assert!(crate::external_authorization::has_current_grant(&mysql, &apps[0], USER_ID)
                .await
                .unwrap());
            mysql.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.oauthClientEpoch', 'new') WHERE id = 2",
                (),
            ).await.unwrap();
            let apps = [catalog_app(&mysql).await];
            assert_eq!(apps[0].oauth_epoch, "new");
            for mode in [service::Inventory::Live, service::Inventory::Cached, service::Inventory::Compact] {
                let after = service::installed_apps(&mysql, &apps, &user(), mode)
                    .await
                    .unwrap();
                assert_eq!(after.apps[0].connection.status, "expired");
                assert!(!after.apps[0].callable);
                assert!(after.apps[0].tool_summaries.is_empty());
            }
            assert!(matches!(
                service::session_headers(&mysql, &apps[0], &user()).await,
                Err(service::SessionError::AuthorizationRequired)
            ));
            assert!(matches!(
                crate::connected_access_token(&mysql, SLUG, USER_ID).await,
                Err(crate::ConnectorCredentialError::NotConnected)
            ));
            assert!(!service::available_app_ids(&mysql, apps.iter(), USER_ID)
                .await
                .unwrap()
                .contains(&apps[0].id));
            assert!(!crate::external_authorization::has_current_grant(&mysql, &apps[0], USER_ID)
                .await
                .unwrap());
            let grant = db::find_connector_connection(&mysql, SLUG, USER_ID)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(ConnectorConnection::from_row(&grant).oauth_registration_id, Some(9002));
            // A newly issued grant for a replacement resource must not be
            // sent to the old URL retained by an in-flight request.
            let replacement = "http://127.0.0.1:1/replacement";
            mysql.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.mcpUrl', ?) WHERE id = 2",
                (replacement,),
            ).await.unwrap();
            mysql.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.epoch', 'new') WHERE id = 9002",
                (),
            ).await.unwrap();
            assert!(matches!(
                service::session_headers(&mysql, &apps[0], &user()).await,
                Err(service::SessionError::AuthorizationRequired)
            ));
            let current_app = catalog_app(&mysql).await;
            assert!(service::session_headers(&mysql, &current_app, &user()).await.is_ok());
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

/// Refreshing HTTP connectors caches their current inline definitions without
/// calling an MCP endpoint or invoking a potentially mutating HTTP operation.
#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn http_refresh_replaces_cached_definitions_and_preserves_the_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let (replica_admin, replica, replica_name) = connect(&address).await;
    let database_url = |schema: &str| format!("mysql://root@{address}/{schema}?ssl-mode=disabled");
    let split = MysqlService::connect_read_write_with_options(
        &database_url(&name),
        &database_url(&replica_name),
        Default::default(),
    )
    .await
    .unwrap();
    let result = tokio::spawn({
        let mysql = mysql.clone();
        let split = split.clone();
        let snapshot = format!("INSERT INTO {replica_name}.kinds SELECT * FROM kinds");
        async move {
            seed_current_grant(&mysql).await;
            mysql
                .execute(
                    "UPDATE kinds SET json = JSON_SET(json, '$.spec.lastError', \
                     JSON_OBJECT('message', 'previous discovery failed'))",
                    (),
                )
                .await
                .unwrap();
            let before = read_spec(&mysql).await;
            let mut app = oauth_app_at("http://127.0.0.1:1");
            app.transport = "http".into();
            app.tool_allowlist = vec!["lookup".into()];
            app.http_tools = vec![
                json!({
                    "name": "lookup", "description": "Current operation",
                    "method": "GET", "path": "/records",
                    "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}}
                }).into(),
                json!({"name": "delete_record", "method": "DELETE", "path": "/records"}).into(),
            ];
            let document = json!({
                "kind": "ConnectorApp",
                "metadata": {"name": SLUG, "namespace": "system"},
                "spec": {
                    "authType": "oauth2", "transport": app.transport,
                    "mcpUrl": app.mcp_url, "toolAllowlist": app.tool_allowlist,
                    "httpTools": app.http_tools.iter().map(|tool| tool.to_value()).collect::<Vec<_>>()
                }
            });
            mysql.execute(
                "INSERT INTO kinds \
                 (id, user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                 VALUES (9001, 0, 'ConnectorApp', ?, 'system', CAST(? AS JSON), 1, NOW(), NOW()), \
                 (9002, 0, 'ConnectorOAuthRegistration', 'fixture', 'system', \
                  JSON_OBJECT('spec', JSON_OBJECT('appId', 9001, 'epoch', '')), 1, NOW(), NOW())",
                (SLUG, crate::json_compat::python_json_value(&document)),
            ).await.unwrap();

            mysql.execute(snapshot, ()).await.unwrap();
            let response = super::super::refresh_endpoint::refresh_for(&split, &user(), SLUG)
                .await.unwrap();
            assert_eq!(response.status, "connected");
            assert_eq!(response.tool_count, 1);
            assert!(response.last_error.is_none());
            assert!(response.last_discovered_at.is_some());
            let current = read_spec(&mysql).await;
            assert_eq!(current["accessTokenEncrypted"], before["accessTokenEncrypted"]);
            assert_eq!(current["refreshTokenEncrypted"], before["refreshTokenEncrypted"]);
            assert_eq!(current["toolSummaries"][0]["rawToolName"], "lookup");
            assert_eq!(
                current["toolSummaries"][0]["inputSchema"],
                json!({"type": "object", "properties": {"id": {"type": "string"}}})
            );
        }
    }).await;
    split.close().await;
    disconnect(admin, mysql, &name).await;
    disconnect(replica_admin, replica, &replica_name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn connector_catalog_only_selects_active_system_owned_apps() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            for (owner, namespace, kind, active) in [
                (USER_ID, "system", "ConnectorApp", 1),
                (0, "personal", "ConnectorApp", 1),
                (0, "system", "ConnectorConnection", 1),
                (0, "system", "ConnectorApp", 0),
                (0, "system", "ConnectorApp", 1),
            ] {
                mysql
                    .execute(
                        "INSERT INTO kinds \
                         (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                         VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, NOW(), NOW())",
                        (
                            owner,
                            kind,
                            SLUG,
                            namespace,
                            "{\"spec\":{\"authType\":\"none\"}}",
                            active,
                        ),
                    )
                    .await
                    .unwrap();
            }
            let rows = db::list_connector_app_kinds(&mysql).await.unwrap();
            assert_eq!(
                rows.len(),
                1,
                "Foreign owners and namespaces must not enter the catalog"
            );
            assert_eq!(rows[0].kinds_user_id, 0);
            assert_eq!(rows[0].kinds_namespace, "system");
            assert_eq!(rows[0].kinds_kind, "ConnectorApp");
            assert!(rows[0].kinds_is_active);
            assert_eq!(rows[0].kinds_name, SLUG);
            let failure = super::super::refresh_endpoint::refresh_for(&mysql, &user(), SLUG)
                .await
                .unwrap_err();
            assert_eq!(
                failure.detail_message(),
                Some("Connector app does not use OAuth")
            );
            mysql
                .execute(
                    "UPDATE kinds SET json = JSON_SET(json, '$.spec.visibility', 'roles', \
                     '$.spec.allowedRoles', JSON_ARRAY('other-role')) WHERE id = ?",
                    (rows[0].kinds_id,),
                )
                .await
                .unwrap();
            let hidden = super::super::refresh_endpoint::refresh_for(&mysql, &user(), SLUG)
                .await
                .unwrap_err();
            assert_eq!(hidden.detail_message(), Some("Connector app not found"));
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn unreadable_credentials_are_configuration_faults_not_missing_authorization() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            for field in ["accessTokenEncrypted", "refreshTokenEncrypted"] {
                mysql.execute("DELETE FROM kinds", ()).await.unwrap();
                seed_current_grant(&mysql).await;
                let app = bind_current_app(&mysql, &oauth_app().mcp_url).await;
                mysql
                    .execute(
                        "UPDATE kinds SET json = JSON_SET(json, ?, 'unreadable', \
                     '$.spec.expiresAt', '2020-01-01T00:00:00') WHERE kind = 'ConnectorConnection'",
                        (format!("$.spec.{field}"),),
                    )
                    .await
                    .unwrap();
                let before = read_spec(&mysql).await;
                assert!(matches!(
                    service::session_headers(&mysql, &app, &user()).await,
                    Err(service::SessionError::Crypto)
                ));
                assert_eq!(read_spec(&mysql).await, before);
                let user = user();
                let apps = [app];
                assert!(matches!(
                    crate::mcp_server::list_tools_for_user(&mysql, &apps, &user, true).await,
                    Err(crate::apps_installed::mcp::McpError::Transport(_))
                ));
                let connected = service::connected_apps(&mysql, &apps, &user).await.unwrap();
                assert_eq!(connected.len(), 1);
                let tools = crate::connector_runtime::list_connected_tools(
                    &mysql,
                    connected.into_iter(),
                    &user,
                    &service::grants(&mysql, apps.iter(), user.users_id)
                        .await
                        .unwrap(),
                    false,
                )
                .await
                .unwrap();
                assert!(tools.is_empty());
                let after = read_spec(&mysql).await;
                assert_eq!(
                    after["accessTokenEncrypted"],
                    before["accessTokenEncrypted"]
                );
                assert_eq!(
                    after["refreshTokenEncrypted"],
                    before["refreshTokenEncrypted"]
                );
                assert_eq!(after["status"], "connected");
                assert_eq!(
                    after["lastError"]["message"],
                    "connector credential cannot be decrypted"
                );
            }
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

/// Wework uses this gateway directory, not the installed-app or public MCP
/// directory. Exercise rejection, transient failure and an account switch here.
#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn gateway_directory_errors_are_bound_to_the_requested_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            for (status, reauthorize) in [(401, false), (500, false), (403, true)] {
                mysql.execute("DELETE FROM kinds", ()).await.unwrap();
                seed_current_grant(&mysql).await;
                let (url, attempted, release) = rejecting_mcp_server(status).await;
                let apps = [bind_current_app(&mysql, &url).await];
                let listing = tokio::spawn({
                    let mysql = mysql.clone();
                    async move {
                        let user = user();
                        let connected =
                            service::connected_apps(&mysql, &apps, &user).await.unwrap();
                        assert_eq!(connected.len(), 1);
                        crate::connector_runtime::list_connected_tools(
                            &mysql,
                            connected.into_iter(),
                            &user,
                            &service::grants(&mysql, apps.iter(), user.users_id)
                                .await
                                .unwrap(),
                            false,
                        )
                        .await
                    }
                });
                tokio::time::timeout(std::time::Duration::from_secs(10), attempted)
                    .await
                    .unwrap()
                    .unwrap();
                if reauthorize {
                    rotate_to_a1(&mysql).await;
                }
                release.send(()).unwrap();
                assert!(listing.await.unwrap().unwrap().is_empty());
                let spec = read_spec(&mysql).await;
                assert_eq!(
                    spec["status"],
                    if status == 401 {
                        "expired"
                    } else {
                        "connected"
                    }
                );
                if reauthorize {
                    assert_eq!(spec["lastError"], Value::Null);
                } else {
                    assert_eq!(
                        spec["lastError"]["message"],
                        format!("MCP server returned status {status}")
                    );
                }
                let row = db::find_connector_connection(&mysql, SLUG, USER_ID)
                    .await
                    .unwrap()
                    .unwrap();
                let connection =
                    crate::apps_installed::connection::ConnectorConnection::from_row(&row);
                assert_eq!(
                    connection.access_token().unwrap(),
                    if reauthorize { "A1" } else { "A0" }
                );
                assert_eq!(
                    connection.refresh_token().as_deref(),
                    Some(if reauthorize { "R1" } else { "R0" })
                );
            }
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

/// The installed-app directory must preserve the authorization error instead
/// of silently removing a rejected app while leaving its status connected.
#[tokio::test]
#[ignore = "requires disposable loopback MySQL 8; explicitly run by the backend Rust CI job"]
async fn installed_directory_rejection_expires_the_used_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("set WEGENT_TEST_MYSQL_ADDRESS to the disposable MySQL fixture");
    assert!(address.starts_with("127.0.0.1:"), "use a loopback fixture");
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            let (url, attempted, release) = rejecting_mcp_server(401).await;
            let apps = [bind_current_app(&mysql, &url).await];
            let grants = service::grants(&mysql, apps.iter(), USER_ID).await.unwrap();
            let previous = &grants[SLUG].connection;
            let app = apps[0].clone();
            let listing = tokio::spawn({
                let mysql = mysql.clone();
                async move {
                    service::installed_apps(&mysql, &apps, &user(), service::Inventory::Live).await
                }
            });
            attempted.await.unwrap();
            release.send(()).unwrap();
            let response = listing.await.unwrap().unwrap();
            assert_eq!(response.apps.len(), 1);
            assert_eq!(response.apps[0].connection.status, "expired");

            assert!(matches!(
                crate::apps_installed::coordination::published(
                    &mysql,
                    &app,
                    USER_ID,
                    &previous.access_token_encrypted,
                    previous
                )
                .await,
                Err(crate::apps_installed::mcp::McpError::Unauthorized(_))
            ));
            let spec = read_spec(&mysql).await;
            assert_eq!(spec["status"], json!("expired"));
            assert_eq!(
                spec["lastError"]["message"],
                json!("MCP server returned status 401")
            );
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

/// The MCP directory must apply the same conditional rejection. A delayed
/// response for A0 must not expire the A1 grant committed while it was in flight.
#[tokio::test]
#[ignore = "requires disposable loopback MySQL 8; explicitly run by the backend Rust CI job"]
async fn mcp_directory_late_rejection_keeps_a_newer_grant() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("set WEGENT_TEST_MYSQL_ADDRESS to the disposable MySQL fixture");
    assert!(address.starts_with("127.0.0.1:"), "use a loopback fixture");
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            let (url, attempted, release) = rejecting_mcp_server(403).await;
            let apps = [bind_current_app(&mysql, &url).await];
            let listing = tokio::spawn({
                let mysql = mysql.clone();
                async move {
                    crate::mcp_server::list_tools_for_user(&mysql, &apps, &user(), false)
                        .await
                        .unwrap()
                }
            });
            attempted.await.unwrap();
            rotate_to_a1(&mysql).await;
            release.send(()).unwrap();
            assert!(listing.await.unwrap().is_empty());

            let spec = read_spec(&mysql).await;
            assert_eq!(spec["status"], json!("connected"));
            assert_eq!(spec["lastError"], json!(null));
            let current = db::find_connector_connection(&mysql, SLUG, USER_ID)
                .await
                .unwrap()
                .expect("the fixture connection exists");
            let current =
                crate::apps_installed::connection::ConnectorConnection::from_row(&current);
            assert_eq!(current.access_token().unwrap(), "A1");
            assert_eq!(current.refresh_token().as_deref(), Some("R1"));
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

/// A non-auth discovery failure records its diagnostic without invalidating
/// a credential that the upstream did not reject.
#[tokio::test]
#[ignore = "requires disposable loopback MySQL 8; explicitly run by the backend Rust CI job"]
async fn directory_transport_failure_keeps_the_grant_connected() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("set WEGENT_TEST_MYSQL_ADDRESS to the disposable MySQL fixture");
    assert!(address.starts_with("127.0.0.1:"), "use a loopback fixture");
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            let (url, attempted, release) = rejecting_mcp_server(500).await;
            let apps = [bind_current_app(&mysql, &url).await];
            let grants = service::grants(&mysql, apps.iter(), USER_ID).await.unwrap();
            let previous = &grants[SLUG].connection;
            let app = apps[0].clone();
            let listing = tokio::spawn({
                let mysql = mysql.clone();
                async move {
                    service::installed_apps(&mysql, &apps, &user(), service::Inventory::Live).await
                }
            });
            attempted.await.unwrap();
            release.send(()).unwrap();
            let response = listing.await.unwrap().unwrap();
            assert_eq!(response.apps[0].connection.status, "connected");

            assert!(matches!(
                crate::apps_installed::coordination::published(
                    &mysql,
                    &app,
                    USER_ID,
                    &previous.access_token_encrypted,
                    previous
                )
                .await,
                Err(crate::apps_installed::mcp::McpError::Transport(_))
            ));
            let spec = read_spec(&mysql).await;
            assert_eq!(spec["status"], json!("connected"));
            assert_eq!(
                spec["lastError"]["message"],
                json!("MCP server returned status 500")
            );
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL 8; explicitly run by the backend Rust CI job"]
async fn scoped_mcp_listing_reports_busy_while_inventory_remains_available() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("set WEGENT_TEST_MYSQL_ADDRESS to the disposable MySQL fixture");
    assert!(address.starts_with("127.0.0.1:"), "use a loopback fixture");
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            // An upstream rate limit blocks only scoped discovery, not inventory.
            let (url, attempted, release) = rejecting_mcp_server(429).await;
            let apps = [bind_current_app(&mysql, &url).await];
            let viewer = user();
            let list =
                |strict| crate::mcp_server::list_tools_for_user(&mysql, &apps, &viewer, strict);
            let (result, ()) = tokio::join!(list(false), async {
                tokio::time::timeout(std::time::Duration::from_secs(3), attempted)
                    .await
                    .expect("expected discovery request")
                    .unwrap();
                release.send(()).unwrap();
            });
            assert!(result.unwrap().is_empty());
            assert!(matches!(
                list(true).await,
                Err(crate::apps_installed::mcp::McpError::Busy)
            ));
            assert!(list(false).await.unwrap().is_empty());
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn compact_installed_and_runtime_reuse_one_directory_across_database_time_zones() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result = tokio::spawn({
        let mysql = mysql.clone();
        async move {
            seed_current_grant(&mysql).await;
            // Only the full settings inventory should contact the upstream.
            let (url, mut attempted, release) = rejecting_mcp_server(401).await;
            release.send(()).unwrap();
            let mut app = bind_current_app(&mysql, &url).await;
            let now = chrono::Utc::now();
            app.updated_at = now.naive_utc() + chrono::TimeDelta::hours(8);
            let summaries = crate::apps_installed::refresh_endpoint::tool_summaries(
                &app,
                &[crate::apps_installed::mcp::UpstreamTool {
                    output_schema: None,
                    name: "lookup".into(),
                    title: None,
                    description: None,
                    input_schema: Some(json!({"type":"object"}).into()),
                    annotations: Some(json!({"readOnlyHint":true}).into()),
                }],
            );
            mysql
                .execute(
                    "UPDATE kinds SET json = JSON_SET(json, '$.spec.toolsDiscoveredAt', ?, \
                 '$.spec.toolSummaries', CAST(? AS JSON)) WHERE kind = 'ConnectorConnection'",
                    ((now - chrono::TimeDelta::seconds(1)).to_rfc3339(), json!(summaries).to_string()),
                )
                .await
                .unwrap();
            let apps = std::slice::from_ref(&app);
            for mode in [service::Inventory::Compact, service::Inventory::Cached] {
                let installed = service::installed_apps(&mysql, apps, &user(), mode)
                    .await
                    .unwrap();
                assert!(installed.apps[0].callable);
            }
            let grants = service::grants(&mysql, apps.iter(), USER_ID).await.unwrap();
            let previous = &grants[SLUG];
            let published = || crate::apps_installed::coordination::published(
                &mysql, &app, USER_ID, &previous.connection.access_token_encrypted, &previous.connection,
            );
            assert!(matches!(published().await, Err(crate::apps_installed::mcp::McpError::Busy)));
            mysql.execute(
                "UPDATE kinds SET json = JSON_SET(json, '$.spec.toolsDiscoveredAt', ?) WHERE kind = 'ConnectorConnection'",
                (now.to_rfc3339(),),
            ).await.unwrap();
            assert_eq!(published().await.unwrap()[0].name, "lookup");
            let tools = crate::connector_runtime::list_connected_tools(
                &mysql,
                apps.iter(),
                &user(),
                &grants,
                false,
            )
            .await
            .unwrap();
            assert_eq!(tools.len(), 1);
            assert_eq!(
                serde_json::to_value(&tools[0]).unwrap()["annotations"]["readOnlyHint"],
                true
            );
            assert!(read_spec(&mysql).await["lastError"].is_null());
            assert_eq!(
                attempted.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            );
            let full = service::installed_apps(&mysql, apps, &user(), service::Inventory::Live)
                .await
                .unwrap();
            attempted.await.unwrap();
            assert_eq!(full.apps[0].connection.status, "expired");
            assert!(!full.apps[0].callable);
            app.updated_at += chrono::TimeDelta::seconds(1);
            assert!(!grants[SLUG].fresh_for(&app));
        }
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn shared_personal_mcp_requires_independent_grants() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let result=tokio::spawn({
        let mysql=mysql.clone();
        async move {
            seed_connector_user(&mysql).await;
            let url=url::Url::parse("https://example.org/mcp").unwrap();
            let (a,b)=tokio::join!(crate::oauth::personal::publish(&mysql,USER_ID,&url),crate::oauth::personal::publish(&mysql,USER_ID,&url));
            let row=a.unwrap();
            assert_eq!(row.kinds_id,b.unwrap().kinds_id);
            let slug=&row.kinds_name;
            let referenced = db::referenced_apps(&mysql, &format!("{slug},missing,{slug}")).await.unwrap();
            assert_eq!(referenced.len(), 1);
            assert_eq!(referenced[0].kinds_id, row.kinds_id);
            assert_eq!(db::user_catalog(&mysql,USER_ID).await.unwrap().len(),1);
            assert!(db::user_catalog(&mysql,USER_ID+1).await.unwrap().is_empty());
            assert!(db::list_connector_app_kinds(&mysql).await.unwrap().is_empty());
            let app=service::row_to_app(&db::find_connector_app_by_slug(&mysql,slug).await.unwrap().unwrap());
            assert_eq!(app.tool_loading_mode,"lazy");
            let mut recipient=user(); recipient.users_id+=1;
            assert!(matches!(service::session_headers(&mysql,&app,&recipient).await,Err(service::SessionError::AuthorizationRequired)));
            mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (9002,0,'ConnectorOAuthRegistration','fixture','system',JSON_OBJECT('spec',JSON_OBJECT('appId',?,'epoch','')),1,NOW(),NOW())",(app.id,)).await.unwrap();
            crate::sensitive_data::use_test_key();
            for (uid,value) in [(USER_ID,"creator-fixture"),(USER_ID+1,"recipient-fixture")] {
                let encrypted=crate::sensitive_data::encrypt_sensitive_data(value).unwrap();
                mysql.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (?,'ConnectorConnection',?,'system',JSON_OBJECT('spec',JSON_OBJECT('status','connected','accessTokenEncrypted',?,'oauthRegistrationId',9002)),1,NOW(),NOW())",(uid,slug.as_str(),encrypted)).await.unwrap();
                if uid==USER_ID {
                    assert!(matches!(service::session_headers(&mysql,&app,&recipient).await,Err(service::SessionError::AuthorizationRequired)));
                }
                let mut caller=user();caller.users_id=uid;
                let headers=service::session_headers(&mysql,&app,&caller).await.unwrap().0;
                assert_eq!(headers,vec![("Authorization".to_string(),format!("Bearer {value}"))]);
                assert_eq!(db::user_catalog(&mysql,uid).await.unwrap().len(),1);
            }
        }
    }).await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}
