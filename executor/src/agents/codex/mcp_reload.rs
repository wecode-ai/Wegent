// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const TASK_TOKEN_RENEWAL_SKEW_SECONDS: i64 = 60 * 60;
const TASK_TOKEN_VOLATILE_CLAIMS: &[&str] = &["exp", "iat", "nbf", "jti", "subtask_id"];

pub(super) fn mcp_thread_configuration(params: &Value) -> Map<String, Value> {
    params["config"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| *key == "mcp_servers" || key.starts_with("mcp_servers."))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// Admission identity covers tool authority, runtime Shell identity, inference profiles and native policy.
pub(super) fn thread_context_configuration(params: &Value) -> Map<String, Value> {
    use sha2::{Digest, Sha256};
    let mut configuration = mcp_thread_configuration(params);
    configuration.extend(
        params["config"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| key.starts_with("agents."))
            .map(|(key, value)| (key.clone(), value.clone())),
    );
    for key in [
        "web_search",
        "features.multi_agent",
        "features.multi_agent_v2",
        "features.multi_agent_v2.root_agent_usage_hint_text",
        "features.multi_agent_v2.multi_agent_mode_hint_text",
        "features.multi_agent_v2.usage_hint_text",
    ] {
        if let Some(value) = params["config"].get(key) {
            configuration.insert(key.into(), value.clone());
        }
    }
    if let Some(instructions) = params["developerInstructions"].as_str() {
        configuration.insert(
            "developerInstructions.sha256".into(),
            json!(format!("{:x}", Sha256::digest(instructions.as_bytes()))),
        );
    }
    // Record shell credentials without retaining the credential itself in the
    // in-memory configuration record.
    for (field, config_key) in [
        (
            "turnBrokerIdentity.sha256",
            "shell_environment_policy.set.WEGENT_TURN_BROKER_TOKEN",
        ),
        (
            "runtimeShellIdentity.sha256",
            "shell_environment_policy.set.WEGENT_RUNTIME_AUTH_TOKEN",
        ),
        (
            "taskShellIdentity.sha256",
            "shell_environment_policy.set.AUTH_TOKEN",
        ),
        // An already loaded thread ignores new shell overrides on resume.
        (
            "pluginBrokerIdentity.sha256",
            "shell_environment_policy.set.WEGENT_PLUGIN_AUTH_BROKER_TOKEN",
        ),
    ] {
        if let Some(token) = params["config"][config_key].as_str() {
            configuration.insert(
                field.into(),
                json!(format!("{:x}", Sha256::digest(token.as_bytes()))),
            );
        }
    }
    if let Some(token) = params["config"]["shell_environment_policy.set.AUTH_TOKEN"].as_str() {
        if let Some(claims) = task_token_claims(token) {
            if let Some(expires_at) = claims.get("exp").and_then(Value::as_i64) {
                configuration.insert("taskShellIdentity.expires_at".into(), json!(expires_at));
            }
            let authorization = claims
                .into_iter()
                .filter(|(key, _)| !TASK_TOKEN_VOLATILE_CLAIMS.contains(&key.as_str()))
                .collect::<BTreeMap<_, _>>();
            configuration.insert(
                "taskShellIdentity.authorization_sha256".into(),
                json!(format!(
                    "{:x}",
                    Sha256::digest(
                        serde_json::to_vec(&authorization)
                            .expect("Task token authorization claims serialize")
                    )
                )),
            );
        }
    }
    let providers: Map<String, Value> = params["config"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| key.starts_with("model_providers."))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if !providers.is_empty() || params.get("modelProvider").is_some() {
        configuration.insert(
            "inferenceProfile.sha256".into(),
            json!(format!(
                "{:x}",
                Sha256::digest(
                    serde_json::to_vec(
                        &json!({"provider":params["modelProvider"],"profiles":providers})
                    )
                    .expect("JSON inference profiles serialize")
                )
            )),
        );
    }
    configuration
}

// Record configuration keys without logging credentials, URLs, or context handles.
fn changed_mcp_paths(previous: Option<&Value>, desired: Option<&Value>) -> Vec<String> {
    fn collect(
        previous: Option<&Value>,
        desired: Option<&Value>,
        path: &str,
        depth: usize,
        paths: &mut Vec<String>,
    ) {
        if previous == desired || paths.len() == 16 {
            return;
        }
        if depth < 4 {
            if let (Some(previous), Some(desired)) = (
                previous.and_then(Value::as_object),
                desired.and_then(Value::as_object),
            ) {
                for key in previous
                    .keys()
                    .chain(desired.keys())
                    .collect::<BTreeSet<_>>()
                {
                    if paths.len() == 16 {
                        break;
                    }
                    let segment = key
                        .chars()
                        .take(80)
                        .map(|ch| {
                            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
                                ch
                            } else {
                                '?'
                            }
                        })
                        .collect::<String>();
                    collect(
                        previous.get(key),
                        desired.get(key),
                        &format!("{path}.{segment}"),
                        depth + 1,
                        paths,
                    );
                }
                return;
            }
        }
        paths.push(path.to_owned());
    }
    let mut paths = Vec::new();
    collect(previous, desired, "mcp_servers", 0, &mut paths);
    paths
}

