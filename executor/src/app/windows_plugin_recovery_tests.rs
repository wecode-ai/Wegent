// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{serve_desktop_endpoint, DeviceConfig};
use crate::services::capability_activation;
use serde_json::{json, Value};
use std::{sync::mpsc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::ClientOptions,
    sync::oneshot,
    time::{timeout, Instant},
};

#[test]
fn named_pipe_health_responds_while_plugin_recovery_is_pending() {
    let _environment = crate::test_env::lock();
    let home = tempfile::tempdir().unwrap();
    let executor_home = home.path().join("executor");
    let _executor_home =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let codex_home = home.path().join("codex");
    let _codex_home =
        crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    // Direct stderr keeps stage timings visible even when libtest captures output.
    let _startup_diagnostics =
        crate::test_env::ScalarEnv::set("WEWORK_PROJECT_INDEX_DIAGNOSTICS", "stderr");
    let config = DeviceConfig {
        executor_home,
        local_workspace_root: home.path().join("workspace"),
        ..DeviceConfig::default()
    };
    assert_eq!(
        crate::task_runtime::LocalTaskStore::default_path(),
        config.executor_home.join("data/tasks.sqlite"),
        "The recovery test must keep scheduler state in its isolated executor home",
    );
    // Drop the runtime and its background schedulers before restoring the environment.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(verify_health_during_plugin_recovery(config));
    drop(runtime);
}

async fn verify_health_during_plugin_recovery(config: DeviceConfig) {
    const STEP_TIMEOUT: Duration = Duration::from_secs(5);
    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    const OWNER_TOKEN: &str = "abcdef0123456789abcdef0123456789";

    let endpoint = format!(r"\\.\pipe\wegent-recovery-test-{}", uuid::Uuid::new_v4());
    let (recovery_started, started) = oneshot::channel();
    let (release_recovery, resume) = mpsc::channel();
    let (recovery_completed, mut completed) = oneshot::channel();
    let activation = capability_activation::activate().await;

    let server_endpoint = endpoint.clone();
    let server = tokio::spawn(async move {
        serve_desktop_endpoint(
            config,
            &server_endpoint,
            TOKEN,
            OWNER_TOKEN,
            activation,
            move || {
                let _ = recovery_started.send(());
                if resume.recv().is_ok() {
                    let _ = recovery_completed.send(());
                }
            },
        )
        .await
    });
    timeout(STEP_TIMEOUT, started)
        .await
        .expect("plugin recovery did not start")
        .expect("plugin recovery worker exited before starting");

    let mut waiting_for = "opening the named pipe";
    let exchange_started = Instant::now();
    let mut auth_elapsed_ms = None;
    let mut buffered_after_auth_bytes = 0;
    let mut health_write_elapsed_ms = None;
    let mut ready_received = false;
    let mut frames_before_health = 0;
    let client = timeout(STEP_TIMEOUT, async {
        let pipe = ClientOptions::new()
            .open(&endpoint)
            .expect("the Windows named pipe must accept clients during recovery");
        let (reader, mut writer) = tokio::io::split(pipe);
        let mut lines = BufReader::new(reader).lines();
        waiting_for = "sending the authentication frame";
        let auth = json!({"type": "authenticate", "protocol_version": 1, "token": OWNER_TOKEN});
        writer
            .write_all(format!("{auth}\n").as_bytes())
            .await
            .unwrap();
        waiting_for = "receiving the authentication response";
        let auth_line = lines.next_line().await.unwrap().unwrap();
        let auth_reply: Value = serde_json::from_str(&auth_line).unwrap();
        assert_eq!(auth_reply["ok"], true, "named pipe authentication failed");
        auth_elapsed_ms = Some(exchange_started.elapsed().as_millis());
        buffered_after_auth_bytes = lines.get_ref().buffer().len();

        waiting_for = "sending executor.health";
        let health = json!({
            "type": "request",
            "id": "health",
            "method": "executor.health",
            "params": {}
        });
        writer
            .write_all(format!("{health}\n").as_bytes())
            .await
            .unwrap();
        health_write_elapsed_ms = Some(exchange_started.elapsed().as_millis());
        waiting_for = "receiving executor.health";
        while let Some(line) = lines.next_line().await.unwrap() {
            let reply: Value = serde_json::from_str(&line).unwrap();
            if reply["id"] == "health" {
                assert_eq!(reply["ok"], true);
                assert_eq!(reply["result"], json!({"status": "healthy"}));
                return (lines, writer);
            }
            frames_before_health += 1;
            ready_received |= reply["event"] == "executor.ready";
        }
        panic!("named pipe closed before replying to executor.health");
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "named pipe timed out while {waiting_for} with recovery pending \
             (auth_elapsed_ms={auth_elapsed_ms:?}, buffered_after_auth_bytes={buffered_after_auth_bytes}, \
             health_write_elapsed_ms={health_write_elapsed_ms:?}, ready_received={ready_received}, \
             frames_before_health={frames_before_health}, server_finished={})",
            server.is_finished(),
        )
    });

    assert!(matches!(
        completed.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    release_recovery.send(()).unwrap();
    timeout(STEP_TIMEOUT, completed)
        .await
        .expect("plugin recovery did not complete after release")
        .expect("plugin recovery worker exited early");
    drop(
        timeout(STEP_TIMEOUT, capability_activation::begin_execution())
            .await
            .expect("plugin recovery did not release the activation lock"),
    );
    drop(client);
    timeout(STEP_TIMEOUT, server)
        .await
        .expect("closing the owner pipe did not stop the server")
        .expect("named pipe server task panicked")
        .expect("named pipe server stopped with an error");
}
