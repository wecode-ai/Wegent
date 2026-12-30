use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    config::device::ConnectionConfig,
    logging::log_executor_event,
    protocol::ExecutionRequest,
    server::local_model_proxy::{upstream_from_model_config, GatewayCredentials},
};

use super::{backend_url::backend_identity_path, runtime_capabilities::api_url};

pub(crate) type ConnectionSnapshot = Arc<Mutex<Option<ConnectionConfig>>>;

pub(crate) struct GatewayVerification {
    pub(crate) connection: Option<ConnectionConfig>,
    pub(crate) cache: crate::server::local_model_proxy::GatewayOwnerCache,
}

const RESPONSES_GATEWAY: &str = "/api/runtime-work/llm-responses-proxy/responses";
const ACCOUNT_CHANGED: &str =
    "The saved model gateway's connected account or backend is no longer available";

/// Executor-owned proof. This is stored separately from incoming and exported task metadata.
#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct GatewayBinding {
    backend_url: String,
    request_url: String,
    user_id: i64,
    launch_digest: [u8; 32],
    model_id: Option<String>,
    routing_headers: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution: Option<String>,
}

impl std::fmt::Debug for GatewayBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayBinding").finish_non_exhaustive()
    }
}

fn gateway_path(format: &str) -> Option<&'static str> {
    match format {
        "openai-responses" => Some(RESPONSES_GATEWAY),
        "openai-chat-completions" => Some("/api/runtime-work/llm-responses-proxy/chat/completions"),
        "anthropic-messages" => Some("/api/runtime-work/llm-responses-proxy/messages"),
        _ => None,
    }
}

impl GatewayBinding {
    pub(crate) fn assigned_protocol(&self, name: &str) -> Option<&'static str> {
        if self.model_id.as_deref()? != name {
            return None;
        }
        [
            "openai-responses",
            "openai-chat-completions",
            "anthropic-messages",
        ]
        .into_iter()
        .find(|format| gateway_path(format).is_some_and(|path| self.request_url.ends_with(path)))
    }

    pub(crate) fn backend(&self) -> &str {
        &self.backend_url
    }

    pub(crate) async fn personal_credentials(
        &self,
        snapshot: &ConnectionSnapshot,
        config: &Value,
        task: &str,
        verified: Option<GatewayVerification>,
    ) -> Result<GatewayCredentials, String> {
        let connection = snapshot
            .lock()
            .map_err(|_| ACCOUNT_CHANGED)?
            .clone()
            .filter(|c| {
                c.backend_url == self.backend_url && c.authenticated_user_id == Some(self.user_id)
            })
            .ok_or(ACCOUNT_CHANGED)?;
        let upstream = upstream_from_model_config(config)?.ok_or(ACCOUNT_CHANGED)?;
        let gateway = api_url(
            &connection.backend_url,
            gateway_path(&upstream.api_format).ok_or(ACCOUNT_CHANGED)?,
        )?;
        if upstream.resolved_request_url() != gateway || !upstream.api_key.is_empty() {
            return Err(ACCOUNT_CHANGED.into());
        }
        let proof = self.execution.as_deref().ok_or(ACCOUNT_CHANGED)?;
        live_credentials(snapshot, &connection, &gateway, self.user_id, verified)
            .await?
            .restrict_to_task(proof, task)
    }

    pub(crate) fn execution_bound(&self) -> bool {
        self.execution.is_some()
    }

    pub(crate) fn scope_for(&self, backend: &str) -> Option<&str> {
        self.execution
            .as_deref()
            .filter(|_| self.backend_url == backend)
    }

    fn bind(&self, credentials: GatewayCredentials) -> GatewayCredentials {
        match self.execution.as_deref() {
            Some(proof) => credentials.bind_execution(proof),
            None => credentials,
        }
    }
}

