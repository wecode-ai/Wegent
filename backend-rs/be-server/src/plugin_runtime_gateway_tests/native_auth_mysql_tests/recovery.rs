//! Recovery and legacy-writer interoperability use the real HTTP/MySQL boundary.
use super::*;
mod builtin_sync;
mod regressions;
mod unstaged;

/// The history worker can run where the executor socket is not locally owned.
#[tokio::test]
#[ignore = "requires disposable MySQL and Redis"]
async fn deferred_builtin_sync_cross_process_ack() -> anyhow::Result<()> {
    builtin_sync::verify().await
}

pub(super) async fn login(api: &Api, token: &str, id: i64, slug: &str) {
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({
            "installed_plugin_id":id,"connector_slug":slug,"action":"login",
            "authorization_attempt_id":format!("{:x}",Sha256::digest(crate::wework_auth_tokens::uuid4_hex().unwrap().as_bytes()))
        }),
        200,
    )
    .await;
}

pub(super) async fn verify_refresh_queue_failures(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    for succeeded in [true, false] {
        let slug = if succeeded {
            "refresh-cleanup-fault"
        } else {
            "refresh-enqueue-fault"
        };
        let id = seed(mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
        let connection = enroll(
            api,
            token,
            id,
            slug,
            json!({"access_token":"expired","refresh_token":"old-refresh","expires_at":1}),
        )
        .await;
        let target = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
        if succeeded {
            api.call(token, "plugin.auth.recovery", json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"account_id":"account"}), 200).await;
        }
        let lease = api
            .call(token, "plugin.auth.oauth.begin", target.clone(), 200)
            .await;
        let event = if succeeded { "DELETE" } else { "INSERT" };
        let row = if succeeded { "OLD" } else { "NEW" };
        mysql.execute(format!("CREATE TRIGGER auth_recovery_queue_fault BEFORE {event} ON kinds FOR EACH ROW BEGIN IF {row}.user_id={OWNER} AND {row}.kind='ConnectorRecoveryPending' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic recovery queue failure'; END IF; END"), ()).await?;
        let mut finish = json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":succeeded,"attempted":true});
        if succeeded {
            finish["account_id"] = json!("account");
            finish["credential"] = json!(json!({"access_token":"rotated-access","refresh_token":"rotated-refresh","expires_at":chrono::Utc::now().timestamp()+600}).to_string());
        }
        let committed = api
            .call(token, "plugin.auth.oauth.finish", finish.clone(), 200)
            .await;
        assert_eq!(
            committed["state"],
            if succeeded { "finished" } else { "uncertain" }
        );
        #[derive(brz_mysql::FromMysqlRow)]
        struct Document {
            json: Value,
        }
        let before: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER,connection["id"].as_str().unwrap())).await?;
        assert_eq!(
            before.json["spec"]["oauthRefresh"]["state"],
            committed["state"]
        );
        if succeeded {
            let business = api.call(token, "plugin.auth.execute", target, 200).await;
            assert_eq!(
                serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
                "rotated-access"
            );
        } else {
            assert!(before.json["spec"]["authRecovery"]["request_id"].is_null());
        }
        mysql
            .execute("DROP TRIGGER auth_recovery_queue_fault", ())
            .await?;
        let repaired = api
            .call(token, "plugin.auth.oauth.finish", finish, 200)
            .await;
        assert_eq!(repaired["state"], committed["state"]);
        if !succeeded {
            assert_eq!(repaired["recovery"]["state"], "pending");
            assert!(repaired["recovery"]["request_id"].is_string());
        }
        let after: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER,connection["id"].as_str().unwrap())).await?;
        assert_eq!(
            after.json["spec"]["credentialGeneration"],
            before.json["spec"]["credentialGeneration"]
        );
        if succeeded {
            assert!(after.json["spec"]["authRecovery"]["queue_name"].is_null());
        }
    }
    Ok(())
}

