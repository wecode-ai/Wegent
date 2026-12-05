// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Headless cloud connector app synchronization.
//!
//! Desktop Wework drives `runtime.connectors.configure` and
//! `runtime.connectors.apps.sync` from its Electron renderer. Headless cloud
//! and remote executors have no renderer, so this task runs the same sync flow
//! against the Wegent backend using the device's `wg-` API key and delegates
//! directly to `RuntimeWorkHandler::handle_runtime_rpc`.

use std::{
    collections::HashSet,
    future::pending,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    sync::{watch, Notify},
    task::JoinHandle,
    time::{sleep_until, Instant},
};

use crate::{
    agents::{backend_url::backend_http_client, runtime_capabilities::api_url},
    local::app_ipc::RuntimeWorkHandler,
    logging::{format_executor_log, log_executor_event, write_executor_error_line},
};

use super::LocalBackendConfig;

const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECTOR_REFRESH_MIN_DELAY_MS: i64 = 1_000;
const CONNECTOR_REFRESH_MIN_LEAD_MS: u64 = 1_000;
const CONNECTOR_REFRESH_MAX_LEAD_MS: u64 = 60_000;
const E2E_CONNECTOR_RENEWAL_INTERVAL_ENV: &str = "WEWORK_E2E_CONNECTOR_RENEWAL_INTERVAL_MS";

/// Guard that cancels the background cloud connector sync loop when dropped.
pub(super) struct RunningConnectorSync {
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl Drop for RunningConnectorSync {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        self.task.abort();
    }
}

#[derive(Debug, Deserialize)]
struct ConnectorTokenPayload {
    access_token: String,
    expires_in: i64,
}

struct SyncAttemptOutcome {
    configured_renewal_at: Option<Instant>,
    error: Option<String>,
}

/// Only headless cloud/remote executors without an external desktop broker run
/// the in-process connector sync loop.
pub(super) fn should_start_cloud_connector_sync(
    external_plugin_auth_broker: bool,
    device_type: &str,
    has_runtime_work_handler: bool,
) -> bool {
    !external_plugin_auth_broker
        && matches!(device_type, "cloud" | "remote")
        && has_runtime_work_handler
}

pub(super) fn start_cloud_connector_sync(
    external_plugin_auth_broker: bool,
    config: Arc<LocalBackendConfig>,
    runtime_work_handler: Option<Arc<dyn RuntimeWorkHandler>>,
    connection_status: Arc<AtomicBool>,
    trigger: Arc<Notify>,
) -> Option<RunningConnectorSync> {
    if !should_start_cloud_connector_sync(
        external_plugin_auth_broker,
        &config.device_type,
        runtime_work_handler.is_some(),
    ) {
        return None;
    }
    let handler = runtime_work_handler?;
    let (shutdown, shutdown_rx) = watch::channel(false);
    let task = tokio::spawn(run_connector_sync_loop(
        config,
        handler,
        connection_status,
        trigger,
        shutdown_rx,
    ));
    Some(RunningConnectorSync { shutdown, task })
}

pub(super) fn normalize_api_base_url(backend_url: &str) -> Result<String, String> {
    let url = api_url(backend_url, "/api")?;
    Ok(url.trim_end_matches('/').to_owned())
}

/// Delay until the next proactive token renewal before expiry:
/// `lead = min(60s, max(1s, expires_in / 5))`.
pub(super) fn connector_refresh_delay(
    now_ms: i64,
    expires_at_ms: i64,
    expires_in_seconds: u64,
) -> Duration {
    let lead_ms = (expires_in_seconds.saturating_mul(1_000) / 5)
        .clamp(CONNECTOR_REFRESH_MIN_LEAD_MS, CONNECTOR_REFRESH_MAX_LEAD_MS)
        as i64;
    let delay_ms = expires_at_ms
        .saturating_sub(lead_ms)
        .saturating_sub(now_ms)
        .max(CONNECTOR_REFRESH_MIN_DELAY_MS);
    Duration::from_millis(delay_ms as u64)
}

