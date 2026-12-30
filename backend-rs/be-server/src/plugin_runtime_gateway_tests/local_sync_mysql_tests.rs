//! Real HTTP/MySQL/Redis contract; invoked by the existing Backend Rust CI job.
use crate::permissions::{EntityResolver, EntityResolvers, ResolutionPurpose};
use crate::{Application, auth::AppAuthenticator, config::AuthConfig};
use brz_mysql::{FromMysqlRow, MysqlTransaction};
use brz_redis::Redis;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use wegent_plugin_runtime::test_support::{completion, local_sync_enabled};

use anyhow::Context as _;

#[path = "local_sync_completion_mysql_tests.rs"]
mod completion_tests;

struct TestDepartment(brz_mysql::MysqlService, Arc<tokio::sync::Barrier>);

#[async_trait::async_trait]
impl EntityResolver<brz_redis::RedisService> for TestDepartment {
    async fn revocation_membership(
        &self,
        _: Option<&brz_redis::RedisService>,
        users: &[i64],
        ids: &[String],
    ) -> brz_mysql::MysqlResult<std::collections::BTreeMap<i64, bool>> {
        if ids == ["unavailable"] {
            return Ok(Default::default());
        }
        if ids == ["timeout"] {
            return Err(brz_mysql::MysqlError::QueryTimedOut);
        }
        if ids == ["conflicting-alias"] && users == [81001] {
            // Let the real install commit between the preflight and the locked recheck.
            self.1.wait().await;
            self.1.wait().await;
        }
        if ids == ["concurrent-edit"] {
            self.0
                .execute("UPDATE plugins SET allow_copy=true WHERE id=991002", ())
                .await?;
        }
        if ids == ["during-install"] || ids == ["during-reactivation"] {
            // Take the installer's shared lock on another connection during each
            // directory lookup. NOWAIT proves the editor released its row lock.
            self.0.with_transaction(async |tx| {
                let _: (i64,) = tx.fetch_one(
                    "SELECT id FROM plugins WHERE id=991002 FOR SHARE NOWAIT", ()
                ).await?;
                if ids == ["during-reactivation"] && users == [81004] {
                    // Reactivate a legacy alias under a still-valid direct grant.
                    tx.execute("UPDATE kinds SET is_active=true WHERE user_id=81003 AND kind='InstalledPlugin' \
                        AND namespace='default' AND name='one-skill-9e4d1c11c8' AND json->>'$.spec.releaseId'='4'",()).await?;
                } else if users == [81001] {
                    tx.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES \
                        (81003,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002,'releaseId',3)),1)",()).await?;
                } else if ids == ["during-install"] && users == [81003] {
                    // An old alias can become active even during the supplemental lookup.
                    tx.execute("UPDATE kinds SET is_active=true WHERE user_id=81003 AND kind='InstalledPlugin' \
                        AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
                }
                Ok(())
            }).await?;
        }
        Ok(users
            .iter()
            .map(|&user| {
                (
                    user,
                    user == 81001 && (ids == ["eng"] || ids == ["during-install"]),
                )
            })
            .collect())
    }

    async fn match_bindings(
        &self,
        _: &EntityResolvers,
        _: Option<&brz_redis::RedisService>,
        user: i64,
        ids: &[String],
        _: ResolutionPurpose,
    ) -> brz_mysql::MysqlResult<Vec<String>> {
        Ok(ids
            .iter()
            .filter(|id| user == 81001 && *id == "eng")
            .cloned()
            .collect())
    }

    async fn get_resource_ids_by_entity(
        &self,
        _: &EntityResolvers,
        _: &brz_mysql::MysqlService,
        _: Option<&brz_redis::RedisService>,
        _: i64,
        _: &str,
        _: &str,
    ) -> brz_mysql::MysqlResult<Vec<i64>> {
        Ok(Vec::new())
    }
}

#[derive(FromMysqlRow)]
struct StoredKind {
    id: i64,
    json: Value,
}

fn http_client() -> brz_http::Client {
    // Completion may use its shared 20-second contention budget.
    brz_http::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(5))
        .read_timeout(std::time::Duration::from_secs(25))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap()
}