pub(super) async fn verify_native_account_selection_and_connector_logout(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "native-account-selection";
    let id = seed(mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
    enroll(api, token, id, slug, json!({"access_token":"first-account","refresh_token":"first-refresh","expires_at":chrono::Utc::now().timestamp()+600})).await;
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"}),
        200,
    )
    .await;
    let unscoped = intent(api, token, id, slug).await;
    api.call(token, "plugin.auth.enroll", json!({"migration_id":unscoped,"account_id":"second-account","credential":json!({"access_token":"second-access","refresh_token":"second-refresh","expires_at":chrono::Utc::now().timestamp()+600}).to_string()}), 200).await;
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.components.connectors[0].accountAuth.adapter','updated-auth.py') WHERE user_id=? AND id=?",(OWNER,id)).await?;
    api.call(token, "plugin.auth.local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account"}), 200).await;
    let legacy = intent(api, token, id, slug).await;
    api.call(token, "plugin.auth.enroll", json!({"migration_id":legacy,"account_id":"account","credential":json!({"access_token":"legacy-reconnect","refresh_token":"legacy-reconnect-refresh","expires_at":chrono::Utc::now().timestamp()+600}).to_string()}), 200).await;

    api.call(token, "plugin.auth.local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account"}), 200).await;
    let scoped = intent(api, token, id, slug).await;
    let refused = api.call(token, "plugin.auth.enroll", json!({"migration_id":scoped,"account_id":"second-account","credential":json!({"access_token":"wrong-target","refresh_token":"second-refresh","expires_at":chrono::Utc::now().timestamp()+600}).to_string()}), 409).await;
    assert_eq!(refused["detail"], "plugin_auth_account_mismatch");
    api.call(token, "plugin.auth.local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"logout","account_id":"account"}), 200).await;
    for account in ["account", "second-account"] {
        let denied = api
            .call(
                token,
                "plugin.auth.execute",
                json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":account}),
                409,
            )
            .await;
        assert_eq!(denied["detail"], "plugin_auth_device_not_granted");
    }
    let attempt = "e".repeat(64);
    let proof = json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account","authorization_attempt_id":attempt});
    api.call(token, "plugin.auth.local_lifecycle", proof.clone(), 200)
        .await;
    api.call(token, "plugin.auth.local_lifecycle", proof.clone(), 200)
        .await;
    let mut newer = proof.clone();
    newer["authorization_attempt_id"] = json!("d".repeat(64));
    api.call(token, "plugin.auth.local_lifecycle", newer.clone(), 200)
        .await;
    let stale = api
        .call(token, "plugin.auth.local_lifecycle", proof.clone(), 409)
        .await;
    assert_eq!(stale["detail"], "plugin_auth_migration_expired");
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({"installed_plugin_id":id,"connector_slug":slug,"action":"logout"}),
        200,
    )
    .await;
    let late_newer = api
        .call(token, "plugin.auth.local_lifecycle", newer, 409)
        .await;
    assert_eq!(late_newer["detail"], "plugin_auth_migration_expired");
    let late = api
        .call(token, "plugin.auth.local_lifecycle", proof, 409)
        .await;
    assert_eq!(late["detail"], "plugin_auth_migration_expired");
    assert_eq!(
        api.call(
            token,
            "plugin.auth.local_lifecycle",
            json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status"}),
            200
        )
        .await["managedState"],
        "disabled"
    );
    Ok(())
}