/// Bounded E2E override to observe proactive token renewal without waiting 14 minutes.
fn effective_connector_refresh_delay(default: Duration) -> Duration {
    let Some(milliseconds) = std::env::var(E2E_CONNECTOR_RENEWAL_INTERVAL_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
    else {
        return default;
    };
    let max_ms = u64::try_from(default.as_millis()).unwrap_or(u64::MAX);
    Duration::from_millis(milliseconds.clamp(1_000, max_ms.max(1_000)))
}

/// Fault-isolated retry backoff (`30s -> 60s -> 300s`).
pub(super) fn connector_retry_delay(consecutive_failures: u32) -> Duration {
    match consecutive_failures {
        0 | 1 => Duration::from_secs(30),
        2 => Duration::from_secs(60),
        _ => Duration::from_secs(300),
    }
}

/// Build the `runtime.connectors.apps.sync` `apps` array matching Wework's
/// `connectorAppSync.ts`.
pub(super) fn build_connector_app_sync_entries(installed: &Value, catalog: &[Value]) -> Vec<Value> {
    let mut entries = Vec::new();
    let mut seen_slugs = HashSet::new();

    if let Some(apps) = installed.get("apps").and_then(Value::as_array) {
        for app in apps {
            let enabled = app.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let callable = app
                .get("callable")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !(enabled && callable) {
                continue;
            }
            let Some(slug) = non_empty_str(app.get("slug")) else {
                continue;
            };
            if !seen_slugs.insert(slug.to_owned()) {
                continue;
            }
            let name = non_empty_str(app.get("runtime_name")).unwrap_or(slug);
            let description = app
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let tool_loading_mode = non_empty_str(app.get("tool_loading_mode")).unwrap_or("static");
            let tools = app
                .get("tool_summaries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            entries.push(json!({
                "slug": slug,
                "name": name,
                "description": description,
                "toolLoadingMode": tool_loading_mode,
                "tools": tools,
                "authorizationRequired": false,
            }));
        }
    }

    let pending = installed
        .get("authorization_required_apps")
        .and_then(Value::as_array);
    for app in pending.map_or(catalog, Vec::as_slice) {
        if pending.is_none()
            && (app.get("auth_type").and_then(Value::as_str) != Some("oauth2")
                || app.pointer("/connection/status").and_then(Value::as_str) == Some("connected"))
        {
            continue;
        }
        let Some(slug) = non_empty_str(app.get("slug")) else {
            continue;
        };
        if !seen_slugs.insert(slug.to_owned()) {
            continue;
        }
        let name = non_empty_str(app.get("name")).unwrap_or(slug);
        let description = app
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let tool_loading_mode = non_empty_str(app.get("tool_loading_mode")).unwrap_or("static");
        entries.push(json!({
            "slug": slug,
            "name": name,
            "description": description,
            "toolLoadingMode": tool_loading_mode,
            "tools": [],
            "authorizationRequired": true,
        }));
    }

    entries
}

async fn run_connector_sync_loop(
    config: Arc<LocalBackendConfig>,
    handler: Arc<dyn RuntimeWorkHandler>,
    connection_status: Arc<AtomicBool>,
    trigger: Arc<Notify>,
    mut shutdown: watch::Receiver<bool>,
) {
    let revision = AtomicU64::new(0);
    let mut consecutive_failures: u32 = 0;
    let mut token_renewal_at: Option<Instant> = None;
    let mut next_sync_at: Option<Instant> = None;

    loop {
        if *shutdown.borrow() {
            return;
        }

        enum Wake {
            Shutdown,
            Triggered,
            Timer,
        }

        let wake = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    Wake::Shutdown
                } else {
                    continue;
                }
            }
            _ = trigger.notified() => Wake::Triggered,
            _ = async {
                match next_sync_at {
                    Some(deadline) => sleep_until(deadline).await,
                    None => pending::<()>().await,
                }
            } => Wake::Timer,
        };

        if matches!(wake, Wake::Shutdown) {
            return;
        }
        if !connection_status.load(Ordering::Acquire) {
            next_sync_at = None;
            continue;
        }
        if matches!(wake, Wake::Triggered) {
            consecutive_failures = 0;
        }

        let outcome = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    return;
                }
                continue;
            }
            outcome = run_sync_attempt(&config, &handler, &revision) => outcome,
        };

        if let Some(renewal_at) = outcome.configured_renewal_at {
            token_renewal_at = Some(renewal_at);
        }

        if !connection_status.load(Ordering::Acquire) {
            next_sync_at = None;
            continue;
        }

        if let Some(error) = outcome.error {
            consecutive_failures = consecutive_failures.saturating_add(1);
            let now = Instant::now();
            let retry_delay = connector_retry_delay(consecutive_failures);
            let retry_at = now + retry_delay;
            next_sync_at = Some(match token_renewal_at {
                Some(renewal) if renewal > now => renewal.min(retry_at),
                _ => retry_at,
            });
            write_executor_error_line(&format_executor_log(
                "cloud connector sync failed",
                &[
                    ("error", error),
                    ("retry_delay_seconds", retry_delay.as_secs().to_string()),
                ],
            ));
        } else {
            consecutive_failures = 0;
            next_sync_at = token_renewal_at;
        }
    }
}