async fn check_device_probe(
    mysql: &brz_mysql::MysqlService,
    client: &brz_http::Client,
    origin: &str,
) -> anyhow::Result<()> {
    const DEVICE_KEY: &str = "wg-local-sync-fixture";
    let hash = format!("{:x}", Sha256::digest(DEVICE_KEY.as_bytes()));
    mysql.execute(
        "INSERT INTO api_keys (user_id,key_hash,key_prefix,name,key_type,description,is_active,expires_at,last_used_at,created_at,updated_at) VALUES (81002,?,'fixture','local-sync','personal','',TRUE,'2999-01-01',NOW(),NOW(),NOW())",
        (hash,),
    ).await?;
    for (token, probe_only, status, detail) in [
        (DEVICE_KEY, true, 200, None),
        ("wg-unknown", true, 401, Some("Invalid or expired API key")),
        (
            DEVICE_KEY,
            false,
            401,
            Some("Could not validate credentials"),
        ),
    ] {
        let response = client
            .post(format!("{origin}/api/plugins/local-sync"))?
            .bearer_auth(token)
            .json(&json!({"protocolVersion":1,"instanceId":"device","probeOnly":probe_only}))
            .send()
            .await?;
        assert_eq!(response.status().as_u16(), status);
        let body = response.json::<Value>().await?;
        if let Some(detail) = detail {
            assert_eq!(body["detail"], detail);
        } else {
            assert_eq!(body["accountId"], 81002);
            assert_eq!(body["contractRevision"], 3);
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable MySQL/Redis and PLUGIN_LOCAL_SYNC_ENABLED=true"]
async fn http_without_device_reuses_account_state_without_ledgers() -> anyhow::Result<()> {
    assert!(local_sync_enabled());
    eprintln!("[plugin-local-sync] Opening the isolated MySQL schema");
    tokio::time::timeout(
        Duration::from_secs(120),
        crate::migrations::mysql_tests::isolated(verify),
    )
    .await
    .context("Local plugin sync fixture timed out; see the last fixture phase above")?
}

async fn verify(mysql: &brz_mysql::MysqlService) -> anyhow::Result<()> {
    eprintln!("[plugin-local-sync] Creating the HTTP fixture and validating the account snapshot");
    crate::migrations::upgrade(mysql).await?;
    for id in [81001, 81002, 81003, 81005] {
        mysql.execute("INSERT INTO users (id,user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at) VALUES (?,?,'unused','',1,'user','password','{}','{}',NOW(),NOW())",(id,format!("local-sync-{id}"))).await?;
    }
    let mut state = crate::build_app_state().await?;
    state.mysql = mysql.clone();
    let install_window = Arc::new(tokio::sync::Barrier::new(2));
    state.entity_resolvers.register(
        "org_department",
        TestDepartment(mysql.clone(), install_window.clone()),
    );
    state.user_reader = Arc::new(crate::user_reader::PublicUserReader::new(mysql.clone()));
    state.auth = AuthConfig {
        jwt_key: "local-sync-contract-test".into(),
        legacy_jwt_keys: Vec::new(),
        algorithm: "HS256".into(),
    };
    state.jwt_secret_keys = vec![Arc::from(state.auth.jwt_key.as_str())];
    let state = Arc::new(state);
    let app = Application::build(state.clone()).await?;
    // The production listener allows the receipt's full 20-second write budget.
    let server = crate::http_server::Server::bind_with_authenticator_and_config(
        "127.0.0.1:0".parse()?,
        app.routes,
        AppAuthenticator::new(state.authentication_services()),
        crate::filters::server_config(),
    )
    .await?;
    let address = server.local_addr()?;
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
    });
    let client = http_client();
    let post = |id, path: &'static str, body: Value| {
        let client = client.clone();
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &json!({"sub":format!("local-sync-{id}"),"exp":chrono::Utc::now().timestamp()+300}),
            &jsonwebtoken::EncodingKey::from_secret(b"local-sync-contract-test"),
        )
        .unwrap();
        async move {
            client
                .post(format!("http://{address}{path}"))
                .unwrap()
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .unwrap()
        }
    };
    let probe = post(
        81001,
        "/api/plugins/local-sync",
        json!({"protocolVersion":1,"instanceId":"native","probeOnly":true}),
    )
    .await
    .json::<Value>()
    .await?;
    assert_eq!(probe["contractRevision"], 3);
    check_device_probe(mysql, &client, &format!("http://{address}")).await?;
    #[derive(FromMysqlRow)]
    struct Count {
        n: i64,
    }
    assert_eq!(
        mysql
            .fetch_one::<_, _, Count>(
                "SELECT COUNT(*) AS n FROM kinds WHERE user_id IN (81001,81002)",
                ()
            )
            .await?
            .n,
        0
    );
    // Even the first registration must pass the shutdown gate before creating
    // PluginSyncState. Use a separate tracker to leave the server running.
    let mut stopped = state.plugin_runtime_state();
    stopped.write_tracker = Arc::default();
    stopped.write_tracker.close();
    assert_eq!(
        wegent_plugin_runtime::prepare_plugins_for_registered_device(&stopped, 81001, "native")
            .await,
        wegent_plugin_runtime::PluginPreparation::Deferred
    );
    assert_eq!(
        mysql
            .fetch_one::<_, _, Count>(
                "SELECT COUNT(*) AS n FROM kinds WHERE user_id=81001 AND kind='PluginSyncState'",
                (),
            )
            .await?
            .n,
        0,
        "shutdown admitted a new bootstrap transaction"
    );
    let read = || {
        post(
            81001,
            "/api/plugins/local-sync",
            json!({"protocolVersion":1,"instanceId":"native"}),
        )
    };
    let recovery_plan = |user, instance| {
        post(
            user,
            "/api/plugins/local-sync",
            json!({"protocolVersion":1,"instanceId":instance,"recoveryPending":true}),
        )
    };
    let plan = read().await.json::<Value>().await?;
    assert_eq!(plan["generation"], 1);
    assert!(plan.get("snapshotId").is_none());
    let unchanged=post(81001,"/api/plugins/local-sync",json!({"protocolVersion":1,"instanceId":"native","knownRevision":plan["revision"],"actualRevision":plan["revision"]})).await.json::<Value>().await?;
    assert_eq!(unchanged["unchanged"], true);
    assert_eq!(read().await.json::<Value>().await?["generation"], 2);
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (81001,'InstalledPlugin','default','target',?,1,NOW(),NOW())",(json!({"metadata":{"name":"target","namespace":"default"},"spec":{"revision":1,"installState":"installed","version":"1.0","enabled":true,"source":{"pluginKey":"target"}}}),)).await?;
    let target:StoredKind=mysql.fetch_one("SELECT id,json FROM kinds WHERE user_id=81001 AND kind='InstalledPlugin' AND name='target'",()).await?;
    let slot = json!({"operationId":"target-operation","requestHash":"hash","installedId":target.id,"installedRevision":1,"intentOrder":7,"action":"install"});
    let mut account:StoredKind=mysql.fetch_one("SELECT id,json FROM kinds WHERE user_id=81001 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",()).await?;
    account.json["spec"]["localIntents"] = json!({"native":{target.id.to_string():slot}});
    mysql
        .execute(
            "UPDATE kinds SET json=? WHERE id=?",
            (account.json, account.id),
        )
        .await?;
    let active = recovery_plan(81001, "native").await.json::<Value>().await?;
    assert_eq!(active["currentOperationIds"], json!(["target-operation"]));
    for (user, instance) in [(81002, "native"), (81001, "other-native")] {
        let isolated = recovery_plan(user, instance).await.json::<Value>().await?;
        assert_eq!(isolated["currentOperationIds"], json!([]));
    }
    // An unrelated bad package must not enter the targeted execution plan.
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (81001,'InstalledPlugin','default','unrelated',?,1,NOW(),NOW())",(json!({"spec":{"installState":"installed","version":"bad","source":{"pluginKey":"unrelated"},"packageRef":{"checksum":"invalid"}}}),)).await?;
    let plan=post(81001,"/api/plugins/local-sync",json!({"protocolVersion":1,"instanceId":"native","targeted":true,"operationId":"target-operation"})).await.json::<Value>().await?;
    assert_eq!(plan["operation"]["state"], "intent_saved");
    assert_eq!(
        plan["operation"]["plugin"]["metadata"]["labels"]["id"],
        target.id.to_string()
    );
    assert_eq!(plan["payload"]["plugins"].as_array().unwrap().len(), 1);
    assert_eq!(plan["payload"]["scope"], "plugin_delta");
    for (user, instance) in [(81002, "native"), (81001, "other-native")] {
        let isolated = post(
            user,
            "/api/plugins/local-sync",
            json!({"protocolVersion":1,"instanceId":instance,"operationId":"target-operation"}),
        )
        .await
        .json::<Value>()
        .await?;
        assert_eq!(isolated["operation"]["state"], "unknown");
        assert!(isolated["operation"]["plugin"].is_null());
    }
    assert_eq!(post(81002,"/api/plugins/local-sync",json!({"protocolVersion":1,"instanceId":"native","targeted":true,"installedPluginId":target.id})).await.status().as_u16(),403);
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.revision',2),is_active=0 WHERE id=?",
            (target.id,),
        )
        .await?;
    let removed=post(81001,"/api/plugins/local-sync",json!({"protocolVersion":1,"instanceId":"native","targeted":true,"operationId":"target-operation"})).await.json::<Value>().await?;
    assert_eq!(removed["operation"]["state"], "superseded");
    assert_eq!(
        removed["payload"]["removed_plugins"][0]["installed_plugin_id"],
        target.id
    );
    assert_eq!(removed["payload"]["plugins"], json!([]));
    // The full replacement must identify the old intent as superseded without a
    // separate replay response. Remove the unrelated malformed package first.
    mysql.execute("UPDATE kinds SET is_active=0 WHERE user_id=81001 AND kind='InstalledPlugin' AND name='unrelated'",()).await?;
    let superseded = recovery_plan(81001, "native").await.json::<Value>().await?;
    assert_eq!(superseded["currentOperationIds"], json!([]));
    assert_eq!(mysql.fetch_one::<_,_,Count>("SELECT COUNT(*) AS n FROM kinds WHERE namespace='plugin-local-sync' OR kind='Device'",()).await?.n,0);
    assert_eq!(mysql.fetch_one::<_,_,Count>("SELECT COUNT(*) AS n FROM kinds WHERE user_id=81001 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",()).await?.n,1);
    eprintln!("[plugin-local-sync] Validating device receipts and lease contention");
    completion_tests::verify(mysql, address, target.id, &state.plugin_runtime_state()).await?;
    verify_plugin_sharing(
        mysql,
        &client,
        address,
        &state.plugin_runtime_state(),
        &install_window,
    )
    .await?;
    eprintln!("[plugin-local-sync] Draining the HTTP fixture");
    stop.send(()).unwrap();
    task.await??;
    eprintln!("[plugin-local-sync] Closing the isolated MySQL schema");
    Ok(())
}