pub(super) async fn verify_refresh_relogin(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    for (uncertain, same_source) in [(false, false), (true, false), (true, true)] {
        let slug = if same_source {
            "same-source-relogin"
        } else if uncertain {
            "uncertain-relogin"
        } else {
            "abandoned-relogin"
        };
        let id = seed(mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
        let fresh = json!({"access_token":"fresh-login","refresh_token":"new-login-refresh","expires_at":chrono::Utc::now().timestamp()+600});
        let connection = enroll(
            api,
            token,
            id,
            slug,
            if same_source {
                fresh.clone()
            } else {
                json!({"access_token":"expired","refresh_token":"possibly-consumed","expires_at":1})
            },
        )
        .await;
        if same_source {
            // Keep the source observation, while the central token has expired.
            // Explicit login with that source must still clear an uncertain lease.
            #[derive(brz_mysql::FromMysqlRow)]
            struct Document {
                json: Value,
            }
            let row: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER,connection["id"].as_str().unwrap())).await?;
            let mut document = row.json;
            document["spec"]["credential"] = credentials::encrypt(&json!({"access_token":"expired-central","refresh_token":"possibly-consumed","expires_at":1}).to_string(), &credentials::context(OWNER, &document["spec"]))?;
            mysql.execute("UPDATE kinds SET json=? WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (document,OWNER,connection["id"].as_str().unwrap())).await?;
        }
        let execution =
            json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
        let lease = api
            .call(token, "plugin.auth.oauth.begin", execution.clone(), 200)
            .await;
        assert!(lease.get("code").is_none());
        let automatic = intent(api, token, id, slug).await;
        let enrollment = |migration: &str| json!({"migration_id":migration,"account_id":"account","credential":fresh.to_string()});
        let denied = api
            .call(token, "plugin.auth.enroll", enrollment(&automatic), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_refresh_in_progress");
        if uncertain {
            let finished = api.call(token, "plugin.auth.oauth.finish", json!({"connection_id":lease["connection_id"],"operation_id":lease["operation_id"],"succeeded":false,"attempted":true}), 200).await;
            assert_eq!(finished["state"], "uncertain");
            assert_eq!(finished["code"], "connector_auth_required");
            let denied = api
                .call(token, "plugin.auth.enroll", enrollment(&automatic), 409)
                .await;
            assert_eq!(denied["detail"], "plugin_auth_reconnect_required");
            assert!(denied.get("code").is_none());
        } else {
            // Even explicit login cannot replace a live refresh lease.
            login(api, token, id, slug).await;
            let pending = intent(api, token, id, slug).await;
            let denied = api
                .call(token, "plugin.auth.enroll", enrollment(&pending), 409)
                .await;
            assert_eq!(denied["detail"], "plugin_auth_refresh_in_progress");
            // Advance only this fixture's lease, without waiting or retrying it.
            mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.oauthRefresh.expiresAt',1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
        }
        let denied = api
            .call(token, "plugin.auth.oauth.begin", execution.clone(), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_reconnect_required");
        assert_eq!(denied["code"], "connector_auth_required");
        // Failure atomically creates a source-addressed ticket, even if the
        // caller exits before its supplemental recovery request is sent.
        let pending = api
            .call(
                token,
                "plugin.auth.recovery",
                json!({"action":"pending"}),
                200,
            )
            .await;
        let ticket = pending["requests"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["connection_id"] == connection["id"])
            .expect("durable failure ticket")
            .clone();
        let other = native(OWNER, USER, "another-recovery-source");
        let recovering = api
            .call(
                &other,
                "plugin.auth.local_lifecycle",
                json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status"}),
                200,
            )
            .await;
        assert_eq!(recovering["managedState"], "recovering");
        assert_eq!(recovering["probeOutcome"], "confirmed");
        assert!(recovering.get("account_id").is_none());
        assert!(recovering.get("connection_id").is_none());
        // A source can remain offline beyond the short work window without
        // losing its logical request; its later claim renews only that ticket.
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.authRecovery.expires_at',1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.expires_at',1) WHERE user_id=? AND kind='ConnectorRecoveryPending' AND namespace='plugin-auth' AND JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.request_id'))=?",(OWNER,ticket["request_id"].as_str().unwrap())).await?;
        let waiting = api.call(token,"plugin.auth.local_lifecycle",json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status","connection_id":connection["id"]}),200).await;
        assert_eq!(waiting["managedState"], "waiting_source");
        let ungranted = api
            .call(
                &other,
                "plugin.auth.local_lifecycle",
                json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status"}),
                200,
            )
            .await;
        assert_eq!(ungranted["status"], "waiting_source");
        assert_eq!(ungranted["managedState"], "waiting_source");
        assert_eq!(ungranted["probeOutcome"], "confirmed");
        assert_eq!(ungranted["reasonCode"], "plugin_auth_source_unavailable");
        assert!(ungranted.get("account_id").is_none());
        assert!(ungranted.get("connection_id").is_none());
        assert_eq!(ticket["state"], "pending");
        assert!(ticket.get("credential").is_none());
        let revision = installed_write_revision(mysql, id).await?;
        let joined = api.call(token,"plugin.auth.recovery",json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"account_id":"account","connection_id":connection["id"],"credential_generation":ticket["credential_generation"]}),200).await;
        assert_eq!(joined["request_id"], ticket["request_id"]);
        assert_eq!(installed_write_revision(mysql, id).await?, revision);
        let foreign = api
            .call(
                &other,
                "plugin.auth.recovery",
                json!({"action":"pending"}),
                200,
            )
            .await;
        assert_eq!(foreign["requests"], json!([]));
        let claim = json!({"action":"claim","connection_id":connection["id"],"request_id":ticket["request_id"]});
        let denied = api
            .call(&other, "plugin.auth.recovery", claim.clone(), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_recovery_mismatch");
        let (left, right) = tokio::join!(
            api.request(
                token,
                "plugin.auth.recovery",
                claim.clone(),
                ResultProtocol::BusinessV2
            ),
            api.request(
                token,
                "plugin.auth.recovery",
                claim,
                ResultProtocol::BusinessV2
            )
        );
        let mut owned = None;
        for response in [left, right] {
            assert_eq!(response.status().as_u16(), 200);
            let body: Value = response.json().await?;
            if body["success"] == false {
                assert_eq!(
                    body,
                    json!({"success":false,"error":"plugin_write_busy","retryable":true})
                );
            } else if body["owns_claim"] == true {
                assert!(
                    owned.replace(body).is_none(),
                    "only one source actor owns the claim"
                );
            } else {
                assert_eq!(body["owns_claim"], false);
                assert!(body.get("package").is_none());
            }
        }
        let owned = owned.expect("one winning claim");
        assert!(owned["expires_at"].as_i64().unwrap() > chrono::Utc::now().timestamp());
        assert!(owned["package"].is_object());
        assert!(owned["migration_id"].is_string());
        let migration = owned["migration_id"].as_str().unwrap();
        let wrong = api.call(token,"plugin.auth.enroll",json!({"migration_id":migration,"account_id":"other-account","credential":fresh.to_string()}),409).await;
        assert_eq!(wrong["detail"], "plugin_auth_account_mismatch");
        let finish = json!({"action":"finish","connection_id":connection["id"],"request_id":ticket["request_id"],"claim_id":owned["claim_id"],"state":"completed","reason":null});
        let premature = api
            .call(token, "plugin.auth.recovery", finish.clone(), 409)
            .await;
        assert_eq!(premature["detail"], "plugin_auth_recovery_not_completed");
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.authRecovery.claim_expires_at',1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
        let mut expired = finish.clone();
        expired["state"] = json!("needs_auth");
        let denied = api
            .call(token, "plugin.auth.recovery", expired.clone(), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_recovery_mismatch");
        let still_pending = api
            .call(
                token,
                "plugin.auth.recovery",
                json!({"action":"pending"}),
                200,
            )
            .await;
        assert!(
            still_pending["requests"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["request_id"] == ticket["request_id"])
        );
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.authRecovery.claim_expires_at',?,'$.spec.revision',CAST(JSON_EXTRACT(json,'$.spec.revision') AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(chrono::Utc::now().timestamp()+90,OWNER,connection["id"].as_str().unwrap())).await?;
        let denied = api
            .call(token, "plugin.auth.recovery", expired.clone(), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_recovery_mismatch");

        api.call(token,"plugin.auth.local_lifecycle",json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account","connection_id":connection["id"]}),200).await;
        let ordinary = intent(api, token, id, slug).await;
        let denied = api
            .call(token, "plugin.auth.enroll", enrollment(&ordinary), 409)
            .await;
        assert_eq!(
            denied["detail"], "plugin_auth_reconnect_required",
            "ordinary local login is not proof of a fresh OAuth grant"
        );
        login(api, token, id, slug).await;
        let pending = intent(api, token, id, slug).await;
        api.call(token, "plugin.auth.enroll", enrollment(&pending), 200)
            .await;
        let stale = api
            .call(token, "plugin.auth.enroll", enrollment(migration), 409)
            .await;
        assert!(matches!(
            stale["detail"].as_str(),
            Some("plugin_auth_recovery_mismatch" | "plugin_auth_migration_expired")
        ));
        let completed = api.call(token, "plugin.auth.recovery", finish, 200).await;
        assert_eq!(completed["state"], "completed");
        let replayed = api.call(token, "plugin.auth.recovery", expired, 200).await;
        assert_eq!(replayed["state"], "completed");
        let pending = api
            .call(
                token,
                "plugin.auth.recovery",
                json!({"action":"pending"}),
                200,
            )
            .await;
        assert!(
            !pending["requests"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["connection_id"] == connection["id"])
        );
        // A delayed success from the abandoned owner cannot overwrite login.
        let late = api.call(token, "plugin.auth.oauth.finish", json!({"connection_id":lease["connection_id"],"operation_id":lease["operation_id"],"succeeded":true,"account_id":"account","credential":json!({"access_token":"late-refresh","refresh_token":"late-refresh-token","expires_at":chrono::Utc::now().timestamp()+600}).to_string()}), 409).await;
        assert_eq!(late["detail"], "plugin_auth_operation_mismatch");
        let current = api
            .call(token, "plugin.auth.execute", execution.clone(), 200)
            .await;
        assert_eq!(current["connection_id"], connection["id"]);
        assert!(
            current["credential_generation"].as_i64().unwrap()
                > ticket["credential_generation"].as_i64().unwrap()
        );
        let obsolete = api.call(token,"plugin.auth.recovery",json!({"action":"request","installed_plugin_id":id,"connector_slug":slug,"account_id":"account","connection_id":current["connection_id"],"credential_generation":ticket["credential_generation"]}),200).await;
        assert_eq!(
            obsolete["state"], "completed",
            "late failure from an older credential cannot start recovery for the new grant"
        );
        assert_eq!(
            serde_json::from_str::<Value>(current["credential"].as_str().unwrap())?["access_token"],
            "fresh-login"
        );
        assert_eq!(
            api.call(token, "plugin.auth.oauth.begin", execution, 200)
                .await["state"],
            "ready"
        );
    }
    Ok(())
}

async fn legacy_policy_write(
    app: &wegent_plugin_runtime::PluginState,
    source: &str,
    slug: &str,
    login: bool,
) -> anyhow::Result<()> {
    let lease = wegent_plugin_runtime::test_support::write_coordination::PluginWriteLease::acquire(
        app.redis.as_ref(),
        OWNER,
    )
    .await?;
    let binding = wegent_plugin_runtime::test_support::DeviceBinding {
        logical_device_id: "legacy-device".into(),
        document: json!({"deviceRowId":7,"runtimeDeviceId":"legacy-device","runtimeInstanceId":"legacy-instance"}),
    };
    let result = app
        .mysql
        .with_transaction(async |tx| {
            wegent_plugin_runtime::test_support::set_policy(
                tx,
                &lease,
                OWNER,
                source,
                slug,
                login.then_some(&binding),
            )
            .await
            .map_err(credentials::failure)
        })
        .await;
    lease.release().await;
    result?;
    Ok(())
}

pub(super) async fn verify_interleaved_logins(
    api: &Api,
    token: &str,
    app: &wegent_plugin_runtime::PluginState,
) -> anyhow::Result<()> {
    let slug = "interleaved-login";
    let id = seed(
        &app.mysql,
        slug,
        json!({"protocolVersion":1,"credentialType":"bearer","adapter":"auth.py"}),
    )
    .await?;
    #[derive(brz_mysql::FromMysqlRow)]
    struct Document {
        json: Value,
    }
    let row: Document = app.mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='InstalledPlugin' AND namespace='default' AND id=?",(OWNER,id)).await?;
    let source = credentials::source(&row.json["spec"]);
    login(api, token, id, slug).await;
    let native = intent(api, token, id, slug).await;
    legacy_policy_write(app, &source, slug, true).await?;
    let response = api.call(token, "plugin.auth.enroll", json!({"migration_id":native,"account_id":"account","credential":"{\"token\":\"interleaved\"}"}), 200).await;
    assert!(response["connection"]["id"].is_string());
    login(api, token, id, slug).await;
    let obsolete = intent(api, token, id, slug).await;
    legacy_policy_write(app, &source, slug, false).await?;
    legacy_policy_write(app, &source, slug, true).await?;
    let denied = api.call(token, "plugin.auth.enroll", json!({"migration_id":obsolete,"account_id":"account","credential":"{\"token\":\"obsolete\"}"}), 409).await;
    assert_eq!(denied["detail"], "plugin_auth_migration_expired");
    login(api, token, id, slug).await;
    enroll(api, token, id, slug, json!({"token":"new-login"})).await;
    Ok(())
}

/// Exercise the released v1 request shape without the 0.5.2 authorization proof.
pub(super) async fn verify_legacy_native_reconnect(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "legacy-native-oauth";
    // The preceding escrow contract intentionally leaves automation disabled.
    // Establish this scenario's own prerequisite without changing that contract.
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',true,'$.spec.revision',CAST(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')),'0') AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorAuthPolicy' AND namespace='plugin-auth' AND name='account'",(OWNER,)).await?;
    let id = seed(mysql, slug, json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"]})).await?;
    let raw = json!({"access_token":"legacy-native","refresh_token":"legacy-native-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let connection = enroll(api, token, id, slug, raw.clone()).await;
    mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.credentialExpiresAt') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
    let target = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({"installed_plugin_id":id,"connector_slug":slug,"action":"logout"}),
        200,
    )
    .await;
    let automatic = api
        .call(
            token,
            "plugin.auth.automatic",
            json!({"installed_plugin_ids":[id]}),
            200,
        )
        .await;
    assert_eq!(automatic["migrations"], json!([]));
    let disabled = api.call(token,"plugin.auth.local_lifecycle",json!({"installed_plugin_id":id,"connector_slug":slug,"connection_id":connection["id"],"action":"status"}),200).await;
    assert_eq!(
        disabled["managedState"], "disabled",
        "legacy logged-out credentials must not be decrypted to determine status"
    );
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"}),
        200,
    )
    .await;
    let reconnected = enroll(api, token, id, slug, raw).await;
    assert_eq!(reconnected["id"], connection["id"]);
    api.call(token, "plugin.auth.execute", target, 200).await;
    Box::pin(regressions::verify_native_connection_regressions(
        api, token, mysql,
    ))
    .await?;
    Ok(())
}

struct SocketAuth<'a> {
    state: &'a PluginState,
    route: String,
}

impl SocketAuth<'_> {
    async fn exchange(&self, operation: &str, data: &Value) -> Value {
        use wegent_plugin_runtime::plugin_account_auth::{SocketIdentity, exchange};
        // Keep the broker's large dispatch future off the shared test's stack.
        Box::pin(exchange(
            &self.state.mysql,
            self.state.redis.as_ref(),
            SocketIdentity {
                user_id: OWNER,
                device_id: Some(&self.route),
                runtime_instance_id: Some("legacy-auth-instance"),
            },
            "legacy-auth-socket",
            operation,
            data,
        ))
        .await
    }

    async fn call(&self, operation: &str, data: Value, error: Option<&str>) -> Value {
        let result = self.exchange(operation, &data).await;
        if let Some(error) = error {
            let mut expected = json!({"success":false,"error":error});
            if operation == wegent_plugin_runtime::plugin_account_auth::EXECUTE
                && matches!(
                    error,
                    "plugin_auth_device_not_granted" | "plugin_auth_reconnect_required"
                )
            {
                expected["code"] = json!("connector_auth_required");
            }
            assert_eq!(result, expected, "{operation}");
        } else {
            assert_eq!(result["success"], true, "{operation}: {result}");
        }
        result
    }

    async fn login(&self, id: i64, slug: &str, proof: Option<&str>) {
        use wegent_plugin_runtime::plugin_account_auth::LOCAL_LIFECYCLE;
        let mut data = json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login"});
        if let Some(proof) = proof {
            data["authorization_attempt_id"] = json!(proof);
            data["account_id"] = json!("account");
        }
        self.call(LOCAL_LIFECYCLE, data, None).await;
    }

    async fn intent(&self, id: i64, slug: &str) -> String {
        use wegent_plugin_runtime::plugin_account_auth::AUTOMATIC;
        let result = self.call(AUTOMATIC, json!({"installed_plugin_ids":[id],"targets":[{"installed_plugin_id":id,"connector_slug":slug}]}), None).await;
        assert_eq!(
            result["migrations"].as_array().unwrap().len(),
            1,
            "{result}"
        );
        result["migrations"][0]["id"]
            .as_str()
            .expect("one intent")
            .into()
    }

    async fn enroll(
        &self,
        migration: &str,
        raw: &Value,
        exclusive: bool,
        error: Option<&str>,
    ) -> Value {
        use wegent_plugin_runtime::plugin_account_auth::{ENROLL, TRANSFER_FINISH, TRANSFER_STAGE};
        let result = self.call(if exclusive { TRANSFER_STAGE } else { ENROLL }, json!({"migration_id":migration,"account_id":"account","credential":raw.to_string()}), error).await;
        if exclusive && error.is_none() {
            self.call(TRANSFER_FINISH, json!({"migration_id":migration}), None)
                .await["connection"]
                .clone()
        } else {
            result["connection"].clone()
        }
    }
}

