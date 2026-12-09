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
    verify_refresh_queue_failure(socket).await?;
    verify_old_transfer(socket).await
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