pub(crate) async fn credentials(
    snapshot: &ConnectionSnapshot,
    request: &mut ExecutionRequest,
    saved: Option<&GatewayBinding>,
    restore_saved_profile: bool,
    verified: Option<GatewayVerification>,
) -> Result<Option<(GatewayCredentials, GatewayBinding)>, String> {
    if request.model_config["wework_model_kind"] != "cloud" {
        return Ok(None);
    }
    let Some(upstream) = upstream_from_model_config(&request.model_config)? else {
        return Ok(None);
    };
    let scoped = upstream
        .api_key
        .starts_with(wegent_protocol::collaboration::DEVICE_MODEL_BINDING_PREFIX);
    // Unbound conversations already carry their own provider authentication.
    // Do not turn a fresh web JWT into an owner lookup for every message.
    if !scoped
        && upstream.api_format != "openai-responses"
        && !request.project_group_execution()
        && !saved.is_some_and(GatewayBinding::execution_bound)
    {
        return Ok(None);
    }
    let launch_digest = Sha256::digest(upstream.api_key.as_bytes()).into();
    let use_saved = saved.filter(|binding| {
        binding.launch_digest == launch_digest
            || ((restore_saved_profile || binding.execution.is_some())
                && upstream.api_key.is_empty())
    });
    let restricted = scoped || use_saved.is_some_and(|b| b.execution.is_some());
    let Some(path) = gateway_path(&upstream.api_format) else {
        return if restricted {
            Err(ACCOUNT_CHANGED.into())
        } else {
            Ok(None)
        };
    };
    let connection = snapshot.lock().map_err(|_| ACCOUNT_CHANGED)?.clone();
    let Some(connection) = connection.filter(|connection| connection.auth_token.starts_with("wg-"))
    else {
        return if scoped || use_saved.is_some() {
            Err(ACCOUNT_CHANGED.into())
        } else {
            Ok(None)
        };
    };
    let gateway = api_url(&connection.backend_url, path)?;
    let request_url = upstream.resolved_request_url();
    if let Some(binding) = use_saved {
        if binding.backend_url != connection.backend_url || binding.request_url != gateway {
            return Err(ACCOUNT_CHANGED.into());
        }
        if binding.model_id == upstream.model_id && request_url == gateway {
            let credentials =
                live_credentials(snapshot, &connection, &gateway, binding.user_id, verified)
                    .await?;
            if upstream.api_key.is_empty() {
                request.model_config["default_headers"] = Value::Object(
                    binding
                        .routing_headers
                        .iter()
                        .cloned()
                        .map(|(key, value)| (key, Value::String(value)))
                        .collect(),
                );
            }
            return Ok(Some((binding.bind(credentials), binding.clone())));
        }
        if restore_saved_profile || restricted {
            return Err("The saved model gateway profile has changed".into());
        }
    }
    if request_url != gateway {
        if scoped {
            return Err(ACCOUNT_CHANGED.into());
        }
        return Ok(None);
    }
    if upstream.api_key.is_empty() {
        return if restore_saved_profile {
            Err("The saved model gateway profile requires a verified model selection".into())
        } else {
            Ok(None)
        };
    }

    let owner = connection.authenticated_user_id.filter(|id| *id > 0);
    // A project binding is deliberately not a login session. Only send it
    // to this connection's own gateway, together with the current device key.
    if scoped && (owner.is_none() || upstream.api_key.contains('~')) {
        return Err(ACCOUNT_CHANGED.into());
    }
    let launch_owner = if scoped || upstream.api_key == connection.auth_token {
        // The same credential is authenticated by live_credentials before it is saved.
        owner
    } else {
        gateway_token_owner(&connection.backend_url, &upstream.api_key).await
    };
    if let Some(user_id) = launch_owner.filter(|id| Some(*id) == owner) {
        let credentials =
            live_credentials(snapshot, &connection, &gateway, user_id, verified).await?;
        let binding = GatewayBinding {
            backend_url: connection.backend_url,
            request_url,
            user_id,
            launch_digest,
            execution: scoped.then_some(upstream.api_key),
            model_id: upstream.model_id,
            routing_headers: upstream
                .default_headers
                .into_iter()
                .filter(|(name, _)| {
                    matches!(
                        name.to_ascii_lowercase().as_str(),
                        "x-wegent-model-type"
                            | "x-wegent-model-namespace"
                            | "x-wegent-model-user-id"
                            | "x-wegent-model-interface"
                            | "x-wegent-upstream-header-wecode-executor"
                            | "x-wegent-upstream-header-wecode-source"
                    )
                })
                .collect(),
        };
        return Ok(Some((binding.bind(credentials), binding)));
    }
    log_executor_event(
        "cloud model gateway device credential not bound",
        &[
            ("task_id", request.task_id.clone()),
            (
                "reason",
                if launch_owner.is_some() {
                    "different_account"
                } else {
                    "owner_lookup_unavailable"
                }
                .to_owned(),
            ),
        ],
    );
    if restore_saved_profile && launch_owner.is_none() {
        return Err("The saved model gateway credential could not be verified".into());
    }
    Ok(None)
}