pub(super) async fn verify_legacy_socket_logins(state: &PluginState) -> anyhow::Result<()> {
    let mysql = &state.mysql;
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'Device','default','legacy-auth-device',?,1,NOW(),NOW())", (OWNER,json!({"spec":{"deviceType":"app","runtimeInstanceId":"legacy-auth-instance"}}))).await?;
    #[derive(brz_mysql::FromMysqlRow)]
    struct Id {
        id: i64,
    }
    let id: Id = mysql.fetch_one("SELECT id FROM kinds WHERE user_id=? AND kind='Device' AND namespace='default' AND name='legacy-auth-device'",(OWNER,)).await?;
    let socket = SocketAuth {
        state,
        route: format!("app-record-{}", id.id),
    };
    let key = format!("device:online:{OWNER}:{}", socket.route);
    let redis = state.redis.as_ref().expect("real Redis fixture");
    redis
        .set(
            &key,
            json!({"socket_id":"legacy-auth-socket","runtime_instance_id":"legacy-auth-instance"})
                .to_string(),
        )
        .await?;
    for exclusive in [false, true] {
        Box::pin(verify_socket_login(&socket, exclusive)).await?;
    }
    Box::pin(regressions::verify_socket_failures_and_targets(&socket)).await?;
    redis.del(key.as_str()).await?;
    Ok(())
}

