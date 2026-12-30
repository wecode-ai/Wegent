//! Failure and event-order contracts shared with the released Socket entry point.
use super::*;
use wegent_plugin_runtime::plugin_account_auth::{
    AUTOMATIC, ENROLL, EXECUTE, LOCAL_LIFECYCLE, OAUTH_BEGIN, OAUTH_FINISH, RECOVERY,
    TRANSFER_FINISH, TRANSFER_STAGE,
};

pub(super) async fn verify_socket_failures_and_targets(
    socket: &SocketAuth<'_>,
) -> anyhow::Result<()> {
    verify_targets(socket).await?;
    verify_socket_definition_upgrade(socket).await?;
    verify_socket_legacy_expiry(socket).await?;
    Box::pin(verify_socket_authorize_reconnect(socket)).await?;
    verify_refresh_queue_failure(socket).await?;
    super::unstaged::verify_socket(socket).await?;
    verify_old_transfer(socket).await
}

pub(super) async fn verify_native_connection_regressions(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    super::unstaged::verify_native(api, token, mysql).await?;
    verify_native_exclusive_authorization(api, token, mysql).await?;
    Box::pin(verify_native_legacy_exports(api, token, mysql)).await?;
    Box::pin(verify_native_authorize_reconnect(api, token, mysql)).await?;
    let slug = "legacy-native-expiry";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
    let raw = json!({"access_token":"legacy-access","refresh_token":"legacy-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let connection = enroll(api, token, id, slug, raw.clone()).await;
    let status = json!({"installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"action":"status"});
    for (expiry, nullable, state) in [
        (raw["expires_at"].as_i64().unwrap(), false, "ready"),
        (1, false, "refresh_required"),
        (1, true, "refresh_required"),
    ] {
        let mut legacy = raw.clone();
        legacy["expires_at"] = json!(expiry);
        let before =
            legacy_expiry_document(mysql, connection["id"].as_str().unwrap(), &legacy, nullable)
                .await?;
        let projected = api
            .call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
            .await;
        assert_eq!(projected["managedState"], state);
        assert_eq!(projected["credential_expires_at"], expiry);
        assert_eq!(
            connection_document(mysql, connection["id"].as_str().unwrap()).await?,
            before,
            "status must not rewrite legacy credentials or revisions"
        );
    }
    Ok(())
}

async fn verify_native_legacy_exports(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "native-legacy-export";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["authorize","refresh"]})).await?;
    let mut raw = json!({"access_token":"initial-access","refresh_token":"initial-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let connection = enroll(api, token, id, slug, raw.clone()).await;
    for scoped in [false, true] {
        for same_source in [true, false] {
            let before = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
            let mut login =
                json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"});
            if scoped {
                login["account_id"] = json!("account");
                login["connection_id"] = connection["id"].clone();
            }
            api.call(token, "plugin.auth.local_lifecycle", login, 200)
                .await;
            let migration = intent(api, token, id, slug).await;
            assert_eq!(
                api.call(
                    token,
                    "plugin.auth.prepare",
                    json!({"migration_id":migration}),
                    200
                )
                .await["operation"],
                "export",
                "a released ordinary login must not start a second provider authorization"
            );
            if !same_source {
                raw["access_token"] = json!(format!("next-access-{scoped}"));
                raw["refresh_token"] = json!(format!("next-refresh-{scoped}"));
            }
            let enrolled = api.call(token,"plugin.auth.enroll",json!({"migration_id":migration,"account_id":"account","credential":raw.to_string()}),200).await;
            assert_eq!(enrolled["connection"]["id"], connection["id"]);
            let after = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
            assert_eq!(
                after["spec"]["credentialGeneration"].as_i64().unwrap(),
                before["spec"]["credentialGeneration"].as_i64().unwrap() + i64::from(!same_source)
            );
        }
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh',JSON_OBJECT('state','uncertain'),'$.spec.revision',CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"}),
        200,
    )
    .await;
    let ordinary = intent(api, token, id, slug).await;
    let enrollment = |migration: &str| json!({"migration_id":migration,"account_id":"account","credential":raw.to_string()});
    let before = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
    let refused = api
        .call(token, "plugin.auth.enroll", enrollment(&ordinary), 409)
        .await;
    assert_eq!(refused["detail"], "plugin_auth_reconnect_required");
    assert_eq!(
        connection_document(mysql, connection["id"].as_str().unwrap()).await?,
        before
    );
    let authorized = intent(api, token, id, slug).await;
    assert_ne!(authorized, ordinary);
    assert_eq!(
        api.call(
            token,
            "plugin.auth.prepare",
            json!({"migration_id":authorized}),
            200
        )
        .await["operation"],
        "authorize"
    );
    mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.expected_revision') WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(OWNER,authorized.as_str())).await?;
    let unsafe_intent = api
        .call(token, "plugin.auth.enroll", enrollment(&authorized), 409)
        .await;
    assert_eq!(unsafe_intent["detail"], "plugin_auth_revision_conflict");
    assert_eq!(
        connection_document(mysql, connection["id"].as_str().unwrap()).await?,
        before,
        "persisted Authorize intents without a revision fence cannot activate credentials"
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.expected_revision',?) WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(before["spec"]["revision"].as_i64().unwrap(),OWNER,authorized.as_str())).await?;
    api.call(token, "plugin.auth.enroll", enrollment(&authorized), 200)
        .await;
    let after = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
    assert_eq!(
        after["spec"]["credentialGeneration"].as_i64().unwrap(),
        before["spec"]["credentialGeneration"].as_i64().unwrap() + 1,
        "Authorize must activate a new credential generation even for the same export"
    );
    Ok(())
}

async fn verify_native_authorize_reconnect(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "legacy-native-authorize";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","exportMode":"exclusive","adapter":"auth.py","oauth2":["authorize","refresh"]})).await?;
    let expired = json!({"access_token":"old-access","refresh_token":"old-refresh","expires_at":1});
    let fresh = json!({"access_token":"authorized-access","refresh_token":"authorized-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let initial = intent(api, token, id, slug).await;
    api.call(
        token,
        "plugin.auth.transfer.stage",
        json!({"migration_id":initial,"account_id":"account","credential":expired.to_string()}),
        200,
    )
    .await;
    let connection = api
        .call(
            token,
            "plugin.auth.transfer.finish",
            json!({"migration_id":initial}),
            200,
        )
        .await["connection"]
        .clone();
    let execution = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
    let lease = api
        .call(token, "plugin.auth.oauth.begin", execution.clone(), 200)
        .await;
    let scoped_login = json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account","connection_id":connection["id"]});
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        scoped_login.clone(),
        200,
    )
    .await;
    let active = intent(api, token, id, slug).await;
    assert_eq!(
        api.call(
            token,
            "plugin.auth.prepare",
            json!({"migration_id":active}),
            200
        )
        .await["operation"],
        "export"
    );
    let enrollment = |migration: &str| json!({"migration_id":migration,"account_id":"account","credential":fresh.to_string()});
    let refused = api
        .call(
            token,
            "plugin.auth.transfer.stage",
            enrollment(&active),
            409,
        )
        .await;
    assert_eq!(refused["detail"], "plugin_auth_refresh_in_progress");
    api.call(token,"plugin.auth.oauth.finish",json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":false,"attempted":true}),200).await;
    let peer = native(OWNER, USER, "authorize-concurrent-writer");
    for scoped in [true, false] {
        if !scoped {
            mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh',JSON_OBJECT('state','uncertain'),'$.spec.revision',CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
        }
        let mut login_data =
            json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"});
        if scoped {
            login_data = scoped_login.clone();
        }
        api.call(token, "plugin.auth.local_lifecycle", login_data, 200)
            .await;
        let ordinary = intent(api, token, id, slug).await;
        assert_eq!(
            api.call(
                token,
                "plugin.auth.prepare",
                json!({"migration_id":ordinary}),
                200
            )
            .await["operation"],
            "export"
        );
        let before = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
        let refused = api
            .call(
                token,
                "plugin.auth.transfer.stage",
                enrollment(&ordinary),
                409,
            )
            .await;
        assert_eq!(refused["detail"], "plugin_auth_reconnect_required");
        assert_eq!(
            connection_document(mysql, connection["id"].as_str().unwrap()).await?,
            before,
            "an export cannot replace an uncertain OAuth credential"
        );
        let mut authorized = intent(api, token, id, slug).await;
        assert_ne!(
            authorized, ordinary,
            "export must not be replayable as authorization proof"
        );
        assert_eq!(
            api.call(
                token,
                "plugin.auth.prepare",
                json!({"migration_id":authorized}),
                200
            )
            .await["operation"],
            "authorize"
        );
        let stale = api
            .call(
                token,
                "plugin.auth.transfer.stage",
                enrollment(&ordinary),
                409,
            )
            .await;
        assert_eq!(stale["detail"], "plugin_auth_migration_expired");
        let wrong = api.call(token,"plugin.auth.enroll",json!({"migration_id":authorized,"account_id":"different-account","credential":fresh.to_string()}),409).await;
        assert_eq!(wrong["detail"], "plugin_auth_account_mismatch");
        if !scoped {
            // The third registration backoff is 300 seconds, equal to the
            // intent TTL. Discovery must rotate a fresh window for this grant.
            mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.expires_at',?) WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(chrono::Utc::now().timestamp()-1,OWNER,authorized.as_str())).await?;
            let expired = api
                .call(
                    token,
                    "plugin.auth.prepare",
                    json!({"migration_id":authorized}),
                    409,
                )
                .await;
            assert_eq!(expired["detail"], "plugin_auth_migration_expired");
            let renewed = intent(api, token, id, slug).await;
            assert_ne!(renewed, authorized);
            let stale = api
                .call(token, "plugin.auth.enroll", enrollment(&authorized), 409)
                .await;
            assert_eq!(stale["detail"], "plugin_auth_migration_expired");
            authorized = renewed;
            assert_eq!(
                api.call(
                    token,
                    "plugin.auth.prepare",
                    json!({"migration_id":authorized}),
                    200
                )
                .await["operation"],
                "authorize"
            );
        }
        // A second device completes its own trusted grant while Authorize waits.
        login(api, &peer, id, slug).await;
        let peer_intent = intent(api, &peer, id, slug).await;
        let peer_credential = json!({"access_token":format!("peer-access-{scoped}"),"refresh_token":format!("peer-refresh-{scoped}"),"expires_at":chrono::Utc::now().timestamp()+600});
        api.call(
            &peer,
            "plugin.auth.transfer.stage",
            json!({"migration_id":peer_intent,"account_id":"account","credential":peer_credential.to_string()}),
            200,
        )
        .await;
        api.call(
            &peer,
            "plugin.auth.transfer.finish",
            json!({"migration_id":peer_intent}),
            200,
        )
        .await;
        let current = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
        let late = api
            .call(token, "plugin.auth.enroll", enrollment(&authorized), 409)
            .await;
        assert_eq!(
            late["detail"], "plugin_auth_revision_conflict",
            "late authorization must preserve the other device's credential even for an initially unscoped login"
        );
        assert_eq!(
            connection_document(mysql, connection["id"].as_str().unwrap()).await?,
            current
        );
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh',JSON_OBJECT('state','uncertain'),'$.spec.revision',CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.expires_at',1) WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(OWNER,authorized.as_str())).await?;
        let obsolete = api
            .call(
                token,
                "plugin.auth.automatic",
                json!({"installed_plugin_ids":[id]}),
                200,
            )
            .await;
        assert_eq!(
            obsolete["migrations"],
            json!([]),
            "an expired authorization cannot rebase its revision after another device writes"
        );
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh',JSON_OBJECT('state','uncertain'),'$.spec.revision',CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
    api.call(token, "plugin.auth.local_lifecycle", scoped_login, 200)
        .await;
    let ordinary = intent(api, token, id, slug).await;
    api.call(
        token,
        "plugin.auth.transfer.stage",
        enrollment(&ordinary),
        409,
    )
    .await;
    let authorized = intent(api, token, id, slug).await;
    let recovered = api
        .call(token, "plugin.auth.enroll", enrollment(&authorized), 200)
        .await;
    assert_eq!(recovered["connection"]["id"], connection["id"]);
    let replay = api
        .call(token, "plugin.auth.enroll", enrollment(&authorized), 409)
        .await;
    assert_eq!(replay["detail"], "plugin_auth_migration_expired");
    let business = api.call(token, "plugin.auth.execute", execution, 200).await;
    assert_eq!(
        serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
        "authorized-access"
    );
    login(api, token, id, slug).await;
    let proven = intent(api, token, id, slug).await;
    assert_eq!(
        api.call(
            token,
            "plugin.auth.prepare",
            json!({"migration_id":proven}),
            200
        )
        .await["operation"],
        "export",
        "an already proven host grant must not trigger a second provider authorization"
    );
    Ok(())
}

async fn socket_authorize_intent(
    socket: &SocketAuth<'_>,
    id: i64,
    slug: &str,
    revision: i64,
) -> anyhow::Result<String> {
    let redis = socket.state.redis.as_ref().expect("real Redis fixture");
    let lease = PluginWriteLease::acquire(Some(redis), OWNER).await?;
    let data = json!({"installed_plugin_id":id,"connector_slug":slug,"device_id":socket.route,"expected_revision":revision,"expected_account_id":"account"});
    let result = socket
        .state
        .mysql
        .with_transaction(async |tx| {
            wegent_plugin_runtime::test_support::create_authorization_migration(
                tx, &lease, OWNER, &data,
            )
            .await
        })
        .await;
    lease.release().await;
    Ok(result?)
}

async fn verify_socket_authorize_reconnect(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    use wegent_plugin_runtime::plugin_account_auth::PREPARE;
    let mysql = &socket.state.mysql;
    let slug = "legacy-socket-authorize";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["authorize","refresh"]})).await?;
    let expired = json!({"access_token":"old-access","refresh_token":"old-refresh","expires_at":1});
    let fresh = json!({"access_token":"authorized-access","refresh_token":"authorized-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    socket.login(id, slug, None).await;
    let initial = socket.intent(id, slug).await;
    let connection = socket.enroll(&initial, &expired, false, None).await;
    let target = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
    let refresh = socket.call(OAUTH_BEGIN, target.clone(), None).await;
    let current = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
    let active = socket_authorize_intent(
        socket,
        id,
        slug,
        current["spec"]["revision"].as_i64().unwrap(),
    )
    .await?;
    assert_eq!(
        socket
            .call(PREPARE, json!({"migration_id":active}), None)
            .await["operation"],
        "authorize"
    );
    socket
        .enroll(
            &active,
            &fresh,
            false,
            Some("plugin_auth_refresh_in_progress"),
        )
        .await;
    socket.call(OAUTH_FINISH,json!({"connection_id":connection["id"],"operation_id":refresh["operation_id"],"succeeded":false,"attempted":true}),None).await;
    socket
        .enroll(
            &active,
            &fresh,
            false,
            Some("plugin_auth_revision_conflict"),
        )
        .await;
    let current = connection_document(mysql, connection["id"].as_str().unwrap()).await?;
    let authorized = socket_authorize_intent(
        socket,
        id,
        slug,
        current["spec"]["revision"].as_i64().unwrap(),
    )
    .await?;
    socket.call(ENROLL,json!({"migration_id":authorized,"account_id":"different-account","credential":fresh.to_string()}),Some("plugin_auth_account_mismatch")).await;
    let recovered = socket.enroll(&authorized, &fresh, false, None).await;
    assert_eq!(recovered["id"], connection["id"]);
    socket
        .enroll(
            &authorized,
            &fresh,
            false,
            Some("plugin_auth_migration_expired"),
        )
        .await;
    let business = socket.call(EXECUTE, target, None).await;
    assert_eq!(
        serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
        "authorized-access"
    );
    Ok(())
}

async fn verify_native_exclusive_authorization(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "native-exclusive-proof";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","exportMode":"exclusive","adapter":"auth.py","oauth2":["refresh"]})).await?;
    let raw = json!({"access_token":"fresh-access","refresh_token":"fresh-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let initial = intent(api, token, id, slug).await;
    api.call(
        token,
        "plugin.auth.transfer.stage",
        json!({"migration_id":initial,"account_id":"account","credential":raw.to_string()}),
        200,
    )
    .await;
    let first = api
        .call(
            token,
            "plugin.auth.transfer.finish",
            json!({"migration_id":initial}),
            200,
        )
        .await["connection"]
        .clone();
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh',JSON_OBJECT('id',?,'state','uncertain','expiresAt',1)) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",("9".repeat(64),OWNER,first["id"].as_str().unwrap())).await?;
    api.call(token,"plugin.auth.local_lifecycle",json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account","connection_id":first["id"],"authorization_attempt_id":"8".repeat(64)}),200).await;
    let proven = intent(api, token, id, slug).await;
    // Older persisted intents may retain automatic=true while carrying the
    // current, independently validated authorization proof and login generation.
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.automatic',true) WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(OWNER,proven.as_str())).await?;
    api.call(
        token,
        "plugin.auth.transfer.stage",
        json!({"migration_id":proven,"account_id":"account","credential":raw.to_string()}),
        200,
    )
    .await;
    let replaced = api
        .call(
            token,
            "plugin.auth.transfer.finish",
            json!({"migration_id":proven}),
            200,
        )
        .await["connection"]
        .clone();
    assert_eq!(replaced["id"], first["id"]);
    let current = api
        .call(
            token,
            "plugin.auth.execute",
            json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"}),
            200,
        )
        .await;
    assert_eq!(
        serde_json::from_str::<Value>(current["credential"].as_str().unwrap())?["access_token"],
        "fresh-access"
    );
    for (prepare, key) in [(true, "packages"), (false, "migrations")] {
        let request = json!({"installed_plugin_ids":[id],"prepare_only":prepare});
        let result = api.call(token, "plugin.auth.automatic", request, 200).await;
        assert_eq!(result[key], json!([]), "handoff completed");
    }
    // An older server may already have issued an automatic intent before the upgrade.
    let background = format!("{:x}", Sha256::digest(&proven));
    mysql.execute(
        "UPDATE kinds SET name=?,is_active=1,json=JSON_REMOVE(json,'$.spec.loginGeneration','$.spec.authorization_attempt_id') WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",
        (background.as_str(), OWNER, proven.as_str()),
    ).await?;
    let unchanged = api
        .call(
            token,
            "plugin.auth.transfer.stage",
            json!({"migration_id":background,"account_id":"account","credential":raw.to_string()}),
            409,
        )
        .await;
    assert_eq!(
        unchanged["detail"], "plugin_auth_source_unchanged",
        "background exports must retain the unchanged-source fence"
    );
    Ok(())
}

async fn verify_socket_definition_upgrade(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    let mysql = &socket.state.mysql;
    let slug = "socket-definition-upgrade";
    let id = seed(
        mysql,
        slug,
        json!({"protocolVersion":1,"credentialType":"bearer","adapter":"auth.py"}),
    )
    .await?;
    let raw = json!({"token":"same-local-token"});
    socket.login(id, slug, None).await;
    let initial = socket.intent(id, slug).await;
    let first = socket.enroll(&initial, &raw, false, None).await;
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.components.connectors[0].accountAuth.adapter','updated-auth.py') WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND id=?",(OWNER,id)).await?;
    socket.login(id, slug, None).await;
    let updated = socket.intent(id, slug).await;
    let replacement = socket.enroll(&updated, &raw, false, None).await;
    assert_eq!(replacement["id"], first["id"]);
    let current = connection_document(mysql, first["id"].as_str().unwrap()).await?;
    assert_eq!(
        current["spec"]["authDefinition"]["adapter"],
        "updated-auth.py"
    );
    let business = socket
        .call(
            EXECUTE,
            json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"}),
            None,
        )
        .await;
    assert_eq!(
        serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?,
        raw
    );
    Ok(())
}

async fn verify_socket_legacy_expiry(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    let mysql = &socket.state.mysql;
    let slug = "legacy-socket-expiry";
    let id = seed(mysql,slug,json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
    let raw = json!({"access_token":"legacy-access","refresh_token":"legacy-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    socket.login(id, slug, None).await;
    let migration = socket.intent(id, slug).await;
    let connection = socket.enroll(&migration, &raw, false, None).await;
    for (expiry, nullable, state) in [
        (raw["expires_at"].as_i64().unwrap(), false, "ready"),
        (1, false, "refresh_required"),
        (1, true, "refresh_required"),
    ] {
        let mut legacy = raw.clone();
        legacy["expires_at"] = json!(expiry);
        let before =
            legacy_expiry_document(mysql, connection["id"].as_str().unwrap(), &legacy, nullable)
                .await?;
        let status = socket.call(LOCAL_LIFECYCLE,json!({"installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"action":"status"}),None).await;
        assert_eq!(status["managedState"], state);
        assert_eq!(status["credential_expires_at"], expiry);
        assert_eq!(
            connection_document(mysql, connection["id"].as_str().unwrap()).await?,
            before,
            "Socket status must keep legacy credentials and revisions intact"
        );
    }
    Ok(())
}

async fn connection_document(
    mysql: &brz_mysql::MysqlService,
    connection: &str,
) -> anyhow::Result<Value> {
    #[derive(brz_mysql::FromMysqlRow)]
    struct Document {
        json: Value,
    }
    Ok(mysql.fetch_one::<_,_,Document>("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection)).await?.json)
}

async fn legacy_expiry_document(
    mysql: &brz_mysql::MysqlService,
    connection: &str,
    raw: &Value,
    nullable: bool,
) -> anyhow::Result<Value> {
    let mut document = connection_document(mysql, connection).await?;
    let spec = &mut document["spec"];
    spec.as_object_mut().unwrap().remove("credentialExpiresAt");
    if nullable {
        spec["credentialExpiresAt"] = Value::Null;
    }
    spec["credential"] =
        credentials::encrypt(&raw.to_string(), &credentials::context(OWNER, spec))?;
    mysql.execute("UPDATE kinds SET json=? WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(document.clone(),OWNER,connection)).await?;
    Ok(document)
}

async fn verify_targets(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    let id = seed(
        &socket.state.mysql,
        "socket-targets",
        json!({"protocolVersion":1,"credentialType":"password","adapter":"auth.py"}),
    )
    .await?;
    let target = json!({"installed_plugin_id":id,"connector_slug":"socket-targets"});
    let proof = "e".repeat(64);
    for account in ["account", "second"] {
        let mut login = target.clone();
        login["action"] = json!("login");
        login["account_id"] = json!(account);
        if account == "second" {
            login["authorization_attempt_id"] = json!(proof);
        }
        socket.call(LOCAL_LIFECYCLE, login, None).await;
        let intent = socket.intent(id, "socket-targets").await;
        let wrong = json!({"migration_id":intent,"account_id":"wrong","credential":"{\"token\":\"wrong\"}"});
        socket
            .call(ENROLL, wrong, Some("plugin_auth_account_mismatch"))
            .await;
        socket.call(ENROLL, json!({"migration_id":intent,"account_id":account,"credential":"{\"username\":\"fixture\",\"password\":\"fixture-password\"}"}), None).await;
    }
    let mut older = target.clone();
    older["action"] = json!("login");
    older["account_id"] = json!("second");
    older["authorization_attempt_id"] = json!(proof);
    let mut newer = older.clone();
    newer["authorization_attempt_id"] = json!("d".repeat(64));
    socket.call(LOCAL_LIFECYCLE, newer.clone(), None).await;
    socket.call(LOCAL_LIFECYCLE, newer, None).await;
    socket
        .call(
            LOCAL_LIFECYCLE,
            older,
            Some("plugin_auth_migration_expired"),
        )
        .await;
    let mut logout = target.clone();
    logout["action"] = json!("logout");
    logout["account_id"] = json!("account");
    socket.call(LOCAL_LIFECYCLE, logout, None).await;
    for account in ["account", "second"] {
        let mut request = target.clone();
        request["account_id"] = json!(account);
        socket
            .call(EXECUTE, request, Some("plugin_auth_device_not_granted"))
            .await;
    }
    let mut late = target.clone();
    late["action"] = json!("login");
    late["account_id"] = json!("second");
    late["authorization_attempt_id"] = json!(proof);
    socket
        .call(LOCAL_LIFECYCLE, late, Some("plugin_auth_migration_expired"))
        .await;
    let automatic = socket
        .call(AUTOMATIC, json!({"installed_plugin_ids":[id]}), None)
        .await;
    assert_eq!(automatic["migrations"], json!([]));
    Ok(())
}

async fn verify_refresh_queue_failure(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    let mysql = &socket.state.mysql;
    for succeeded in [true, false] {
        let slug = if succeeded {
            "socket-cleanup-fault"
        } else {
            "socket-enqueue-fault"
        };
        let id = seed(mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
        socket.login(id, slug, None).await;
        let intent = socket.intent(id, slug).await;
        let connection = socket
            .enroll(
                &intent,
                &json!({"access_token":"expired","refresh_token":"old","expires_at":1}),
                false,
                None,
            )
            .await;
        let target = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
        if succeeded {
            socket.call(RECOVERY, json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"account_id":"account"}), None).await;
        }
        let lease = socket.call(OAUTH_BEGIN, target.clone(), None).await;
        let event = if succeeded { "DELETE" } else { "INSERT" };
        let row = if succeeded { "OLD" } else { "NEW" };
        mysql.execute(format!("CREATE TRIGGER socket_recovery_fault BEFORE {event} ON kinds FOR EACH ROW BEGIN IF {row}.user_id={OWNER} AND {row}.kind='ConnectorRecoveryPending' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic socket queue failure'; END IF; END"), ()).await?;
        let mut finish = json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":succeeded,"attempted":true});
        if succeeded {
            finish["account_id"] = json!("account");
            finish["credential"] = json!(json!({"access_token":"rotated","refresh_token":"new","expires_at":chrono::Utc::now().timestamp()+600}).to_string());
        }
        let committed = socket.call(OAUTH_FINISH, finish.clone(), None).await;
        assert_eq!(
            committed["state"],
            if succeeded { "finished" } else { "uncertain" }
        );
        mysql
            .execute("DROP TRIGGER socket_recovery_fault", ())
            .await?;
        if succeeded {
            let pending = socket
                .call(RECOVERY, json!({"action":"pending"}), None)
                .await;
            assert!(
                pending["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|request| request["connection_id"] != connection["id"]),
                "a failed queue cleanup must not advertise superseded credentials"
            );
        }
        let repaired = socket.call(OAUTH_FINISH, finish.clone(), None).await;
        assert_eq!(repaired["replayed"], true);
        if succeeded {
            #[derive(brz_mysql::FromMysqlRow)]
            struct QueueCount {
                n: i64,
            }
            let remaining: QueueCount = mysql.fetch_one("SELECT COUNT(*) AS n FROM kinds WHERE user_id=? AND kind='ConnectorRecoveryPending' AND namespace='plugin-auth' AND JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.connection_id'))=?",(OWNER,connection["id"].as_str().unwrap())).await?;
            assert_eq!(
                remaining.n, 0,
                "replayed finish must remove the retired queue"
            );
            let next = socket.call(RECOVERY, json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"account_id":"account","credential_generation":2}), None).await;
            assert_eq!(next["state"], "pending");
            socket.call(OAUTH_FINISH, finish, None).await;
            let duplicate = mysql.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) SELECT user_id,kind,name,namespace,json,is_active,NOW(),NOW() FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=? LIMIT 1", (OWNER,connection["id"].as_str().unwrap())).await?.last_insert_id;
            let pending = socket
                .call(RECOVERY, json!({"action":"pending"}), None)
                .await;
            mysql
                .execute(
                    "DELETE FROM kinds WHERE id=? AND user_id=?",
                    (duplicate, OWNER),
                )
                .await?;
            assert_eq!(
                pending["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|request| request["request_id"] == next["request_id"])
                    .count(),
                1,
                "a duplicate connection must not multiply a queue page"
            );
            assert!(
                pending["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|request| request["request_id"] == next["request_id"]),
                "an old refresh receipt removed newer recovery"
            );
            let business = socket.call(EXECUTE, target, None).await;
            assert_eq!(
                serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
                "rotated"
            );
        } else {
            assert_eq!(repaired["recovery"]["state"], "pending");
            let ticket = &repaired["recovery"];
            let pending = socket
                .call(RECOVERY, json!({"action":"pending"}), None)
                .await;
            assert!(
                pending["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|request| {
                        request["request_id"] == ticket["request_id"]
                            && request["connection_id"] == connection["id"]
                    })
            );
            mysql
                .execute("UPDATE users SET is_active=0 WHERE id=?", (OWNER,))
                .await?;
            socket.call(RECOVERY, json!({"action":"claim","connection_id":connection["id"],"request_id":ticket["request_id"]}), Some("plugin_auth_owner_unavailable")).await;
            mysql
                .execute("UPDATE users SET is_active=1 WHERE id=?", (OWNER,))
                .await?;
            let claim = socket.call(RECOVERY, json!({"action":"claim","connection_id":connection["id"],"request_id":ticket["request_id"]}), None).await;
            assert_eq!(claim["owns_claim"], true);
            socket.call(RECOVERY, json!({"action":"finish","connection_id":connection["id"],"request_id":ticket["request_id"],"claim_id":claim["claim_id"],"state":"unavailable","reason":"plugin_auth_invalid_package"}), None).await;
            let retry = socket.call(RECOVERY, json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"account_id":"account","connection_id":connection["id"]}), None).await;
            assert_eq!(retry["state"], "pending");
            assert_eq!(retry["request_id"], ticket["request_id"]);
        }
    }
    Ok(())
}

async fn verify_old_transfer(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    for proven in [false, true] {
        let slug = if proven {
            "socket-proof-transfer"
        } else {
            "socket-old-transfer"
        };
        let id = seed(&socket.state.mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","exportMode":"exclusive","oauth2":["refresh"]})).await?;
        let original = "a".repeat(64);
        socket
            .login(id, slug, proven.then_some(original.as_str()))
            .await;
        let intent = socket.intent(id, slug).await;
        socket.call(TRANSFER_STAGE, json!({"migration_id":intent,"account_id":"account","credential":"{\"access_token\":\"escrow\",\"refresh_token\":\"escrow-refresh\"}"}), None).await;
        socket.login(id, slug, Some(&"f".repeat(64))).await;
        socket
            .call(TRANSFER_FINISH, json!({"migration_id":intent}), None)
            .await;
        let next = socket.intent(id, slug).await;
        assert_ne!(
            next, intent,
            "old transfer must not consume the newer login generation"
        );
        #[derive(brz_mysql::FromMysqlRow)]
        struct Document {
            json: Value,
        }
        let row: Document = socket.state.mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?", (OWNER,next)).await?;
        assert_eq!(row.json["spec"]["local_login"], true);
        assert_eq!(row.json["spec"]["authorization_attempt_id"], "f".repeat(64));
        // Legacy clients can reconnect after an adapter-only update without attesting a new grant.
        socket.state.mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.components.connectors[0].accountAuth.adapter','updated-auth.py') WHERE user_id=? AND id=?",(OWNER,id)).await?;
        socket.login(id, slug, None).await;
        let legacy = socket.intent(id, slug).await;
        socket.call(TRANSFER_STAGE, json!({"migration_id":legacy,"account_id":"account","credential":"{\"access_token\":\"legacy-new\",\"refresh_token\":\"legacy-new-refresh\"}"}), None).await;
        socket
            .call(TRANSFER_FINISH, json!({"migration_id":legacy}), None)
            .await;
    }
    Ok(())
}