async fn verify_plugin_sharing(
    mysql: &brz_mysql::MysqlService,
    client: &brz_http::Client,
    address: std::net::SocketAddr,
    runtime: &wegent_plugin_runtime::PluginState,
    install_window: &tokio::sync::Barrier,
) -> anyhow::Result<()> {
    use wegent_plugin_runtime::test_support::write_coordination::PluginWriteLease;
    let token = |id| {
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &json!({"sub":format!("local-sync-{id}"),"exp":chrono::Utc::now().timestamp()+300}),
            &jsonwebtoken::EncodingKey::from_secret(b"local-sync-contract-test"),
        )
    };
    let owner = token(81002)?;
    let init = format!("http://{address}/api/plugins/submissions/init");
    let access = format!("http://{address}/api/plugins/marketplace/991002/access");
    let read = async |url: &str| -> anyhow::Result<Value> {
        let reply = client.get(url)?.bearer_auth(&owner).send().await?;
        assert_eq!(reply.status().as_u16(), 200);
        Ok(reply.json().await?)
    };
    let save = async |body: Value, status: u16| -> anyhow::Result<Value> {
        let reply = client
            .put(&access)?
            .bearer_auth(&owner)
            .json(&body)
            .send()
            .await?;
        let actual = reply.status().as_u16();
        let value = reply.json::<Value>().await?;
        assert_eq!(actual, status, "{value}");
        Ok(value)
    };
    mysql.execute("INSERT INTO plugins (id,catalog_namespace,slug,listing_type,owner_user_id,visibility,keywords_json,interface_json,created_at,updated_at) VALUES (991002,'personal/81002','one-skill','skill',81002,'personal',JSON_ARRAY(),JSON_OBJECT(),NOW(),NOW())",()).await?;
    assert_eq!(
        client
            .get(&access)?
            .bearer_auth(token(81001)?)
            .send()
            .await?
            .status()
            .as_u16(),
        404
    );
    let mut mismatch = json!({"slug":"one-skill","displayName":"One","version":"1.2.0","filename":"fixture.zip","sha256":"a".repeat(64),"sizeBytes":100,"listingType":"plugin"});
    let reply = client
        .post(&init)?
        .bearer_auth(&owner)
        .json(&mismatch)
        .send()
        .await?;
    assert_eq!(reply.status().as_u16(), 409);
    assert_eq!(
        reply.json::<Value>().await?["detail"],
        "Plugin listing type cannot be changed"
    );
    let mut legacy = mismatch.clone();
    legacy["targets"] =
        json!([{"entityType":"org_department","entityId":"eng","displayName":"Engineering"}]);
    legacy["listingType"] = json!("skill");
    legacy["version"] = json!("1.2.1");
    mismatch["reuseExistingListingType"] = json!(true);
    let mut requests = Vec::new();
    for body in [&mismatch, &legacy] {
        let reply = client
            .post(&init)?
            .bearer_auth(&owner)
            .json(body)
            .send()
            .await?;
        assert_eq!(reply.status().as_u16(), 201);
        let ticket = reply.json::<Value>().await?;
        assert_eq!(ticket["pluginId"], 991002);
        let complete = format!(
            "http://{address}/api/plugins/submissions/{}/complete",
            ticket["submissionId"]
        );
        requests.push((complete, body));
        requests.push((init.clone(), body));
    }
    let (listing,): (String,) = mysql
        .fetch_one("SELECT listing_type FROM plugins WHERE id=991002", ())
        .await?;
    assert_eq!(listing, "skill");
    mysql
        .execute("UPDATE plugins SET status='published' WHERE id=991002", ())
        .await?;
    // A publication that wins during upload must keep its own audience.
    for (url, body) in requests {
        let reply = client
            .post(url)?
            .bearer_auth(&owner)
            .json(body)
            .send()
            .await?;
        assert_eq!(reply.status().as_u16(), 409);
        assert_eq!(
            reply.json::<Value>().await?["detail"]["code"],
            "PRIVATE_FIRST_INSTALL_CONFLICT"
        );
    }
    let private = read(&access).await?;
    assert_eq!(private["scope"], "private");
    // The Python marketplace hashed "one-skill" before it hashed "personal/81002:one-skill".
    // Both persisted names must be revoked even without a PluginAccessState.
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,status,requested_at,created_at,updated_at) VALUES ('Plugin',991002,'user','81004',81004,'approved',NOW(),NOW(),NOW())",()).await?;
    // This account has never synchronized. Its stale installation predates PluginSyncState.
    mysql.execute("INSERT INTO users (id,user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at) VALUES (81004,'stale-account','unused','',1,'user','password','{}','{}',NOW(),NOW())",()).await?;
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES \
        (81004,'InstalledPlugin','default','one-skill-9e4d1c11c8',JSON_OBJECT('spec',JSON_OBJECT('source',JSON_OBJECT('catalogItemId','991002'))),1),\
        (81004,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',0,'source',JSON_OBJECT('catalogItemId','991002'))),1)",()).await?;
    let previous = read(&access).await?;
    let first = json!({"scope":"restricted","targets":[{"entityType":"user","entityId":"81003"}],
        "expectedAccessRevision":previous["accessRevision"]});
    let initial = save(first.clone(), 200).await?;
    assert_eq!(initial["revocationPendingCount"], 2);
    let (aliases,):(i64,)=mysql.fetch_one("SELECT COUNT(*) FROM kinds WHERE user_id=81004 AND kind='InstalledPlugin' AND namespace='default' AND name IN ('one-skill-9e4d1c11c8','one-skill-f58497ad28') AND is_active=true",()).await?;
    assert_eq!(aliases, 0);
    let states:Vec<(Value,)> =mysql.fetch_all("SELECT json FROM kinds WHERE user_id=81004 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true",()).await?;
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].0["spec"]["revision"], 1);
    let initial = read(&access).await?;
    // Revoke every installation ID, including two releases sharing the same name.
    // Preserve the owner and a different plugin with a stale source reference.
    mysql.execute(
        "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES \
         (81003,'PluginSyncState','plugin-sync','account',JSON_OBJECT('spec',JSON_OBJECT('revision',1)),1),\
         (81003,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002,'releaseId',1)),1),\
         (81003,'InstalledPlugin','default','one-skill-9e4d1c11c8',JSON_OBJECT('spec',JSON_OBJECT('pluginId','991002','releaseId',1)),1),\
         (81003,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('releaseId',2,'source',JSON_OBJECT('type','marketplace','catalogItemId','991002','pluginKey','one-skill'),'enabled',TRUE,'installState','installed')),1),\
         (81003,'Device','default','offline',JSON_OBJECT('spec',JSON_OBJECT('deviceType','app','appDeviceId','offline')),1),\
         (81003,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991003,'source',JSON_OBJECT('catalogItemId','991002'))),1),\
         (81002,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002)),1)",
        (),
    ).await?;
    let revoke = json!({"scope":"private","expectedAccessRevision":initial["accessRevision"]});
    let lease = PluginWriteLease::acquire_names(
        runtime.redis.as_ref(),
        81003,
        vec!["one-skill-9e4d1c11c8".into()],
    )
    .await?;
    let busy = save(revoke.clone(), 503).await?;
    lease.release().await;
    assert_eq!(busy["detail"], "plugin_write_busy");
    assert_eq!(read(&access).await?, initial);
    let removed = save(revoke, 200).await?;
    let (active,): (bool,) = mysql.fetch_one(
        "SELECT is_active FROM kinds WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-f58497ad28' AND json->>'$.spec.releaseId'='2'",
        (),
    ).await?;
    assert!(
        !active,
        "catalogItemId-only installation survived a private ACL change"
    );
    assert_eq!(removed["revocationPendingCount"], 3);
    assert_ne!(removed["accessRevision"], private["accessRevision"]);
    assert_eq!(
        save(first, 409).await?["detail"]["code"],
        "PLUGIN_ACCESS_CHANGED"
    );
    let (sync,): (Value,) = mysql.fetch_one(
        "SELECT json FROM kinds WHERE user_id=81003 AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'", (),
    ).await?;
    assert_eq!(sync["spec"]["revision"], 2);
    let (state,): (String,) = mysql.fetch_one(
        "SELECT d.state FROM plugin_device_installations d JOIN kinds k ON k.id=d.installed_kind_id AND k.user_id=d.user_id \
         WHERE k.user_id=81003 AND k.kind='InstalledPlugin' AND k.namespace='default' AND k.name='one-skill-f58497ad28' AND k.json->>'$.spec.releaseId'='2' \
         AND d.device_id=(SELECT CONCAT('app-record-',id) FROM kinds WHERE user_id=81003 AND kind='Device' AND namespace='default' AND name='offline')", (),
    ).await?;
    assert_eq!(state, "uninstalling");
    // Another window still has the revoked user selected and adds a second user.
    let stale = save(
        json!({"scope":"restricted","expectedAccessRevision":initial["accessRevision"],
        "targets":[initial["targets"][0],{"entityType":"user","entityId":"81001"}]}),
        409,
    )
    .await?;
    assert_eq!(stale["detail"]["code"], "PLUGIN_ACCESS_CHANGED");
    assert_eq!(read(&access).await?["scope"], "private");
    let survivors: Vec<(i64, String, i64)> = mysql
        .fetch_all(
            "SELECT user_id,name,CAST(json->>'$.spec.pluginId' AS SIGNED) FROM kinds WHERE kind='InstalledPlugin' AND namespace='default' \
             AND is_active=true AND user_id IN (81002,81003) ORDER BY user_id,name",
            (),
        )
        .await?;
    assert_eq!(
        survivors,
        [
            (81002, "one-skill-f58497ad28".into(), 991002),
            (81003, "one-skill-f58497ad28".into(), 991003)
        ]
    );
    let direct = save(
        json!({"scope":"restricted","targets":[{"entityType":"user","entityId":"81001"}]}),
        200,
    )
    .await?;
    assert_eq!(read(&access).await?, direct);
    // A -> A+B -> A cannot make the original add request valid again.
    let add = json!({"scope":"restricted","expectedAccessRevision":direct["accessRevision"],
        "targets":[direct["targets"][0],{"entityType":"user","entityId":"81003"}]});
    let both = save(add.clone(), 200).await?;
    let restore = json!({"scope":"restricted","targets":direct["targets"],"expectedAccessRevision":both["accessRevision"]});
    let direct = save(restore, 200).await?;
    save(add, 409).await?;
    assert_eq!(read(&access).await?, direct);
    let same = json!({"scope":"restricted","targets":direct["targets"],"expectedAccessRevision":direct["accessRevision"]});
    assert_eq!(save(same, 200).await?, direct);
    let copied = save(
        json!({"scope":"restricted","targets":direct["targets"],"allowCopy":true,
        "expectedAccessRevision":direct["accessRevision"]}),
        200,
    )
    .await?;
    assert_ne!(copied["accessRevision"], direct["accessRevision"]);
    save(
        json!({"scope":"private","expectedAccessRevision":direct["accessRevision"]}),
        409,
    )
    .await?;
    assert_eq!(read(&access).await?, copied);
    let copy_off = save(
        json!({"scope":"restricted","targets":copied["targets"],
        "expectedAccessRevision":copied["accessRevision"]}),
        200,
    )
    .await?;
    save(
        json!({"scope":"restricted","targets":direct["targets"],"allowCopy":true,
        "expectedAccessRevision":direct["accessRevision"]}),
        409,
    )
    .await?;
    assert_eq!(read(&access).await?, copy_off);
    // An external grant edit invalidates the revision. A canonical installation
    // remains discoverable even after the original grant is gone.
    mysql.execute("UPDATE resource_members SET entity_id='81003', user_id=81003 WHERE resource_type='Plugin' AND resource_id=991002",()).await?;
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES (81001,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId','991002')),1)",()).await?;
    let other = read(&access).await?;
    assert_ne!(other["accessRevision"], copy_off["accessRevision"]);
    let cleaned=save(json!({"scope":"restricted","targets":other["targets"],"expectedAccessRevision":other["accessRevision"]}),200).await?;
    assert_eq!(cleaned["revocationPendingCount"], 1);
    mysql.execute("INSERT INTO namespace (id,name,display_name,owner_user_id,visibility,description,is_active) VALUES (21,'team','Team',81002,'private','',1),(22,'team/sub','Child',81001,'private','',1)",()).await?;
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,requested_at,created_at,updated_at) VALUES ('Namespace',22,'user','81001','approved',NOW(),NOW(),NOW())",()).await?;
    let group = json!({"entityType":"namespace","entityId":"21","displayName":"spoof"});
    let shared = save(
        json!({"scope":"restricted","targets":[group,group],"allowCopy":true}),
        200,
    )
    .await?;
    assert_eq!(
        shared["targets"],
        json!([{"entityType":"namespace","entityId":"21","displayName":"Team"}])
    );
    assert_eq!(shared["allowCopy"], true);
    assert_eq!(shared["revocationPendingCount"], 0);
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES (81001,'InstalledPlugin','default','one-skill-9e4d1c11c8',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002)),1)",()).await?;
    for (kind, id, status) in [
        ("namespace", "22", 403),
        ("namespace", "99", 422),
        ("org_department", " ", 422),
        ("user", "81002", 422),
    ] {
        save(json!({"scope":"restricted","targets":[{"entityType":kind,"entityId":id,"displayName":"Team"}]}),status).await?;
    }
    assert_eq!(read(&access).await?, shared);
    let department =
        json!({"entityType":"org_department","entityId":"eng","displayName":"Engineering"});
    // The old group can include an alias whose user has since left. An
    // overlapping department grant must retain the other user's installation.
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,requested_at,created_at,updated_at) VALUES ('Namespace',22,'user','81003','approved',NOW(),NOW(),NOW())",()).await?;
    mysql.execute("UPDATE kinds SET is_active=true WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
    let mixed = json!({"scope":"restricted","targets":[group,department]});
    assert_eq!(save(mixed.clone(), 200).await?["revocationPendingCount"], 0);
    mysql.execute("DELETE FROM resource_members WHERE resource_type='Namespace' AND resource_id=22 AND entity_type='user' AND entity_id='81003'",()).await?;
    assert_eq!(save(mixed, 200).await?["revocationPendingCount"], 1);
    let (active,):(bool,)=mysql.fetch_one("SELECT is_active FROM kinds WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
    assert!(!active);
    let change_department = |id: &str| {
        json!({"scope":"restricted","targets":[
            {"entityType":"org_department","entityId":id,"displayName":"Department"}
        ]})
    };
    let original = read(&access).await?;
    for id in ["unavailable", "timeout"] {
        let failed = save(change_department(id), 503).await?;
        assert_eq!(failed["detail"], "plugin_write_unavailable");
        assert_eq!(read(&access).await?, original);
    }
    let (active,):(bool,)=mysql.fetch_one("SELECT is_active FROM kinds WHERE user_id=81001 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
    assert!(active);

    save(change_department("concurrent-edit"), 503).await?;
    let concurrent = read(&access).await?;
    assert_eq!(concurrent["targets"], original["targets"]);
    assert_eq!(concurrent["allowCopy"], true);

    // The old group still allows another account to install before the edit commits.
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,requested_at,created_at,updated_at) VALUES ('Namespace',22,'user','81003','approved',NOW(),NOW(),NOW())",()).await?;
    let mut during_install = change_department("during-install");
    let reads = "SELECT CAST(COUNT_FETCH AS SIGNED) FROM performance_schema.table_io_waits_summary_by_table \
                 WHERE OBJECT_SCHEMA=DATABASE() AND OBJECT_NAME='kinds'";
    let seed_installations = async |active: bool| {
        mysql
            .execute(
                "INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) \
             WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<512) \
             SELECT 90000+n,'InstalledPlugin','default',CONCAT('unrelated-',n,'-',?), \
             JSON_OBJECT('spec',JSON_OBJECT('pluginId',90000+n)),? FROM ids",
                (active, active),
            )
            .await
    };
    // Re-saving the same group and department must not read unrelated installation history.
    let unchanged = json!({"scope":"restricted","targets":concurrent["targets"],"allowCopy":true});
    for history in [0, 512] {
        if history > 0 {
            seed_installations(false).await?;
        }
        let (before,): (i64,) = mysql.fetch_one(reads, ()).await?;
        let saved = save(unchanged.clone(), 200).await?;
        assert_eq!(saved["revocationPendingCount"], 0);
        during_install["expectedAccessRevision"] = saved["accessRevision"].clone();
        let (after,): (i64,) = mysql.fetch_one(reads, ()).await?;
        let fetched = after - before;
        eprintln!("[plugin-local-sync] {history} inactive installs: {fetched} kinds reads");
        assert!(
            (1..128).contains(&fetched),
            "unexpected kinds reads: {fetched}"
        );
    }
    seed_installations(true).await?;
    let (before,): (i64,) = mysql.fetch_one(reads, ()).await?;
    let concurrent = save(during_install, 200).await?;
    let (after,): (i64,) = mysql.fetch_one(reads, ()).await?;
    let fetched = after - before;
    eprintln!("[plugin-local-sync] Concurrent department change: {fetched} kinds reads");
    assert!(
        (1..128).contains(&fetched),
        "unexpected kinds reads: {fetched}"
    );
    assert_eq!(concurrent["revocationPendingCount"], 2);
    let (active,):(bool,)=mysql.fetch_one("SELECT is_active FROM kinds WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-f58497ad28' AND json->>'$.spec.releaseId'='3'",()).await?;
    assert!(!active);
    let (active,):(bool,)=mysql.fetch_one("SELECT is_active FROM kinds WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
    assert!(!active);
    let retained = save(json!({"scope":"restricted","targets":[department]}), 200).await?;
    assert_eq!(retained["targets"], json!([department]));
    assert_eq!(retained["revocationPendingCount"], 0);
    let private = save(json!({"scope":"private","allowCopy":true}), 200).await?;
    assert_eq!(private["targets"], json!([]));
    assert_eq!(private["allowCopy"], false);
    assert_eq!(private["revocationPendingCount"], 1);
    let (active,):(bool,)=mysql.fetch_one("SELECT is_active FROM kinds WHERE user_id=81001 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
    assert!(!active);

    // The first lease proves the editor has selected both installations. Hold the
    // second until a competing write commits, just as a device receipt can do.
    let granted = save(json!({"scope":"restricted","targets":both["targets"]}), 200).await?;
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active) VALUES \
        (81001,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002)),1),\
        (81003,'InstalledPlugin','default','one-skill-9e4d1c11c8',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002,'releaseId',4,'revision',1,'writeRevision',1)),1)",()).await?;
    let redis = runtime.redis.as_ref().expect("real Redis fixture");
    // The HTTP transaction occupies the fixture's only connection.
    let (schema,): (String,) = mysql.fetch_one("SELECT DATABASE()", ()).await?;
    let mysql_address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
    let peer = crate::migrations::connect(&format!(
        "mysql://root@{mysql_address}/{schema}?ssl-mode=disabled"
    ))?;
    let revoke = json!({"scope":"private","expectedAccessRevision":granted["accessRevision"]});
    for (write_revision, status) in [(2, 503), (3, 200)] {
        let lease = PluginWriteLease::acquire_names(
            Some(redis),
            81003,
            vec!["one-skill-9e4d1c11c8".into()],
        )
        .await?;
        let writer = async {
            let update = tokio::time::timeout(Duration::from_secs(2), async {
                let mut exists = brz_redis::cmd("EXISTS");
                exists.arg("wegent:plugin-write:81001:one-skill-f58497ad28");
                while redis.command::<i64>(exists.clone()).await? == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                // First change both revisions, then only the device write revision.
                let changed = peer.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.revision',2,'$.spec.writeRevision',?) \
                    WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8' AND json->>'$.spec.releaseId'='4' AND is_active=true",
                    (write_revision,)).await?;
                Ok::<_, anyhow::Error>(changed.rows_affected)
            }).await;
            lease.release().await;
            assert_eq!(
                update
                    .context("writing under the second lease while the editor holds the first")??,
                1
            );
            Ok::<_, anyhow::Error>(())
        };
        let (result, written) = tokio::join!(save(revoke.clone(), status), writer);
        written?;
        let result = result?;
        if status == 503 {
            assert_eq!(result["detail"], "plugin_write_conflict");
            assert_eq!(read(&access).await?, granted);
        } else {
            assert_eq!(result["revocationPendingCount"], 2);
        }
    }
    peer.close().await;
    let (active, doc): (bool, Value) = mysql
        .fetch_one(
            "SELECT is_active,json FROM kinds \
        WHERE user_id=81003 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8' AND json->>'$.spec.releaseId'='4'",
            (),
        )
        .await?;
    assert!(!active);
    assert_eq!(doc["spec"]["revision"], 3);
    assert_eq!(doc["spec"]["writeRevision"], 4);

    // Check a second account reactivating a previously authorized alias
    // while the directory is checking the first account.
    save(
        json!({"scope":"restricted","targets":[{"entityType":"user","entityId":"81003"},{"entityType":"user","entityId":"81004"}]}),
        200,
    )
    .await?;
    mysql
        .execute(
            "UPDATE kinds SET is_active=true WHERE user_id=81004 AND kind='InstalledPlugin' \
        AND namespace='default' AND name='one-skill-9e4d1c11c8'",
            (),
        )
        .await?;
    let revoked = save(change_department("during-reactivation"), 200).await?;
    assert_eq!(revoked["revocationPendingCount"], 2);
    let (remaining,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM kinds WHERE kind='InstalledPlugin' \
        AND namespace='default' AND is_active=true AND ((user_id=81004 AND name='one-skill-9e4d1c11c8') \
        OR (user_id=81003 AND name='one-skill-9e4d1c11c8' AND json->>'$.spec.releaseId'='4'))",
            (),
        )
        .await?;
    assert_eq!(remaining, 0);

    // A stale catalog reference must not let a reinstall claim another plugin's alias.
    mysql.execute("INSERT INTO plugin_releases (id,plugin_id,version,manifest_json,interface_json,storage_key,status,scan_status,scan_report_json,created_at,published_at) VALUES (901001,991002,'2.0.0',JSON_OBJECT(),JSON_OBJECT(),'fixture','ready','passed',JSON_OBJECT(),NOW(),NOW())",()).await?;
    mysql
        .execute(
            "UPDATE plugins SET latest_release_id=901001,published_at=NOW() WHERE id=991002",
            (),
        )
        .await?;
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,requested_at,created_at,updated_at) VALUES ('Namespace',21,'user','81005','approved',NOW(),NOW(),NOW())",()).await?;
    save(json!({"scope":"restricted","targets":[group]}), 200).await?;
    mysql.execute("INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES \
        (81001,'InstalledPlugin','default','one-skill-f58497ad28',JSON_OBJECT('spec',JSON_OBJECT('pluginId',991002)),1,NOW(),NOW()),\
        (81005,'PluginSyncState','plugin-sync','account',JSON_OBJECT('spec',JSON_OBJECT('revision',1)),1,NOW(),NOW()),\
        (81005,'InstalledPlugin','default','conflict',JSON_OBJECT('spec',JSON_OBJECT('pluginId','991003','source',JSON_OBJECT('type','marketplace','catalogItemId','991002'))),0,NOW(),NOW())",()).await?;
    let install = async || {
        install_window.wait().await;
        let reply = client
            .post(format!(
                "http://{address}/api/plugins/marketplace/991002/install"
            ))?
            .bearer_auth(token(81005)?)
            .json(&json!({}))
            .send()
            .await?;
        assert_eq!(reply.status().as_u16(), 200);
        install_window.wait().await;
        Ok::<_, anyhow::Error>(())
    };
    let mut installed_id: Option<i64> = None;
    for expected_name in ["one-skill-f58497ad28", "one-skill-9e4d1c11c8"] {
        if let Some(id) = installed_id {
            // Model an inactive Python installation: the column can retain the old
            // slug hash even when the JSON already carries the namespaced name.
            let changed = mysql.execute("UPDATE kinds SET name=? WHERE id=? AND user_id=81005 AND kind='InstalledPlugin' AND namespace='default' AND is_active=false", (expected_name, id)).await?;
            assert_eq!(changed.rows_affected, 1);
            save(json!({"scope":"restricted","targets":[group]}), 200).await?;
            mysql.execute("UPDATE kinds SET is_active=true WHERE user_id=81001 AND kind='InstalledPlugin' AND namespace='default' AND name='one-skill-9e4d1c11c8'",()).await?;
        }
        let (revoked, ()) = tokio::time::timeout(Duration::from_secs(8), async {
            tokio::try_join!(save(change_department("conflicting-alias"), 200), install())
        })
        .await
        .context("Installing a shared plugin during department resolution")??;
        assert_eq!(revoked["revocationPendingCount"], 2);
        let rows: Vec<(i64,String,bool,Value)> = mysql.fetch_all("SELECT id,name,is_active,json FROM kinds WHERE user_id=81005 AND kind='InstalledPlugin' AND namespace='default' ORDER BY id",()).await?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].1, "conflict");
        assert_eq!(rows[0].3["spec"]["pluginId"], "991003");
        assert_eq!(rows[1].1, expected_name);
        assert_eq!(rows[1].3["spec"]["pluginId"], 991002);
        assert_eq!(*installed_id.get_or_insert(rows[1].0), rows[1].0);
        assert!(rows.iter().all(|row| !row.2));
    }
    Ok(())
}
