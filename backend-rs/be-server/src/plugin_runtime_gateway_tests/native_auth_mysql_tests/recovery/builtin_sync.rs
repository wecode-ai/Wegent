//! Preserve the cross-process builtin synchronization fixture without duplicating it.
use super::*;
use crate::app_test_support::engineio_poll_client;

const DEFERRED_SYNC_TEST: &str = "plugin_runtime_gateway_tests::native_auth_mysql_tests::recovery::deferred_builtin_sync_cross_process_ack";
const DEFERRED_SYNC_CONTROL: &str = "WEGENT_TEST_DEFERRED_SYNC_CONTROL";

pub(super) async fn verify() -> anyhow::Result<()> {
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
