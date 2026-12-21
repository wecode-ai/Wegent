// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const AUTH_ERROR: &str = "failed to load configuration: Your access token could not be refreshed. Please log out and sign in again.";

#[test]
fn cloud_config_auth_error_retains_its_native_failure_reason() {
    // Native Codex loses the bundle wording after a failed startup uses defaults.
    let error = response_result(json!({
        "id": 217,
        "error": {
            "code": -32600,
            "message": AUTH_ERROR,
            "data": {
                "reason": "cloudConfigBundle",
                "errorCode": "Auth",
                "detail": "Your access token could not be refreshed. Please log out and sign in again.",
                "statusCode": 401,
                "action": "relogin"
            }
        }
    }))
    .unwrap_err();
    assert!(is_codex_cloud_config_error(&error), "{error}");
    assert!(error.contains(AUTH_ERROR));
}

#[test]
fn cloud_config_recovery_requires_the_bundle_reason_or_explicit_bundle_error() {
    for data in [
        Value::Null,
        json!({"reason": "authentication", "statusCode": 401}),
        json!({"detail": "cloudConfigBundle", "statusCode": 401}),
    ] {
        let error = response_result(json!({
            "id": 1,
            "error": {"code": -32600, "message": AUTH_ERROR, "data": data}
        }))
        .unwrap_err();
        assert_eq!(error, AUTH_ERROR);
        assert!(!is_codex_cloud_config_error(&error));
    }
    let message = "failed to load configuration: Failed to load cloud config bundle (workspace-managed policies).";
    let error = response_result(json!({"error": {
        "message": message,
        "data": {"reason": "cloudConfigBundle"}
    }}))
    .unwrap_err();
    assert_eq!(error, message);
    assert_eq!(
        response_result(json!({"result": {"ready": true}})),
        Ok(json!({"ready": true}))
    );
}

#[tokio::test]
async fn cloud_config_errors_cannot_change_explicit_subscription_or_named_home_auth() {
    let root = tempfile::tempdir().unwrap();
    for (home, launch_config) in [
        (
            None,
            CodexLaunchConfig {
                auth_mode: Some(CodexAuthMode::LocalSubscription),
                ..CodexLaunchConfig::default()
            },
        ),
        (Some(root.path().to_owned()), CodexLaunchConfig::default()),
    ] {
        let client = CodexAppServerClient {
            binary: "must-not-start".to_owned(),
            home,
            state: SharedCodexState::new(CodexAppServerSharedState {
                auth_mode: CodexAuthMode::LocalSubscription,
                ..CodexAppServerSharedState::default()
            }),
        };
        let error = response_result(json!({"error": {
            "message": AUTH_ERROR,
            "data": {"reason": "cloudConfigBundle"}
        }}))
        .unwrap_err();
        let degraded = client
            .degrade_auth_after_cloud_config_failure(
                "thread/start",
                &error,
                None,
                Some(&launch_config),
                false,
            )
            .await
            .unwrap();
        assert!(!degraded);
        assert_eq!(
            client.state.lock().await.auth_mode,
            CodexAuthMode::LocalSubscription
        );
    }
}

#[tokio::test]
async fn background_cloud_config_failure_cannot_restart_a_preparing_turn() {
    let client = CodexAppServerClient {
        binary: "must-not-start".to_owned(),
        home: None,
        state: super::state_registry::SharedCodexState::new(CodexAppServerSharedState {
            auth_mode: CodexAuthMode::LocalSubscription,
            ..CodexAppServerSharedState::default()
        }),
    };
    let _preparation = client.state.lock().await.preparing_turns.begin();
    assert_eq!(
        client
            .degrade_auth_after_cloud_config_failure(
                "plugin/list",
                "Failed to load cloud config bundle (workspace-managed policies).",
                None,
                None,
                false,
            )
            .await,
        Ok(false)
    );
    assert_eq!(
        client.state.lock().await.auth_mode,
        CodexAuthMode::LocalSubscription
    );
}

#[tokio::test]
async fn model_action_recovery_cannot_stop_another_threads_native_goal() {
    let mut client = CodexAppServerClient::new("codex-cloud-config-native-goal-test");
    client.state = super::state_registry::SharedCodexState::new(CodexAppServerSharedState {
        auth_mode: CodexAuthMode::LocalSubscription,
        ..CodexAppServerSharedState::default()
    });
    let mut child = super::tests::spawn_idle_app_server_child();
    let notifications = CodexNotificationHub::new();
    let process_id = child.id();
    client.state.lock().await.process = Some(CodexAppServerProcess {
        stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
        child,
        pending: Arc::new(Mutex::new(HashMap::new())),
        notifications: notifications.clone(),
        reader_task: tokio::spawn(async {}),
    });
    client.mark_thread_active("requesting").await;
    notifications.update_native_activity(|activity| {
        activity.observe(&json!({"method":"thread/status/changed","params":{
            "threadId":"other","status":{"type":"idle"}
        }}));
        activity.observe(&json!({"method":"thread/goal/updated","params":{
            "threadId":"other","goal":{"status":"active"}
        }}))
    });
    assert_eq!(
        client
            .state
            .lock()
            .await
            .active_threads_snapshot()
            .get("other"),
        Some(&1)
    );

    let degraded = client
        .degrade_auth_after_cloud_config_failure(
            "thread/resume",
            "failed to load configuration: timed out refreshing cloud config bundle",
            Some("requesting"),
            Some(&CodexLaunchConfig::default()),
            true,
        )
        .await
        .expect("recovery decision should not fail");

    assert!(!degraded);
    notifications.update_native_activity(|activity| {
        activity.observe(&json!({"method":"thread/goal/cleared","params":{
            "threadId":"other"
        }}));
        activity.observe(&json!({"method":"thread/status/changed","params":{
            "threadId":"requesting","status":{"type":"idle"}
        }}));
        activity.observe(&json!({"method":"thread/goal/updated","params":{
            "threadId":"requesting","goal":{"status":"active"}
        }}))
    });
    let degraded = client
        .degrade_auth_after_cloud_config_failure(
            "thread/resume",
            "failed to load configuration: timed out refreshing cloud config bundle",
            Some("requesting"),
            Some(&CodexLaunchConfig::default()),
            true,
        )
        .await
        .expect("same-thread Goal recovery decision should not fail");

    assert!(!degraded);
    let state = client.state.lock().await;
    assert_eq!(state.auth_mode, CodexAuthMode::LocalSubscription);
    assert_eq!(state.process.as_ref().unwrap().child.id(), process_id);
    drop(state);
    client.restart().await;
}

#[tokio::test]
async fn model_action_recovery_requires_exclusive_same_thread_activity() {
    let mut client = CodexAppServerClient::new("codex-cloud-config-shared-thread-test");
    client.state = super::state_registry::SharedCodexState::new(CodexAppServerSharedState {
        auth_mode: CodexAuthMode::LocalSubscription,
        ..CodexAppServerSharedState::default()
    });
    client.mark_thread_active("requesting").await;
    client.mark_thread_active("requesting").await;

    let degraded = client
        .degrade_auth_after_cloud_config_failure(
            "thread/resume",
            "failed to load configuration: timed out refreshing cloud config bundle",
            Some("requesting"),
            Some(&CodexLaunchConfig::default()),
            true,
        )
        .await
        .expect("concurrent activity recovery decision should not fail");

    assert!(!degraded);
    let state = client.state.lock().await;
    assert_eq!(state.auth_mode, CodexAuthMode::LocalSubscription);
    assert_eq!(state.active_threads.get("requesting"), Some(&2));
}