pub(super) fn thread_reload_decision_fields(
    thread_id: &str,
    previous: Option<&Map<String, Value>>,
    desired: &Map<String, Value>,
) -> Vec<(&'static str, String)> {
    let changed = |key: &str| previous.and_then(|config| config.get(key)) != desired.get(key);
    vec![
        ("thread_id", thread_id.to_owned()),
        (
            "previous_configuration_known",
            previous.is_some().to_string(),
        ),
        ("mcp_servers_changed", changed("mcp_servers").to_string()),
        (
            "mcp_changed_paths",
            changed_mcp_paths(
                previous.and_then(|config| config.get("mcp_servers")),
                desired.get("mcp_servers"),
            )
            .join(","),
        ),
        (
            "runtime_shell_identity_changed",
            changed("runtimeShellIdentity.sha256").to_string(),
        ),
        (
            "plugin_broker_identity_changed",
            changed("pluginBrokerIdentity.sha256").to_string(),
        ),
        (
            "task_shell_identity_changed",
            changed("taskShellIdentity.sha256").to_string(),
        ),
        (
            "task_authorization_changed",
            changed("taskShellIdentity.authorization_sha256").to_string(),
        ),
        (
            "previous_task_expires_at",
            previous
                .and_then(|config| config.get("taskShellIdentity.expires_at"))
                .map(|value| value.to_string())
                .unwrap_or_default(),
        ),
        (
            "desired_task_expires_at",
            desired
                .get("taskShellIdentity.expires_at")
                .map(|value| value.to_string())
                .unwrap_or_default(),
        ),
        (
            "developer_instructions_changed",
            changed("developerInstructions.sha256").to_string(),
        ),
        (
            "inference_profile_changed",
            changed("inferenceProfile.sha256").to_string(),
        ),
    ]
}

pub(super) fn log_thread_credential_record(thread_id: &str, configuration: &Map<String, Value>) {
    if std::env::var_os("VITE_WEWORK_E2E").is_none()
        && std::env::var_os("WEWORK_E2E_MODEL_API_KEY").is_none()
    {
        return;
    }
    let Some(fingerprint) = configuration
        .get("taskShellIdentity.sha256")
        .and_then(Value::as_str)
    else {
        return;
    };
    log_executor_event(
        "codex thread credential recorded",
        &[
            ("thread_id", thread_id.to_owned()),
            ("task_shell_identity_sha256", fingerprint.to_owned()),
        ],
    );
}

pub(super) fn config_reload_resume_thread_id<'a>(
    thread_plan: &'a CodexThreadPlan,
    request: &ExecutionRequest,
    loaded: Option<&Map<String, Value>>,
) -> Option<&'a str> {
    let CodexThreadStart::Request {
        operation: "thread/resume",
        params,
    } = &thread_plan.start
    else {
        return None;
    };
    let desired = thread_context_configuration(params);
    let context_reload =
        thread_context_reload_required(loaded, &desired, chrono::Utc::now().timestamp());
    (context_reload
        || crate::runtime_work::stand_in_requires_confirmation(request)
        || crate::runtime_work::external_work_kind(request).is_some())
    .then(|| params.get("threadId").and_then(Value::as_str))
    .flatten()
}

pub(super) fn thread_context_reload_required(
    previous: Option<&Map<String, Value>>,
    desired: &Map<String, Value>,
    now: i64,
) -> bool {
    let Some(previous) = previous else {
        return true;
    };
    !non_task_identity_configuration_matches(previous, desired)
        || task_identity_reload_required(previous, desired, now)
}

fn non_task_identity_configuration_matches(
    previous: &Map<String, Value>,
    desired: &Map<String, Value>,
) -> bool {
    let previous_non_task = previous
        .iter()
        .filter(|(key, _)| !key.starts_with("taskShellIdentity."));
    let desired_non_task = desired
        .iter()
        .filter(|(key, _)| !key.starts_with("taskShellIdentity."));
    previous_non_task.clone().count() == desired_non_task.clone().count()
        && previous_non_task
            .clone()
            .all(|(key, value)| desired.get(key) == Some(value))
}

