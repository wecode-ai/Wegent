//! Recovery and legacy-writer interoperability use the real HTTP/MySQL boundary.
use super::*;
use crate::app_test_support::engineio_poll_client;

const DEFERRED_SYNC_TEST: &str = "plugin_runtime_gateway_tests::native_auth_mysql_tests::recovery::deferred_builtin_sync_cross_process_ack";
const DEFERRED_SYNC_CONTROL: &str = "WEGENT_TEST_DEFERRED_SYNC_CONTROL";

/// The history worker can run where the executor socket is not locally owned.
#[tokio::test]
#[ignore = "requires disposable MySQL and Redis"]
async fn deferred_builtin_sync_cross_process_ack() -> anyhow::Result<()> {
    if let Ok(address) = std::env::var(DEFERRED_SYNC_CONTROL) {
        return remote_sync_process(&address).await;
    }
    crate::migrations::mysql_tests::isolated(async |mysql| {
        let (redis, config) = sync_redis().await?;
        let initial = subscriber_count(&redis).await?;
        let mut state = crate::app_test_support::app(mysql.clone());
        let app = Arc::get_mut(&mut state).unwrap();
        app.redis = Some(redis.clone());
        app.socketio_rpc = Some(crate::socketio_rpc::SocketIoRpc::start(&config));
        let control = TcpListener::bind("127.0.0.1:0").await?;
        let mut child = tokio::process::Command::new(std::env::current_exe()?)
            .args(["--exact", DEFERRED_SYNC_TEST, "--ignored", "--nocapture"])
            .env(DEFERRED_SYNC_CONTROL, control.local_addr()?.to_string())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let (mut control, _) = tokio::time::timeout(Duration::from_secs(10), control.accept())
            .await??;
        let ready = tokio::time::timeout(Duration::from_secs(3), async {
            let length = control.read_u16().await?;
            let mut ready = vec![0; usize::from(length)];
            control.read_exact(&mut ready).await?;
            Ok::<_, std::io::Error>(ready)
        }).await.expect("the child must report its owned socket after accepting control")?;
        let ready: Value = serde_json::from_slice(&ready)?;
        assert_ne!(ready["pid"].as_u64(), Some(u64::from(std::process::id())));
        tokio::time::timeout(Duration::from_secs(5), async {
            while subscriber_count(&redis).await.unwrap() < initial + 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("both process-owned Redis subscriptions must be ready");
        let payload = sync_request();
        let outcome = crate::socketio::device_sync::dispatch_bound_for_test(
            &state, ready["sid"].as_str().unwrap(), &payload,
        ).await;
        let wegent_plugin_runtime::DispatchOutcome::Ack(args) = outcome else {
            panic!("the non-owner must receive the remote executor acknowledgement");
        };
        assert_eq!(args, json!([sync_ack()]));
        assert!(
            !state.socketio_rpc.as_ref().unwrap().in_flight().pending(
                crate::socketio_emit::host_id(),
                "/local-executor",
                ready["sid"].as_str().unwrap(),
                1,
            ),
            "the completed unordered capability ACK must not retain an ordered callback slot",
        );
        assert!(state.shutdown.initiate());
        assert!(matches!(
            crate::socketio::device_sync::dispatch_bound_for_test(&state, "disconnected", &payload).await,
            wegent_plugin_runtime::DispatchOutcome::Cancelled,
        ));
        control.write_u8(1).await?;
        assert!(tokio::time::timeout(Duration::from_secs(5), child.wait()).await??.success());
        eprintln!("deferred builtin cross-process ACK: source_pid={}, socket_owner_pid={}, exact positional ACK preserved; shutdown cancelled", std::process::id(), ready["pid"]);
        Ok(())
    }).await
}

fn sync_request() -> Value {
    json!({"plugins": [{"installedPluginId": 79, "generation": 3}], "scope": "all"})
}

fn sync_ack() -> Value {
    json!({"success": true, "plugins": [{"installedPluginId": 79, "generation": 3, "status": "installed"}], "scope": "all"})
}

async fn sync_redis() -> anyhow::Result<(brz_redis::RedisService, crate::config::RedisConfig)> {
    let endpoint: SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?.parse()?;
    anyhow::ensure!(
        endpoint.ip().is_loopback(),
        "disposable Redis must use loopback"
    );
    let config = crate::config::RedisConfig::from_urls(&format!("redis://{endpoint}/0"), None)?;
    Ok((
        brz_redis::RedisService::single(endpoint.to_string()).await?,
        config,
    ))
}

async fn subscriber_count(redis: &brz_redis::RedisService) -> anyhow::Result<i64> {
    let mut command = brz_redis::cmd("PUBSUB");
    command.arg("NUMSUB").arg("socketio");
    let (_, count): (String, i64) = redis.command(command).await?;
    Ok(count)
}

async fn remote_sync_process(control_address: &str) -> anyhow::Result<()> {
    use crate::socketio::runtime::{EXECUTOR_NAMESPACE, SocketRuntime};
    use brz_socket_io::extract::SocketRef;
    let mysql_address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
    anyhow::ensure!(mysql_address.starts_with("127.0.0.1:"));
    let mysql = crate::migrations::connect(&format!(
        "mysql://root@{mysql_address}/mysql?ssl-mode=disabled"
    ))?;
    let (redis, config) = sync_redis().await?;
    let mut state = crate::app_test_support::app(mysql);
    let app = Arc::get_mut(&mut state).unwrap();
    app.redis = Some(redis);
    app.socketio_rpc = Some(crate::socketio_rpc::SocketIoRpc::start(&config));
    let server = brz_socket_io::Server::builder().build().await?;
    for namespace in ["/chat", EXECUTOR_NAMESPACE, "/wework-runtime", "/terminal"] {
        server.io().ns(namespace, async |socket: SocketRef| {
            socket.join(socket.id);
        });
    }
    let (runtime, workers) = SocketRuntime::new();
    runtime
        .install(state.clone(), &server, workers)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?.to_string();
    let (stop, stopped) = oneshot::channel();
    let serving = tokio::spawn(async move {
        server
            .serve(listener, async {
                let _ = stopped.await;
            })
            .await
    });
    let client =
        engineio_poll_client::PollClient::connect(&address, EXECUTOR_NAMESPACE, "{}").await?;
    assert!(
        runtime
            .emitters()
            .has_local_executor_socket(client.socket_id())
    );
    let mut control = TcpStream::connect(control_address).await?;
    let ready = serde_json::to_vec(&json!({"pid":std::process::id(),"sid":client.socket_id()}))?;
    control.write_u16(u16::try_from(ready.len())?).await?;
    control.write_all(&ready).await?;
    let packets = tokio::time::timeout(Duration::from_secs(5), client.poll_packets()).await??;
    let packet = packets
        .iter()
        .find_map(|packet| packet.strip_prefix("42/local-executor,"))
        .expect("the real executor must receive the bound capability request");
    let start = packet.find('[').unwrap();
    let id: u64 = packet[..start].parse()?;
    let arguments: Value = serde_json::from_str(&packet[start..])?;
    assert_eq!(
        arguments,
        json!(["device:sync_capabilities", sync_request()])
    );
    client
        .post(&format!("43/local-executor,{id}[{}]", sync_ack()))
        .await?;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), control.read_u8())
            .await
            .expect("the origin must finish ACK validation and release the socket owner")?,
        1,
    );
    state.shutdown.initiate();
    let _ = stop.send(());
    serving.await?.map_err(|error| anyhow::anyhow!("{error}"))?;
    Ok(())
}