async fn verify_socket_login(socket: &SocketAuth<'_>, exclusive: bool) -> anyhow::Result<()> {
    use wegent_plugin_runtime::plugin_account_auth::{
        AUTOMATIC, EXECUTE, LOCAL_LIFECYCLE, OAUTH_BEGIN, OAUTH_FINISH, OAUTH_REVOKE_BEGIN,
        OAUTH_REVOKE_FINISH, PREPARE,
    };
    let mysql = &socket.state.mysql;
    let slug = if exclusive {
        "legacy-exclusive-oauth"
    } else {
        "legacy-shared-oauth"
    };
    let mut definition = json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh","revoke"]});
    if exclusive {
        definition["exportMode"] = json!("exclusive");
    }
    let id = seed(mysql, slug, definition).await?;
    let expired = json!({"access_token":"old-access","refresh_token":"old-refresh","expires_at":1});
    let fresh = json!({"access_token":"renewed","refresh_token":"new-refresh","expires_at":chrono::Utc::now().timestamp()+600});
    let target = json!({"installed_plugin_id":id,"connector_slug":slug,"account_id":"account"});
    socket.login(id, slug, None).await;
    let intent = socket.intent(id, slug).await;
    let connection = socket.enroll(&intent, &expired, exclusive, None).await;
    let lease = socket.call(OAUTH_BEGIN, target.clone(), None).await;
    assert_eq!(lease["state"], "claimed");
    socket.call(OAUTH_FINISH, json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":true,"account_id":"account","credential":fresh.to_string()}), None).await;
    let business = socket.call(EXECUTE, target.clone(), None).await;
    assert_eq!(
        serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
        "renewed"
    );
    assert_eq!(
        socket.call(OAUTH_BEGIN, target.clone(), None).await["state"],
        "ready"
    );

    // Old requests must still reconnect after logout; background reconciliation must not.
    let obsolete = socket.intent(id, slug).await;
    socket
        .call(
            LOCAL_LIFECYCLE,
            json!({"installed_plugin_id":id,"connector_slug":slug,"action":"logout"}),
            None,
        )
        .await;
    socket
        .call(
            EXECUTE,
            target.clone(),
            Some("plugin_auth_device_not_granted"),
        )
        .await;
    assert_eq!(
        socket
            .call(AUTOMATIC, json!({"installed_plugin_ids":[id]}), None)
            .await["migrations"],
        json!([])
    );
    let revoke = socket
        .call(
            OAUTH_REVOKE_BEGIN,
            json!({"connection_id":connection["id"]}),
            None,
        )
        .await;
    assert_eq!(revoke["state"], "claimed");
    socket.call(OAUTH_REVOKE_FINISH,json!({"connection_id":connection["id"],"operation_id":revoke["operation_id"],"succeeded":true}),None).await;
    socket.login(id, slug, None).await;
    let intent = socket.intent(id, slug).await;
    socket
        .call(
            PREPARE,
            json!({"migration_id":obsolete}),
            Some("plugin_auth_migration_expired"),
        )
        .await;
    let reconnected = socket.enroll(&intent, &fresh, exclusive, None).await;
    assert_eq!(reconnected["id"], connection["id"]);
    socket.call(EXECUTE, target.clone(), None).await;
    if !exclusive {
        let before = socket.call(EXECUTE, target.clone(), None).await;
        socket.login(id, slug, None).await;
        let ordinary = socket.intent(id, slug).await;
        socket.enroll(&ordinary, &fresh, false, None).await;
        let after = socket.call(EXECUTE, target.clone(), None).await;
        assert_eq!(
            before["credential_generation"], after["credential_generation"],
            "legacy unchanged-source login must keep its original no-replacement behavior"
        );
    }

    // Retain the source observation while expiring only the central copy. A
    // trusted new login with the same observation must replace an uncertain lease.
    #[derive(brz_mysql::FromMysqlRow)]
    struct Document {
        json: Value,
    }
    let row: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(OWNER,connection["id"].as_str().unwrap())).await?;
    let mut document = row.json;
    document["spec"]["credential"] = credentials::encrypt(
        &expired.to_string(),
        &credentials::context(OWNER, &document["spec"]),
    )?;
    mysql.execute("UPDATE kinds SET json=? WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(document,OWNER,connection["id"].as_str().unwrap())).await?;
    let lease = socket.call(OAUTH_BEGIN, target.clone(), None).await;
    socket.login(id, slug, Some(&"a".repeat(64))).await;
    let old_proof = socket.intent(id, slug).await;
    socket
        .enroll(
            &old_proof,
            &fresh,
            exclusive,
            Some("plugin_auth_refresh_in_progress"),
        )
        .await;
    let uncertain = socket.call(OAUTH_FINISH,json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":false,"attempted":true}),None).await;
    assert_eq!(uncertain["code"], "connector_auth_required");
    let refused = socket.exchange(OAUTH_BEGIN, &target).await;
    assert_eq!(refused["success"], false);
    assert_eq!(refused["error"], "plugin_auth_reconnect_required");
    assert_eq!(refused["code"], "connector_auth_required");
    socket.login(id, slug, None).await;
    let ordinary = socket.intent(id, slug).await;
    socket
        .enroll(
            &ordinary,
            &fresh,
            exclusive,
            Some("plugin_auth_reconnect_required"),
        )
        .await;
    socket
        .call(
            PREPARE,
            json!({"migration_id":old_proof}),
            Some("plugin_auth_migration_expired"),
        )
        .await;
    socket.login(id, slug, Some(&"b".repeat(64))).await;
    let proven = socket.intent(id, slug).await;
    socket.call(if exclusive { wegent_plugin_runtime::plugin_account_auth::TRANSFER_STAGE } else { wegent_plugin_runtime::plugin_account_auth::ENROLL },json!({"migration_id":proven,"account_id":"wrong-account","credential":fresh.to_string()}),Some("plugin_auth_account_mismatch")).await;
    socket.enroll(&proven, &fresh, exclusive, None).await;
    socket.call(OAUTH_FINISH,json!({"connection_id":connection["id"],"operation_id":lease["operation_id"],"succeeded":true,"account_id":"account","credential":expired.to_string()}),Some("plugin_auth_operation_mismatch")).await;
    assert_eq!(
        socket.call(OAUTH_BEGIN, target.clone(), None).await["state"],
        "ready"
    );
    let business = socket.call(EXECUTE, target.clone(), None).await;
    assert_eq!(
        serde_json::from_str::<Value>(business["credential"].as_str().unwrap())?["access_token"],
        "renewed"
    );

    // Revocation remains terminal even if the source records a later ordinary login.
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.deviceRevocations',JSON_ARRAY(?),'$.spec.deviceGrants',JSON_OBJECT()) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?",(socket.route.as_str(),OWNER,connection["id"].as_str().unwrap())).await?;
    socket.login(id, slug, None).await;
    let revoked = socket.intent(id, slug).await;
    socket
        .enroll(
            &revoked,
            &fresh,
            exclusive,
            Some("plugin_auth_connection_disabled"),
        )
        .await;
    socket
        .call(EXECUTE, target, Some("plugin_auth_device_not_granted"))
        .await;
    Ok(())
}

pub(super) async fn verify_transfer(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let id=seed(mysql,"exclusive",json!({"protocolVersion":1,"credentialType":"oauth2","exportMode":"exclusive","adapter":"auth.py","oauth2":["refresh"]})).await?;
    login(api, token, id, "exclusive").await;
    let migration = intent(api, token, id, "exclusive").await;
    let stage = json!({"migration_id":migration,"account_id":"account","credential":json!({"access_token":"only-copy","refresh_token":"only-refresh"}).to_string()});
    api.call(token, "plugin.auth.transfer.stage", stage.clone(), 200)
        .await;
    let newer_attempt = "d".repeat(64);
    api.call(token,"plugin.auth.local_lifecycle",json!({"installed_plugin_id":id,"connector_slug":"exclusive","action":"login","account_id":"account","authorization_attempt_id":newer_attempt}),200).await;
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',false) WHERE user_id=? AND kind='ConnectorAuthPolicy' AND namespace='plugin-auth' AND name='account'",(OWNER,)).await?;
    let recovery = api
        .call(
            token,
            "plugin.auth.automatic",
            json!({"installed_plugin_ids":[id],"prepare_only":true}),
            200,
        )
        .await;
    assert_eq!(
        recovery["packages"].as_array().unwrap().len(),
        1,
        "disabling automation cannot strand staged escrow"
    );
    assert_eq!(intent(api, token, id, "exclusive").await, migration);
    // A replay after a lost stage ACK cannot overwrite the only escrow copy.
    let mut replay = stage;
    replay["credential"] = json!("{\"access_token\":\"different\"}");
    api.call(token, "plugin.auth.transfer.stage", replay, 200)
        .await;
    let request =
        json!({"installed_plugin_id":id,"connector_slug":"exclusive","account_id":"account"});
    api.call(token, "plugin.auth.execute", request.clone(), 409)
        .await;
    let prepared = api
        .call(
            token,
            "plugin.auth.transfer.prepare",
            json!({"migration_id":migration}),
            200,
        )
        .await;
    assert!(
        prepared["credential"]
            .as_str()
            .unwrap()
            .contains("only-refresh")
    );
    let finish = json!({"migration_id":migration});
    let receipt =
        assert_write_receipt_replay(api, token, mysql, id, "plugin.auth.transfer.finish", finish)
            .await?;
    api.call(token, "plugin.auth.execute", request, 200).await;
    #[derive(brz_mysql::FromMysqlRow)]
    struct Pending {
        n: i64,
    }
    let pending: Pending = mysql.fetch_one("SELECT JSON_LENGTH(JSON_EXTRACT(json,'$.spec.pendingNativeLogins')) AS n FROM kinds WHERE user_id=? AND kind='ConnectorLocalAuthPolicy' AND namespace='plugin-auth' AND name=(SELECT SHA2(CONCAT(JSON_UNQUOTE(JSON_EXTRACT(c.json,'$.spec.sourceIdentity')),CHAR(10),'exclusive'),256) FROM kinds c WHERE c.user_id=? AND c.kind='ConnectorConnection' AND c.namespace='plugin-auth' AND c.name=?)", (OWNER,OWNER,receipt["connection"]["id"].as_str().unwrap())).await?;
    assert_eq!(
        pending.n, 1,
        "old escrow completion must retain the newer pending login"
    );
    let next = intent(api, token, id, "exclusive").await;
    #[derive(brz_mysql::FromMysqlRow)]
    struct IntentDocument {
        json: Value,
    }
    let next_row: IntentDocument = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorMigration' AND namespace='plugin-auth' AND name=?",(OWNER,next)).await?;
    assert_eq!(next_row.json["spec"]["expected_account_id"], "account");
    assert_eq!(
        next_row.json["spec"]["authorization_attempt_id"],
        newer_attempt
    );
    Ok(())
}