pub(super) fn task_identity_configuration(
    configuration: &Map<String, Value>,
) -> Map<String, Value> {
    configuration
        .iter()
        .filter(|(key, _)| key.starts_with("taskShellIdentity."))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

pub(super) fn thread_context_configuration_after_resume(
    previous_task_identity: Option<&Map<String, Value>>,
    mut desired: Map<String, Value>,
    thread_reloaded: bool,
) -> Map<String, Value> {
    if thread_reloaded {
        return desired;
    }
    let Some(previous_task_identity) = previous_task_identity else {
        return desired;
    };
    desired.retain(|key, _| !key.starts_with("taskShellIdentity."));
    desired.extend(previous_task_identity.clone());
    desired
}

fn task_identity_reload_required(
    previous: &Map<String, Value>,
    desired: &Map<String, Value>,
    now: i64,
) -> bool {
    let previous_identity = previous.get("taskShellIdentity.sha256");
    let desired_identity = desired.get("taskShellIdentity.sha256");
    if desired_identity.is_none() {
        return previous_identity.is_some()
            || previous.contains_key("taskShellIdentity.authorization_sha256");
    }
    let Some(previous_identity) = previous_identity else {
        return true;
    };
    let Some(desired_identity) = desired_identity else {
        return true;
    };
    let previous_authorization = previous.get("taskShellIdentity.authorization_sha256");
    let desired_authorization = desired.get("taskShellIdentity.authorization_sha256");
    if previous_authorization != desired_authorization
        && (previous_authorization.is_some() || desired_authorization.is_some())
    {
        return true;
    }
    if previous_identity == desired_identity {
        // Reloading the same token cannot extend it or improve its authorization.
        return false;
    }
    previous
        .get("taskShellIdentity.expires_at")
        .and_then(Value::as_i64)
        .map(|expires_at| expires_at <= now + TASK_TOKEN_RENEWAL_SKEW_SECONDS)
        .unwrap_or(true)
}

fn task_token_claims(token: &str) -> Option<Map<String, Value>> {
    use base64::{
        engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
        Engine,
    };

    let payload = token.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice::<Value>(&decoded)
        .ok()?
        .as_object()
        .cloned()
}

impl CodexAppServerClient {
    #[cfg(test)]
    pub(super) async fn prepare_thread_admission(
        &self,
        plan: &CodexThreadPlan,
        request: &ExecutionRequest,
        launch_config: &CodexLaunchConfig,
    ) -> Result<Option<tokio::sync::OwnedMutexGuard<()>>, String> {
        self.prepare_thread_admission_with_decision(plan, request, launch_config)
            .await
            .map(|(admission, _)| admission)
    }

    pub(super) async fn prepare_thread_admission_with_decision(
        &self,
        plan: &CodexThreadPlan,
        request: &ExecutionRequest,
        launch_config: &CodexLaunchConfig,
    ) -> Result<(Option<tokio::sync::OwnedMutexGuard<()>>, bool), String> {
        if let CodexThreadStart::Direct(thread_id) = &plan.start {
            let gate = self.thread_lifecycle_gate(thread_id).await;
            let _guard = gate.lock().await;
            let desired = thread_context_configuration(&json!({"developerInstructions":
                effective_instructions::native_instructions(request, launch_config)}));
            let state = self.state.lock().await;
            if state
                .thread_context_configurations
                .get(thread_id)
                .and_then(|current| current.get("developerInstructions.sha256"))
                .is_some_and(|current| Some(current) != desired.get("developerInstructions.sha256"))
            {
                return Err("The loaded temporary session's runtime instructions changed. Open a new temporary session to apply them; the existing history was preserved.".into());
            }
            return Ok((None, false));
        }
        let Some(thread_id) = thread_id_to_activate_before_start(plan) else {
            return Ok((None, false));
        };
        let gate = self.thread_lifecycle_gate(thread_id).await;
        let changed = Arc::clone(&self.state.lock().await.thread_activity_changed);
        let shutdown_requested = self.state.shutdown_flag();
        with_rpc_timeout_or_shutdown(
            "thread admission",
            codex_rpc_timeout_seconds(),
            &shutdown_requested,
            async {
                loop {
                    let notified = changed.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let guard = Arc::clone(&gate).lock_owned().await;
                    // Goal continuation eligibility protects idle restarts, but its
                    // next turn may require this resume before it can start.
                    let active = {
                        let state = self.state.lock().await;
                        state.ensure_process_start_allowed()?;
                        state.thread_has_active_turn(thread_id)
                    };
                    if active
                        && matches!(
                            plan.start,
                            CodexThreadStart::Request {
                                operation: "thread/resume",
                                ..
                            }
                        )
                    {
                        drop(guard);
                        notified.await;
                        continue;
                    }
                    let (reloaded, diagnostics) = {
                        let state = self.state.lock().await;
                        let loaded = state.thread_context_configurations.get(thread_id);
                        let reloaded =
                            config_reload_resume_thread_id(plan, request, loaded).is_some();
                        let diagnostics = if reloaded
                            && (std::env::var_os("VITE_WEWORK_E2E").is_some()
                                || std::env::var_os("WEWORK_E2E_MODEL_API_KEY").is_some())
                        {
                            if let CodexThreadStart::Request { params, .. } = &plan.start {
                                let desired = thread_context_configuration(params);
                                Some(thread_reload_decision_fields(thread_id, loaded, &desired))
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        (reloaded, diagnostics)
                    };
                    if reloaded {
                        if let Some(diagnostics) = diagnostics {
                            log_executor_event(
                                "codex thread admission requires unloading",
                                &diagnostics,
                            );
                        }
                        if let Err(error) = self
                            .release_thread_subscription_under_admission(thread_id, true)
                            .await
                        {
                            if !super::is_codex_cloud_config_error(&error) {
                                return Err(error);
                            }
                            // Resume owns recovery when cloud configuration prevented unloading.
                            log_executor_event(
                                "codex thread unsubscribe skipped after cloud config failure",
                                &[("thread_id", thread_id.to_owned()), ("error", error)],
                            );
                        }
                    }
                    self.mark_thread_active_under_admission(thread_id).await;
                    return Ok((Some(guard), reloaded));
                }
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_shell_identity_changes_reload_the_same_resume_thread() {
        for config_key in [
            "shell_environment_policy.set.WEGENT_TURN_BROKER_TOKEN",
            "shell_environment_policy.set.WEGENT_RUNTIME_AUTH_TOKEN",
            "shell_environment_policy.set.WEGENT_PLUGIN_AUTH_BROKER_TOKEN",
        ] {
            assert_shell_identity_reload(config_key);
        }
    }

    fn assert_shell_identity_reload(config_key: &str) {
        let thread_id = "thread-1";
        let request = ExecutionRequest::default();
        let params = json!({"threadId": thread_id, "config": {}});
        let mut loaded = thread_context_configuration(&params);

        for (step, token, reload) in [
            ("absent", None, false),
            ("added", Some("synthetic-runtime-first"), true),
            ("unchanged", Some("synthetic-runtime-first"), false),
            ("rotated", Some("synthetic-runtime-second"), true),
            ("removed", None, true),
            ("still absent", None, false),
        ] {
            let mut params = params.clone();
            if let Some(token) = token {
                params["config"][config_key] = json!(token);
            }
            let desired = thread_context_configuration(&params);
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params,
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
                reload.then_some(thread_id),
                "{step}"
            );
            if let Some(token) = token {
                assert!(
                    !serde_json::to_string(&desired).unwrap().contains(token),
                    "{step}"
                );
            }
            loaded = desired;
        }
    }

    #[test]
    fn task_token_rotation_waits_for_the_loaded_token_to_expire() {
        let thread_id = "thread-1";
        let config_key = "shell_environment_policy.set.AUTH_TOKEN";
        let request = ExecutionRequest::default();
        let now = chrono::Utc::now().timestamp();

        for (step, previous_exp, expected_reload) in [
            ("loaded token still valid", now + 7200, false),
            ("loaded token expired", now - 1, true),
            ("loaded token inside renewal window", now + 120, true),
        ] {
            let previous_token = synthetic_task_token(previous_exp);
            let desired_token = synthetic_task_token(now + 86_400);
            let loaded_params = json!({
                "threadId": thread_id,
                "config": {(config_key): previous_token.clone()},
            });
            let loaded = thread_context_configuration(&loaded_params);
            let desired_params = json!({
                "threadId": thread_id,
                "config": {(config_key): desired_token.clone()},
            });
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params: desired_params,
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
                expected_reload.then_some(thread_id),
                "{step}"
            );
            let saved = serde_json::to_string(&loaded).unwrap();
            assert!(!saved.contains(&previous_token), "{step}");
            assert!(!saved.contains(&desired_token), "{step}");
        }
    }

    #[test]
    fn task_authorization_changes_reload_before_expiry() {
        let thread_id = "thread-1";
        let config_key = "shell_environment_policy.set.AUTH_TOKEN";
        let now = chrono::Utc::now().timestamp();
        let loaded = thread_context_configuration(&json!({
            "threadId": thread_id,
            "config": {(config_key): synthetic_task_token_with_role(now + 86_400, "manager")},
        }));
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: json!({
                    "threadId": thread_id,
                    "config": {(config_key): synthetic_task_token_with_role(now + 86_400, "executor")},
                }),
            },
            resume_requested: true,
            fork_requested: false,
        };

        assert_eq!(
            config_reload_resume_thread_id(&plan, &ExecutionRequest::default(), Some(&loaded)),
            Some(thread_id)
        );
    }

    #[test]
    fn identical_task_token_does_not_reload_inside_the_renewal_window() {
        let thread_id = "thread-1";
        let config_key = "shell_environment_policy.set.AUTH_TOKEN";
        let token = synthetic_task_token(chrono::Utc::now().timestamp() + 120);
        let params = json!({
            "threadId": thread_id,
            "config": {(config_key): token},
        });
        let loaded = thread_context_configuration(&params);
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params,
            },
            resume_requested: true,
            fork_requested: false,
        };

        assert_eq!(
            config_reload_resume_thread_id(&plan, &ExecutionRequest::default(), Some(&loaded)),
            None
        );
    }

    #[test]
    fn removing_task_identity_reloads_the_same_resume_thread() {
        let thread_id = "thread-1";
        let config_key = "shell_environment_policy.set.AUTH_TOKEN";
        let now = chrono::Utc::now().timestamp();
        let loaded_params = json!({
            "threadId": thread_id,
            "config": {(config_key): synthetic_task_token(now + 3600)},
        });
        let loaded = thread_context_configuration(&loaded_params);
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: json!({"threadId": thread_id, "config": {}}),
            },
            resume_requested: true,
            fork_requested: false,
        };
        assert_eq!(
            config_reload_resume_thread_id(&plan, &ExecutionRequest::default(), Some(&loaded)),
            Some(thread_id)
        );
    }

    #[test]
    fn resume_without_reload_preserves_the_task_identity_loaded_by_native() {
        let previous_token = synthetic_task_token(1_800_000_000);
        let previous = thread_context_configuration(&json!({
            "threadId": "thread-1",
            "config": {
                "shell_environment_policy.set.AUTH_TOKEN": previous_token,
                "mcp_servers.old": {"url": "old"},
            },
        }));
        let previous_task_identity = task_identity_configuration(&previous);
        let mut preserved = previous.clone();
        for (index, expires_at) in [1_800_086_400, 1_800_172_800].into_iter().enumerate() {
            let desired = thread_context_configuration(&json!({
                "threadId": "thread-1",
                "config": {
                    "shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(expires_at),
                    (format!("mcp_servers.turn-{index}")): {"url": "current"},
                },
            }));
            preserved = thread_context_configuration_after_resume(
                Some(&previous_task_identity),
                desired,
                false,
            );
            assert_eq!(
                preserved.get("taskShellIdentity.sha256"),
                previous.get("taskShellIdentity.sha256")
            );
            assert_eq!(
                preserved.get("taskShellIdentity.expires_at"),
                previous.get("taskShellIdentity.expires_at")
            );
            assert_eq!(
                preserved.get("taskShellIdentity.authorization_sha256"),
                previous.get("taskShellIdentity.authorization_sha256")
            );
        }
        assert!(!preserved.contains_key("mcp_servers.old"));
        assert!(preserved.contains_key("mcp_servers.turn-1"));

        let desired = thread_context_configuration(&json!({
            "threadId": "thread-1",
            "config": {"shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(1_800_259_200)},
        }));
        let reloaded = thread_context_configuration_after_resume(
            Some(&previous_task_identity),
            desired.clone(),
            true,
        );
        assert_eq!(reloaded, desired);
    }

    fn synthetic_task_token(expires_at: i64) -> String {
        synthetic_task_token_with_role(expires_at, "executor")
    }

    fn synthetic_task_token_with_role(expires_at: i64, dispatch_role: &str) -> String {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

        let payload = URL_SAFE_NO_PAD.encode(
            json!({
                "task_id": 1,
                "subtask_id": 1,
                "user_id": 7,
                "dispatch_role": dispatch_role,
                "exp": expires_at,
                "marker": "synthetic-task-payload",
            })
            .to_string(),
        );
        format!("e30.{payload}.signature")
    }

    #[test]
    fn issue_delegation_policy_changes_and_removal_reload_an_existing_thread() {
        for key in [
            "root_agent_usage_hint_text",
            "multi_agent_mode_hint_text",
            "usage_hint_text",
        ] {
            let key = format!("features.multi_agent_v2.{key}");
            let mut params = json!({"threadId":"issue-thread", "config":{}});
            params["config"][&key] = json!("previous policy");
            let previous = thread_context_configuration(&params);
            params["config"][&key] = json!("delegate assigned Issue work");
            let updated = thread_context_configuration(&params);
            let plan = |params| CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params,
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(
                    &plan(params.clone()),
                    &ExecutionRequest::default(),
                    Some(&previous)
                ),
                Some("issue-thread")
            );
            assert_eq!(
                config_reload_resume_thread_id(
                    &plan(params.clone()),
                    &ExecutionRequest::default(),
                    Some(&updated)
                ),
                None
            );
            params["config"].as_object_mut().unwrap().remove(&key);
            assert_eq!(
                config_reload_resume_thread_id(
                    &plan(params),
                    &ExecutionRequest::default(),
                    Some(&updated)
                ),
                Some("issue-thread")
            );
        }
    }

    #[test]
    fn inference_profile_changes_and_removal_require_native_reload() {
        let params = json!({"threadId":"thread-1","modelProvider":"~", "config":{
            "model_providers.~":{"name":"OpenAI","base_url":"http://localhost/discovery","experimental_bearer_token":"synthetic"}
        }});
        let loaded = thread_context_configuration(&params);
        assert!(!serde_json::to_string(&loaded)
            .unwrap()
            .contains("synthetic"));
        assert!(!serde_json::to_string(&loaded)
            .unwrap()
            .contains("localhost"));
        let mut native = params.clone();
        native["config"]["model_providers.~"] =
            json!({"name":"OpenAI","requires_openai_auth":true});
        let mut different_provider = params.clone();
        different_provider["modelProvider"] = json!("another");
        let mut search_disabled = params.clone();
        search_disabled["config"]["web_search"] = json!("disabled");
        for desired in [
            native,
            different_provider,
            search_disabled,
            json!({"threadId":"thread-1"}),
        ] {
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params: desired,
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &ExecutionRequest::default(), Some(&loaded)),
                Some("thread-1")
            );
        }
        assert_eq!(loaded, thread_context_configuration(&params));
    }

    #[test]
    fn resumes_reload_changed_removed_or_unknown_mcp_configuration() {
        let params = json!({"threadId":"thread-1", "config": {
            "mcp_servers.wework_space.url":"http://localhost/mcp",
            "mcp_servers.wework_space.http_headers.X-Wework-Mcp-Context":"context-1"
        }});
        let loaded = mcp_thread_configuration(&params);
        let request = ExecutionRequest::default();
        for (params, previous, expected) in [
            (params.clone(), Some(&loaded), None),
            (params.clone(), None, Some("thread-1")),
            (
                json!({"threadId":"thread-1", "config": {}}),
                Some(&loaded),
                Some("thread-1"),
            ),
            (
                json!({"threadId":"thread-1", "config": {
                    "mcp_servers.wework_space.url":"http://localhost/mcp",
                    "mcp_servers.wework_space.http_headers.X-Wework-Mcp-Context":"context-2"
                }}),
                Some(&loaded),
                Some("thread-1"),
            ),
        ] {
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params,
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, previous),
                expected
            );
        }
    }

    #[tokio::test]
    async fn stopping_a_process_forgets_loaded_mcp_configuration() {
        let mut state = CodexAppServerSharedState::default();
        state
            .thread_context_configurations
            .insert("thread-1".into(), Map::new());
        stop_codex_app_server_process(&mut state, None).await;
        assert!(state.thread_context_configurations.is_empty());
    }

    #[test]
    fn collaboration_changes_reload_the_native_agent_family_before_resume() {
        let mut loaded = json!({"threadId":"thread-1", "config":{
            "agents.enabled":false, "features.multi_agent":false, "features.multi_agent_v2":false
        }});
        let previous = thread_context_configuration(&loaded);
        let request = ExecutionRequest::default();
        for key in [
            "agents.enabled",
            "features.multi_agent",
            "features.multi_agent_v2",
        ] {
            loaded["config"][key] = json!(true);
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params: loaded.clone(),
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, Some(&previous)),
                Some("thread-1")
            );
            let current = thread_context_configuration(&loaded);
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, Some(&current)),
                None
            );
            loaded["config"][key] = json!(false);
        }
    }

    #[test]
    fn coordinate_role_changes_reload_the_same_native_thread() {
        let config_key = "agents.reviewer.config_file";
        let mut params = json!({
            "threadId": "thread-1",
            "developerInstructions": "Team roles: reviewer",
            "config": { (config_key): "/roles/original.toml" },
        });
        let loaded = thread_context_configuration(&params);
        let request = ExecutionRequest::default();
        for (file, expected) in [
            (Some("/roles/original.toml"), None),
            (Some("/roles/updated.toml"), Some("thread-1")),
            (None, Some("thread-1")),
        ] {
            let config = params["config"].as_object_mut().unwrap();
            if let Some(file) = file {
                config.insert(config_key.into(), json!(file));
            } else {
                config.remove(config_key);
            }
            let plan = CodexThreadPlan {
                start: CodexThreadStart::Request {
                    operation: "thread/resume",
                    params: params.clone(),
                },
                resume_requested: true,
                fork_requested: false,
            };
            assert_eq!(
                config_reload_resume_thread_id(&plan, &request, Some(&loaded)),
                expected
            );
        }
    }

    #[test]
    fn native_unload_has_no_second_idle_cache_after_the_host_releases_a_thread() {
        let launch = persistent_codex_app_server_launch_config(
            &CodexLaunchConfig::default(),
            Some(TEST_CODEX_ROUTER_URL),
        );
        assert!(launch
            .config_overrides
            .contains(&"thread_unload_delay_secs=0".to_owned()));
    }

    #[tokio::test]
    async fn concurrent_resumes_keep_grants_and_active_turns_serialized() {
        use futures_util::task::noop_waker;
        use std::{future::Future, task::Context};

        let _environment = LaunchEnvironment::new();
        let _activation = crate::services::capability_activation::activate().await;
        ensure_codex_mcp_endpoints().await.unwrap();
        let mut client = CodexAppServerClient::new("mcp-concurrent-admission");
        client.state = SharedCodexState::new(CodexAppServerSharedState::default());
        let mut child = super::super::tests::spawn_idle_app_server_child();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let notifications = CodexNotificationHub::new();
        client.state.lock().await.process = Some(CodexAppServerProcess {
            stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
            child,
            pending: Arc::clone(&pending),
            notifications: notifications.clone(),
            reader_task: tokio::spawn(async {}),
        });
        client.state.lock().await.process_environment =
            client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        let plan = |grant| CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: json!({"threadId":"thread-1", "config": {
                    "mcp_servers.test.http_headers.context": grant
                }}),
            },
            resume_requested: true,
            fork_requested: false,
        };
        let first_plan = plan("first");
        let second_plan = plan("second");
        let request = ExecutionRequest::default();
        let waker = noop_waker();
        let mut context = Context::from_waker(&waker);
        let launch = CodexLaunchConfig::default();
        let mut first = Box::pin(client.prepare_thread_admission(&first_plan, &request, &launch));
        let mut second = Box::pin(client.prepare_thread_admission(&second_plan, &request, &launch));
        assert!(first.as_mut().poll(&mut context).is_pending());
        assert!(second.as_mut().poll(&mut context).is_pending());
        let responses = std::mem::take(&mut *pending.lock().await);
        assert_eq!(responses.len(), 1);
        for (_, response) in responses {
            response
                .sender
                .send(Ok(json!({"status":"unsubscribed"})))
                .unwrap();
        }
        assert!(first.as_mut().poll(&mut context).is_pending());
        notifications
            .send(json!({"method":"thread/closed","params":{"threadId":"thread-1"}}))
            .await;
        let admission = first.await.unwrap().unwrap();
        assert!(second.as_mut().poll(&mut context).is_pending());
        client
            .state
            .lock()
            .await
            .thread_context_configurations
            .insert(
                "thread-1".into(),
                mcp_thread_configuration(match &first_plan.start {
                    CodexThreadStart::Request { params, .. } => params,
                    _ => unreachable!(),
                }),
            );
        drop(admission);
        assert!(second.as_mut().poll(&mut context).is_pending());
        assert!(
            pending.lock().await.is_empty(),
            "Active owners must not be unsubscribed"
        );
        client.finish_thread_activity("thread-1", true).await;
        assert!(second.as_mut().poll(&mut context).is_pending());
        let responses = std::mem::take(&mut *pending.lock().await);
        assert_eq!(responses.len(), 1);
        for (_, response) in responses {
            response
                .sender
                .send(Ok(json!({"status":"unsubscribed"})))
                .unwrap();
        }
        assert!(second.as_mut().poll(&mut context).is_pending());
        notifications
            .send(json!({"method":"thread/closed","params":{"threadId":"thread-1"}}))
            .await;
        drop(second.await.unwrap().unwrap());
        client.finish_thread_activity("thread-1", true).await;
        client.restart().await;
    }

    #[tokio::test]
    async fn admission_decision_returns_the_task_identity_reload_it_used() {
        let mut client = CodexAppServerClient::new("mcp-task-token-admission");
        client.state = SharedCodexState::new(CodexAppServerSharedState::default());
        let now = chrono::Utc::now().timestamp();
        let previous_params = json!({
            "threadId": "thread-1",
            "config": {"shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(now + 7200)},
        });
        client
            .state
            .lock()
            .await
            .thread_context_configurations
            .insert(
                "thread-1".into(),
                thread_context_configuration(&previous_params),
            );
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: json!({
                    "threadId": "thread-1",
                    "config": {"shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(now + 86_400)},
                }),
            },
            resume_requested: true,
            fork_requested: false,
        };

        let (admission, reloaded) = client
            .prepare_thread_admission_with_decision(
                &plan,
                &ExecutionRequest::default(),
                &CodexLaunchConfig::default(),
            )
            .await
            .unwrap();

        assert!(!reloaded);
        drop(admission);
    }

    #[tokio::test]
    async fn expired_task_identity_waits_for_native_unload_before_resume() {
        use futures_util::task::noop_waker;
        use std::{future::Future, task::Context};

        let _environment = LaunchEnvironment::new();
        let _activation = crate::services::capability_activation::activate().await;
        ensure_codex_mcp_endpoints().await.unwrap();
        let mut client = CodexAppServerClient::new("mcp-expired-task-admission");
        client.state = SharedCodexState::new(CodexAppServerSharedState::default());
        let mut child = super::super::tests::spawn_idle_app_server_child();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let notifications = CodexNotificationHub::new();
        client.state.lock().await.process = Some(CodexAppServerProcess {
            stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
            child,
            pending: Arc::clone(&pending),
            notifications: notifications.clone(),
            reader_task: tokio::spawn(async {}),
        });
        client.state.lock().await.process_environment =
            client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        let now = chrono::Utc::now().timestamp();
        client
            .state
            .lock()
            .await
            .thread_context_configurations
            .insert(
                "thread-1".into(),
                thread_context_configuration(&json!({
                    "threadId": "thread-1",
                    "config": {"shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(now - 1)},
                })),
            );
        let plan = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: json!({
                    "threadId": "thread-1",
                    "config": {"shell_environment_policy.set.AUTH_TOKEN": synthetic_task_token(now + 86_400)},
                }),
            },
            resume_requested: true,
            fork_requested: false,
        };
        let waker = noop_waker();
        let mut context = Context::from_waker(&waker);
        let request = ExecutionRequest::default();
        let launch = CodexLaunchConfig::default();
        let mut admission =
            Box::pin(client.prepare_thread_admission_with_decision(&plan, &request, &launch));
        assert!(admission.as_mut().poll(&mut context).is_pending());
        let responses = std::mem::take(&mut *pending.lock().await);
        assert_eq!(responses.len(), 1);
        for (_, response) in responses {
            response
                .sender
                .send(Ok(json!({"status":"unsubscribed"})))
                .unwrap();
        }
        assert!(admission.as_mut().poll(&mut context).is_pending());
        assert!(!client
            .state
            .lock()
            .await
            .thread_context_configurations
            .contains_key("thread-1"));
        notifications
            .send(json!({"method":"thread/closed","params":{"threadId":"thread-1"}}))
            .await;
        let (admission, reloaded) = admission.await.unwrap();
        assert!(reloaded);
        drop(admission);
        client.finish_thread_activity("thread-1", true).await;
        client.restart().await;
    }

    #[tokio::test]
    async fn changed_mcp_grants_wait_for_native_close_not_only_unsubscribe_acknowledgement() {
        use futures_util::task::noop_waker;
        use std::{future::Future, task::Context};

        let _environment = LaunchEnvironment::new();
        let _activation = crate::services::capability_activation::activate().await;
        ensure_codex_mcp_endpoints().await.unwrap();
        let mut client = CodexAppServerClient::new("mcp-close-barrier");
        client.state = SharedCodexState::new(CodexAppServerSharedState::default());
        let mut child = super::super::tests::spawn_idle_app_server_child();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let notifications = CodexNotificationHub::new();
        client.state.lock().await.process = Some(CodexAppServerProcess {
            stdin: Arc::new(Mutex::new(child.stdin.take().unwrap())),
            child,
            pending: Arc::clone(&pending),
            notifications: notifications.clone(),
            reader_task: tokio::spawn(async {}),
        });
        client.state.lock().await.process_environment =
            client.process_environment(&BTreeMap::new(), &BTreeMap::new());
        let waker = noop_waker();
        let mut context = Context::from_waker(&waker);
        let mut release = Box::pin(client.release_thread_subscription_until("thread-1", true));
        assert!(release.as_mut().poll(&mut context).is_pending());
        let responses = std::mem::take(&mut *pending.lock().await);
        assert_eq!(responses.len(), 1);
        for (_, response) in responses {
            response
                .sender
                .send(Ok(json!({"status":"unsubscribed"})))
                .unwrap();
        }
        assert!(
            release.as_mut().poll(&mut context).is_pending(),
            "An unsubscribe acknowledgement does not prove the stale MCP pool was unloaded"
        );
        notifications
            .send(json!({"method":"thread/closed","params":{"threadId":"another-thread"}}))
            .await;
        assert!(release.as_mut().poll(&mut context).is_pending());
        let mut admission = Box::pin(client.mark_thread_active("thread-1"));
        assert!(
            admission.as_mut().poll(&mut context).is_pending(),
            "A resumed turn cannot overtake Native teardown"
        );
        notifications
            .send(json!({"method":"thread/closed","params":{"threadId":"thread-1"}}))
            .await;
        release.await.unwrap();
        admission.await;
        client.restart().await;
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn policy_changes_reload_resume_even_when_mcp_authority_is_unchanged() {
        let previous = json!({"threadId":"thread","developerInstructions":"Previous runtime policy","config":{"mcp_servers.tools.url":"http://localhost/mcp"}});
        let current = json!({"threadId":"thread","developerInstructions":"Current runtime policy","config":{"mcp_servers.tools.url":"http://localhost/mcp"}});
        let loaded = thread_context_configuration(&previous);
        let request = ExecutionRequest::default();
        let unchanged = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: previous,
            },
            resume_requested: true,
            fork_requested: false,
        };
        assert!(config_reload_resume_thread_id(&unchanged, &request, Some(&loaded)).is_none());
        let changed = CodexThreadPlan {
            start: CodexThreadStart::Request {
                operation: "thread/resume",
                params: current,
            },
            resume_requested: true,
            fork_requested: false,
        };
        assert_eq!(
            config_reload_resume_thread_id(&changed, &request, Some(&loaded)),
            Some("thread")
        );
    }

    #[tokio::test]
    async fn a_known_direct_policy_change_stops_without_rebuilding_or_blocking_legacy_unknown_threads(
    ) {
        let client = CodexAppServerClient::new("unused");
        let launch = CodexLaunchConfig::default();
        let mut request = ExecutionRequest {
            system_prompt: "Original policy".into(),
            ..Default::default()
        };
        let plan = codex_thread_plan(Some("temporary"), None, None, None, &request, &launch);
        assert!(client
            .prepare_thread_admission(&plan, &request, &launch)
            .await
            .unwrap()
            .is_none());
        let saved = thread_context_configuration(
            &json!({"developerInstructions":effective_instructions::native_instructions(&request,&launch)}),
        );
        client
            .state
            .lock()
            .await
            .thread_context_configurations
            .insert("temporary".into(), saved);
        assert!(client
            .prepare_thread_admission(&plan, &request, &launch)
            .await
            .unwrap()
            .is_none());
        request.system_prompt = "Changed policy".into();
        let error = client
            .prepare_thread_admission(&plan, &request, &launch)
            .await
            .unwrap_err();
        assert!(error.contains("runtime instructions changed"));
        assert!(client.state.lock().await.process.is_none());
    }
}