async fn login(api: &Api, token: &str, id: i64, slug: &str) {
    api.call(
        token,
        "plugin.auth.local_lifecycle",
        json!({
            "installed_plugin_id":id,"connector_slug":slug,"action":"login"
        }),
        200,
    )
    .await;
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
        let automatic = intent(api, token, id, slug).await;
        let enrollment = |migration: &str| json!({"migration_id":migration,"account_id":"account","credential":fresh.to_string()});
        let denied = api
            .call(token, "plugin.auth.enroll", enrollment(&automatic), 409)
            .await;
        assert_eq!(denied["detail"], "plugin_auth_refresh_in_progress");
        if uncertain {
            api.call(token, "plugin.auth.oauth.finish", json!({"connection_id":lease["connection_id"],"operation_id":lease["operation_id"],"succeeded":false,"attempted":true}), 200).await;
            let denied = api
                .call(token, "plugin.auth.enroll", enrollment(&automatic), 409)
                .await;
            assert_eq!(denied["detail"], "plugin_auth_reconnect_required");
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
        login(api, token, id, slug).await;
        let pending = intent(api, token, id, slug).await;
        api.call(token, "plugin.auth.enroll", enrollment(&pending), 200)
            .await;
        // A delayed success from the abandoned owner cannot overwrite login.
        let late = api.call(token, "plugin.auth.oauth.finish", json!({"connection_id":lease["connection_id"],"operation_id":lease["operation_id"],"succeeded":true,"account_id":"account","credential":json!({"access_token":"late-refresh","refresh_token":"late-refresh-token","expires_at":chrono::Utc::now().timestamp()+600}).to_string()}), 409).await;
        assert_eq!(late["detail"], "plugin_auth_operation_mismatch");
        let current = api
            .call(token, "plugin.auth.execute", execution.clone(), 200)
            .await;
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