async fn live_credentials(
    snapshot: &ConnectionSnapshot,
    connection: &ConnectionConfig,
    gateway: &str,
    user_id: i64,
    verified: Option<GatewayVerification>,
) -> Result<GatewayCredentials, String> {
    let credentials = GatewayCredentials::new(
        Arc::clone(snapshot),
        connection.backend_url.clone(),
        gateway.to_owned(),
        api_url(
            &connection.backend_url,
            &format!("/api{}", backend_identity_path(&connection.auth_token)),
        )?,
        user_id,
    );
    let (credentials, connection) = match verified {
        Some(context) => (
            credentials.with_owner_cache(context.cache),
            context.connection,
        ),
        None => (credentials, None),
    };
    credentials
        .verify(connection.as_ref())
        .await
        .map_err(|error| error.detail)?;
    Ok(credentials)
}

async fn gateway_token_owner(backend_url: &str, token: &str) -> Option<i64> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let response = client
        .get(
            api_url(
                backend_url,
                &format!("/api{}", backend_identity_path(token)),
            )
            .ok()?,
        )
        .bearer_auth(token)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    response.json::<Value>().await.ok()?["id"].as_i64()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};
    use serde_json::json;

    #[tokio::test]
    async fn execution_binding_is_confined_to_the_connected_gateway_across_resume() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/devices/runtime-owner",
            get(|| async { Json(json!({"id":7})) }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let snapshot = Arc::new(Mutex::new(Some(ConnectionConfig {
            backend_url: backend.clone(),
            auth_token: "wg-local".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        })));
        for format in [
            "openai-responses",
            "openai-chat-completions",
            "anthropic-messages",
        ] {
            let mut request = ExecutionRequest {
                model_config: json!({"wework_model_kind":"cloud","upstream_api_format":format,
                    "base_url":format!("{backend}/api/runtime-work/llm-responses-proxy"),
                    "model_id":"test","api_key":"wec1.test"}),
                ..Default::default()
            };
            let (_, binding) = credentials(&snapshot, &mut request, None, false, None)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(binding.execution.as_deref(), Some("wec1.test"));
            request.model_config["api_key"] = json!("");
            let (_, restored) = credentials(&snapshot, &mut request, Some(&binding), false, None)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(binding, restored);
            request.model_config["api_key"] = json!("wec1.test");
            request.model_config["request_url"] = json!(format!("{backend}/api/other"));
            assert!(credentials(&snapshot, &mut request, None, false, None)
                .await
                .is_err());
        }
        for format in ["openai-chat-completions", "anthropic-messages"] {
            let mut ordinary = ExecutionRequest {
                model_config: json!({"wework_model_kind":"cloud","upstream_api_format":format,
                "base_url":format!("{backend}/api/runtime-work/llm-responses-proxy"),
                "model_id":"test","api_key":"wg-local"}),
                ..Default::default()
            };
            assert!(credentials(&snapshot, &mut ordinary, None, false, None)
                .await
                .unwrap()
                .is_none());
            assert_eq!(ordinary.model_config["api_key"], "wg-local");
        }
        server.abort();
    }
}