async fn run_sync_attempt(
    config: &LocalBackendConfig,
    handler: &Arc<dyn RuntimeWorkHandler>,
    revision: &AtomicU64,
) -> SyncAttemptOutcome {
    let sync_revision = revision.fetch_add(1, Ordering::AcqRel) + 1;
    let mut configured_renewal_at = None;

    let result = async {
        let auth_token = config.auth_token.trim();
        if auth_token.is_empty() {
            return Err("backend auth token is not configured".to_owned());
        }
        let api_base_url = normalize_api_base_url(&config.backend_url)?;
        let client = backend_http_client()?;

        let requested_at_ms = now_ms();
        let token = fetch_connector_token(&client, &api_base_url, auth_token).await?;
        let expires_in_seconds = u64::try_from(token.expires_in)
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| {
                "connector token response returned non-positive expires_in".to_owned()
            })?;
        let expires_at_ms = requested_at_ms.saturating_add(token.expires_in.saturating_mul(1_000));

        handler
            .handle_runtime_rpc(json!({
                "method": "runtime.connectors.configure",
                "payload": {
                    "apiBaseUrl": api_base_url,
                    "connectorToken": token.access_token,
                    "expiresAtMs": expires_at_ms,
                    "syncRevision": sync_revision,
                },
            }))
            .await
            .map_err(|error| {
                format!(
                    "runtime.connectors.configure failed ({}): {}",
                    error.code, error.message
                )
            })?;

        let renewal_delay = effective_connector_refresh_delay(connector_refresh_delay(
            now_ms(),
            expires_at_ms,
            expires_in_seconds,
        ));
        configured_renewal_at = Some(Instant::now() + renewal_delay);

        let installed = fetch_installed_apps(&client, &api_base_url, auth_token).await?;
        let catalog = if installed
            .get("authorization_required_apps")
            .is_some_and(Value::is_array)
        {
            Vec::new()
        } else {
            fetch_connector_apps(&client, &api_base_url, auth_token).await?
        };
        let apps = build_connector_app_sync_entries(&installed, &catalog);
        let app_count = apps.len();

        handler
            .handle_runtime_rpc(json!({
                "method": "runtime.connectors.apps.sync",
                "payload": {
                    "syncRevision": sync_revision,
                    "apps": apps,
                },
            }))
            .await
            .map_err(|error| {
                format!(
                    "runtime.connectors.apps.sync failed ({}): {}",
                    error.code, error.message
                )
            })?;

        log_executor_event(
            "cloud connector apps synchronized",
            &[
                ("app_count", app_count.to_string()),
                ("sync_revision", sync_revision.to_string()),
            ],
        );
        Ok(())
    }
    .await;

    SyncAttemptOutcome {
        configured_renewal_at,
        error: result.err(),
    }
}

async fn fetch_connector_token(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Result<ConnectorTokenPayload, String> {
    let url = format!("{api_base_url}/connector-runtime/token");
    let response = client
        .post(&url)
        .bearer_auth(auth_token)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| "connector token endpoint unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("connector token request returned {status}"));
    }
    let token = response
        .json::<ConnectorTokenPayload>()
        .await
        .map_err(|_| "connector token response was not valid JSON".to_owned())?;
    if token.access_token.trim().is_empty() {
        return Err("connector token response omitted access_token".to_owned());
    }
    Ok(token)
}

async fn fetch_installed_apps(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Result<Value, String> {
    let url = format!("{api_base_url}/apps/installed");
    let response = client
        .get(&url)
        .bearer_auth(auth_token)
        .header("X-Connector-Loading", "compact")
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| "installed connector apps endpoint unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "installed connector apps request returned {status}"
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|_| "installed connector apps response was not valid JSON".to_owned())
}

async fn fetch_connector_apps(
    client: &reqwest::Client,
    api_base_url: &str,
    auth_token: &str,
) -> Result<Vec<Value>, String> {
    let url = format!("{api_base_url}/connector-apps");
    let response = client
        .get(&url)
        .bearer_auth(auth_token)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| "connector catalog endpoint unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("connector catalog request returned {status}"));
    }
    response
        .json::<Value>()
        .await
        .map_err(|_| "connector catalog response was not valid JSON".to_owned())?
        .as_array()
        .cloned()
        .ok_or_else(|| "connector catalog response was not a JSON array".to_owned())
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "connector_sync_tests.rs"]
mod tests;
