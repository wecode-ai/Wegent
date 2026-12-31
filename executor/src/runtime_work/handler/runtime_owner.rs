//! Shared connected-account verification and runtime owner selectors.
use super::*;
use crate::agents::backend_url::backend_identity_path;
use futures_util::future::{BoxFuture, FutureExt, Shared, WeakShared};
use sha2::{Digest, Sha256};

const OWNER_VERIFICATION_TIMEOUT: Duration = Duration::from_secs(2);
// Limit queueing behind service initialization, not the identity request itself.
const DESKTOP_CREATE_INITIALIZATION_WAIT: Duration = Duration::from_millis(300);

#[derive(PartialEq, Eq)]
enum OwnerLookup {
    DesktopCreate,
    DesktopSession,
    Grant,
}

type OwnerKey = [u8; 32];
type OwnerCheck = BoxFuture<'static, Result<(), AppIpcError>>;
type DeviceOwnerCheck = tokio::sync::OnceCell<Result<OwnerResponse, AppIpcError>>;

#[derive(Clone)]
enum OwnerResponse {
    Identity(Value),
    Denied(reqwest::StatusCode, AppIpcError),
}

#[derive(Default)]
pub(super) struct OwnerVerification {
    gateway: crate::server::local_model_proxy::GatewayOwnerCache,
    pending: Mutex<Option<(OwnerKey, WeakShared<OwnerCheck>)>>,
    device: Mutex<Option<(OwnerKey, Arc<DeviceOwnerCheck>)>>,
}

fn connection_changed() -> AppIpcError {
    AppIpcError::new("cloud_unavailable", "Runtime connection changed")
}

pub(super) fn same_credential(original: &ConnectionConfig, current: &ConnectionConfig) -> bool {
    original.backend_url == current.backend_url
        && original.auth_token == current.auth_token
        && original
            .authenticated_user_id
            .is_none_or(|id| current.authenticated_user_id == Some(id))
}

fn needs_owner_initialization(connection: &ConnectionConfig) -> bool {
    connection.authenticated_user_id.is_none() || connection.auth_token.trim().starts_with("wg-")
}

pub(super) type ConnectionOwnerCache = Arc<Mutex<Option<(OwnerKey, Option<i64>)>>>;

pub(super) fn cached_connection_owner(
    cache: &ConnectionOwnerCache,
    connection: &ConnectionConfig,
) -> Option<Option<i64>> {
    let key = connection_owner_key(connection);
    cache.lock().ok().and_then(|cache| {
        cache
            .filter(|(current, _)| *current == key)
            .map(|(_, owner)| owner)
    })
}

pub(super) fn usable_owner_credential(connection: &ConnectionConfig) -> bool {
    !connection.backend_url.is_empty()
        && !connection.auth_token.is_empty()
        && crate::plugin_account_auth::local_http::token_claims(&connection.auth_token)
            .and_then(|claims| claims["exp"].as_i64())
            .is_none_or(|expiry| expiry > chrono::Utc::now().timestamp())
}

pub(super) fn connection_owner_key(connection: &ConnectionConfig) -> OwnerKey {
    let mut hash = Sha256::new();
    hash.update(connection.backend_url.as_bytes());
    hash.update([0]);
    hash.update(connection.auth_token.as_bytes());
    hash.update(
        connection
            .authenticated_user_id
            .unwrap_or_default()
            .to_be_bytes(),
    );
    hash.finalize().into()
}

impl RuntimeWorkRpcHandler {
    pub(super) fn gateway_verification(&self) -> crate::agents::model_gateway::GatewayVerification {
        crate::agents::model_gateway::GatewayVerification {
            connection: self.cached_gateway_connection(),
            cache: self.connection_owner_verification.gateway.clone(),
        }
    }

    fn cached_gateway_connection(&self) -> Option<ConnectionConfig> {
        let guard = self.backend_connection.lock().ok()?;
        let connection = guard.as_ref()?;
        let verified = cached_connection_owner(&self.verified_connection_owner, connection)??;
        (connection.authenticated_user_id == Some(verified)).then(|| connection.clone())
    }

    pub(super) fn managed_connection_scope(&self) -> Option<Value> {
        let connection = self.backend_connection_snapshot().ok()??;
        let scope = crate::local::plugin_import::PluginAccountScope::new(
            connection.backend_url,
            connection.authenticated_user_id?,
        )
        .ok()?;
        Some(json!(scope))
    }

    pub(super) async fn desktop_create_scope(&self) -> Option<turns::ControlAccountScope> {
        let Ok(Ok(Some(session))) = tokio::time::timeout(
            OWNER_VERIFICATION_TIMEOUT,
            self.verify_connection_owner(OwnerLookup::DesktopCreate),
        )
        .await
        else {
            return None;
        };
        turns::ControlAccountScope::from_connection(&session)
    }

    pub(super) async fn verified_desktop_session(
        &self,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        self.verify_connection_owner(OwnerLookup::DesktopSession)
            .await
    }

    pub(super) async fn verified_grant_connection(
        &self,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        self.verify_connection_owner(OwnerLookup::Grant).await
    }

    async fn verify_connection_owner(
        &self,
        lookup: OwnerLookup,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        let eligible_connection = || {
            self.backend_connection_snapshot().map(|connection| {
                connection.filter(|connection| {
                    usable_owner_credential(connection)
                        && (lookup == OwnerLookup::Grant
                            || !connection.auth_token.trim().starts_with("wg-"))
                })
            })
        };
        let Some(mut connection) = eligible_connection()? else {
            return Ok(None);
        };
        let owner = match cached_connection_owner(&self.verified_connection_owner, &connection) {
            Some(owner) => owner,
            None => {
                self.check_owner(&connection, &lookup).await?;
                // The caller may have been suspended across logout or credential rotation.
                let Some(current) = eligible_connection()? else {
                    return Ok(None);
                };
                if !same_credential(&connection, &current) {
                    return Err(connection_changed());
                }
                connection = current;
                cached_connection_owner(&self.verified_connection_owner, &connection).flatten()
            }
        };
        connection.authenticated_user_id = Some(owner.ok_or_else(|| {
            AppIpcError::new(
                "permission_denied",
                "Connected account does not match its authenticated credential",
            )
        })?);
        Ok(Some(connection))
    }

    async fn check_owner(
        &self,
        connection: &ConnectionConfig,
        lookup: &OwnerLookup,
    ) -> Result<(), AppIpcError> {
        // Discovery can itself supply the verified identity. All callers share
        // the wait for that result as well as any required backend request.
        if needs_owner_initialization(connection) {
            return self.pending_owner_check(connection)?.await;
        }
        // A bound desktop session only needs to wait for prior initialization.
        // Release the gate before fetching its identity.
        let initialization = self.connection_owner_initialization.lock();
        let guard = if *lookup == OwnerLookup::DesktopCreate {
            tokio::time::timeout(DESKTOP_CREATE_INITIALIZATION_WAIT, initialization)
                .await
                .map_err(|_| {
                    AppIpcError::new("cloud_unavailable", "Owner initialization timed out")
                })?
        } else {
            initialization.await
        };
        let check = self.pending_owner_check(connection)?;
        drop(guard);
        check.await
    }

    fn pending_owner_check(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<Shared<OwnerCheck>, AppIpcError> {
        let key = connection_owner_key(connection);
        let mut pending = self
            .connection_owner_verification
            .pending
            .lock()
            .map_err(|_| connection_changed())?;
        if let Some(check) = pending
            .as_ref()
            .filter(|(active, _)| *active == key)
            .and_then(|(_, check)| check.upgrade())
        {
            return Ok(check);
        }
        // Keep no strong reference after the callers finish or cancel. Concurrent
        // callers share errors too, but a later request can retry a transient failure.
        let handler = self.clone();
        let original = connection.clone();
        let check = async move { handler.verify_uncached_owner(&original).await }
            .boxed()
            .shared();
        *pending = check.downgrade().map(|weak| (key, weak));
        Ok(check)
    }

    async fn verify_uncached_owner(&self, original: &ConnectionConfig) -> Result<(), AppIpcError> {
        let _initializing = if needs_owner_initialization(original) {
            Some(self.connection_owner_initialization.lock().await)
        } else {
            None
        };
        let connection = self
            .backend_connection_snapshot()?
            .filter(|current| {
                same_credential(original, current) && usable_owner_credential(current)
            })
            .ok_or_else(connection_changed)?;
        if cached_connection_owner(&self.verified_connection_owner, &connection).is_some() {
            return Ok(());
        }
        let key = connection_owner_key(&connection);
        let Some(identity) = tokio::time::timeout(
            OWNER_VERIFICATION_TIMEOUT,
            self.resolve_connection_owner(&connection, true),
        )
        .await
        .map_err(|_| {
            AppIpcError::new(
                "cloud_unavailable",
                "Connected account verification timed out",
            )
        })??
        else {
            // The identity endpoint already cached the denial for this credential.
            return Ok(());
        };
        let owner = identity["id"].as_i64().filter(|owner| {
            *owner > 0
                && connection
                    .authenticated_user_id
                    .is_none_or(|claimed| claimed == *owner)
        });
        {
            let mut snapshot = self.backend_connection.lock().map_err(|_| {
                AppIpcError::new(
                    "cloud_unavailable",
                    "Runtime connection state is unavailable",
                )
            })?;
            let current = snapshot
                .as_mut()
                .filter(|current| connection_owner_key(current) == key)
                .ok_or_else(connection_changed)?;
            if let Some(owner) = owner {
                current.authenticated_user_id = Some(owner);
                if let Some(name) = connection_user_name(&identity) {
                    current.authenticated_user_name = Some(name);
                }
            }
            if let Ok(mut cache) = self.verified_connection_owner.lock() {
                *cache = Some((connection_owner_key(current), owner));
            }
        }
        self.backend_connection_changed();
        Ok(())
    }

    pub(super) fn require_runtime_connection(&self) -> Result<ConnectionConfig, AppIpcError> {
        self.backend_connection_snapshot()?
            .filter(|value| !value.backend_url.is_empty() && !value.auth_token.is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "cloud_unavailable",
                    "Connect this Executor to your cloud account",
                )
            })
    }

    /// Desktop identity routes local IPC; cloud writes use the registered Runtime.
    pub(super) fn cloud_device_id(&self) -> Result<String, AppIpcError> {
        let Some(slot) = &self.backend_device_route else {
            // Standalone Executors register with their own device id.
            return Ok(self.device_id.clone());
        };
        slot.lock()
            .ok()
            .and_then(|route| route.clone())
            .filter(|route| !route.trim().is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "cloud_unavailable",
                    "Wait for this Runtime to register with the backend",
                )
            })
    }

    pub(super) async fn runtime_request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        Self::runtime_request_on(&connection, method, path, body).await
    }

    pub(super) async fn runtime_request_on(
        connection: &ConnectionConfig,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::Response, AppIpcError> {
        let mut request = Self::runtime_request_builder(connection, method, path)?;
        if let Some(body) = body {
            request = request.json(body);
        }
        request
            .send()
            .await
            .map_err(|error| AppIpcError::new("cloud_unavailable", error.to_string()))
    }

    pub(super) fn runtime_request_builder(
        connection: &ConnectionConfig,
        method: reqwest::Method,
        path: &str,
    ) -> Result<reqwest::RequestBuilder, AppIpcError> {
        let client = crate::agents::backend_url::backend_http_client()
            .map_err(|error| AppIpcError::new("cloud_unavailable", error.to_string()))?;
        Ok(client
            .request(
                method,
                crate::agents::runtime_capabilities::api_url(
                    &connection.backend_url,
                    &format!("/api{path}"),
                )
                .map_err(|error| AppIpcError::new("invalid_configuration", error))?,
            )
            .bearer_auth(&connection.auth_token)
            .timeout(Duration::from_secs(10)))
    }

    pub(super) async fn runtime_http(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        Self::runtime_http_on(&connection, method, path, body).await
    }

    pub(super) async fn runtime_http_on(
        connection: &ConnectionConfig,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let response = Self::runtime_request_on(connection, method.clone(), path, body).await?;
        Self::read_runtime_response(method, path, response).await
    }

    pub(super) async fn read_runtime_response(
        method: reqwest::Method,
        path: &str,
        response: reqwest::Response,
    ) -> Result<Value, AppIpcError> {
        if !response.status().is_success() {
            let status = response.status();
            let reason = response.json::<Value>().await.ok();
            let detail = reason.as_ref().and_then(|body| body["detail"].as_str());
            if status == reqwest::StatusCode::NOT_FOUND
                && path.starts_with("/v1/assistant-shares/")
                && detail == Some("Assistant share not found")
            {
                return Err(AppIpcError::new(
                    "assistant_share_unavailable",
                    "This assistant share is no longer available",
                ));
            }
            let version_conflict = method == reqwest::Method::PATCH
                && status == reqwest::StatusCode::CONFLICT
                && reason
                    .as_ref()
                    .and_then(|body| body.pointer("/detail/code"))
                    .and_then(Value::as_str)
                    == Some("version_conflict");
            // Only known server messages are safe to include in diagnostics.
            let reason = match (version_conflict, detail) {
                (true, _) => "version_conflict",
                (_, Some("Stand-in conversations require an active owned device")) => {
                    "active_owned_device_required"
                }
                (_, Some("Invalid A2A request")) => "invalid_a2a_request",
                (_, Some("Invalid assistant evidence request")) => {
                    "invalid_assistant_evidence_request"
                }
                (_, Some("Invalid group directory ID")) => "invalid_group_directory_id",
                (_, Some("Insufficient permission")) => "insufficient_permission",
                _ => "unknown",
            };
            return Err(Self::runtime_request_failure(method, path, status, reason));
        }
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        response
            .json()
            .await
            .map_err(|error| AppIpcError::new("cloud_response_invalid", error.to_string()))
    }

    fn runtime_request_failure(
        method: reqwest::Method,
        path: &str,
        status: reqwest::StatusCode,
        reason: &str,
    ) -> AppIpcError {
        log_executor_event(
            "runtime cloud request failed",
            &[
                ("method", method.to_string()),
                (
                    "path",
                    path.split('?').next().unwrap_or_default().to_owned(),
                ),
                ("status", status.as_u16().to_string()),
                ("reason", reason.to_owned()),
            ],
        );
        AppIpcError::new(
            if reason == "version_conflict" {
                "version_conflict"
            } else {
                "cloud_request_failed"
            },
            format!(
                "Cloud request {method} {} returned {status} ({reason})",
                path.split('?').next().unwrap_or_default()
            ),
        )
    }

    pub(super) fn local_connection_user(connection: &ConnectionConfig) -> Result<i64, AppIpcError> {
        connection
            .authenticated_user_id
            .filter(|id| *id > 0)
            .ok_or_else(|| {
                AppIpcError::new(
                    "permission_denied",
                    "Connected account identity is unavailable",
                )
            })
    }

    async fn resolve_connection_owner(
        &self,
        connection: &ConnectionConfig,
        denial_as_missing: bool,
    ) -> Result<Option<Value>, AppIpcError> {
        let response = if connection.auth_token.trim().starts_with("wg-") {
            self.device_owner_response(connection).await?
        } else {
            self.fetch_owner_response(connection, connection_owner_key(connection))
                .await?
        };
        match response {
            OwnerResponse::Identity(identity) => Ok(Some(identity)),
            OwnerResponse::Denied(_, _) if denial_as_missing => Ok(None),
            OwnerResponse::Denied(_, error) => Err(error),
        }
    }

    pub(super) fn invalidate_stale_owner(&self) {
        let Ok(snapshot) = self.backend_connection.lock() else {
            return;
        };
        let key = snapshot.as_ref().map(connection_owner_key);
        if let Ok(mut device) = self.connection_owner_verification.device.lock() {
            if device
                .as_ref()
                .is_some_and(|(current, _)| Some(*current) != key)
            {
                *device = None;
            }
        }
        if let Ok(mut cache) = self.verified_connection_owner.lock() {
            if cache.is_some_and(|(current, _)| Some(current) != key) {
                *cache = None;
            }
        }
    }

    async fn device_owner_response(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<OwnerResponse, AppIpcError> {
        let slot = &self.connection_owner_verification.device;
        let (key, check) = {
            let snapshot = self
                .backend_connection
                .lock()
                .map_err(|_| connection_changed())?;
            let current = snapshot
                .as_ref()
                .filter(|current| same_credential(connection, current))
                .ok_or_else(connection_changed)?;
            let key = connection_owner_key(current);
            let mut active = slot.lock().map_err(|_| connection_changed())?;
            if active.as_ref().is_some_and(|(current, _)| *current != key) {
                *active = None;
            }
            active.get_or_insert_with(|| (key, Arc::default())).clone()
        };
        // Share in-flight work across pollers, service startup and grants. Only
        // a rejected bearer survives this lookup. Success must detect revocation
        // on the next check, and transport errors must remain retryable.
        let result = check
            .get_or_init(|| self.fetch_owner_response(connection, key))
            .await;
        if !matches!(
            result,
            Ok(OwnerResponse::Denied(reqwest::StatusCode::UNAUTHORIZED, _))
        ) {
            let mut active = slot.lock().map_err(|_| connection_changed())?;
            if active
                .as_ref()
                .is_some_and(|(_, current)| Arc::ptr_eq(current, &check))
            {
                *active = None;
            }
        }
        result.clone()
    }

    async fn fetch_owner_response(
        &self,
        connection: &ConnectionConfig,
        key: OwnerKey,
    ) -> Result<OwnerResponse, AppIpcError> {
        let method = reqwest::Method::GET;
        let path = backend_identity_path(&connection.auth_token);
        let response = Self::runtime_request_on(connection, method.clone(), path, None).await?;
        if matches!(
            response.status(),
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
        ) {
            let updated = self.backend_connection.lock().ok().and_then(|snapshot| {
                snapshot
                    .as_ref()
                    .filter(|current| connection_owner_key(current) == key)?;
                let mut cache = self.verified_connection_owner.lock().ok()?;
                if *cache == Some((key, None)) {
                    return None;
                }
                *cache = Some((key, None));
                Some(())
            });
            if updated.is_some() {
                self.backend_connection_changed();
            }
            let status = response.status();
            return Ok(OwnerResponse::Denied(
                status,
                Self::runtime_request_failure(method, path, status, "unknown"),
            ));
        }
        Self::read_runtime_response(method, path, response)
            .await
            .map(OwnerResponse::Identity)
    }

    pub(super) async fn connected_runtime_user(
        &self,
        connection: &ConnectionConfig,
    ) -> Result<i64, AppIpcError> {
        let user = if connection.auth_token.starts_with("wg-") {
            self.resolve_connection_owner(connection, false)
                .await?
                .and_then(|identity| identity["id"].as_i64())
        } else {
            return Self::local_connection_user(connection);
        };
        user.filter(|id| *id > 0).ok_or_else(|| {
            AppIpcError::new(
                "permission_denied",
                "Connected account identity is unavailable",
            )
        })
    }

    pub(super) async fn resolve_or_initialize_runtime_owner(&self) -> Result<i64, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        if connection.authenticated_user_id.is_some() {
            return self.connected_runtime_user(&connection).await;
        }
        let initializing = self.connection_owner_initialization.lock().await;
        let connection = self.require_runtime_connection()?;
        if connection.authenticated_user_id.is_none() {
            self.initialize_connection_service_owner().await
        } else {
            drop(initializing);
            self.connected_runtime_user(&connection).await
        }
    }

    /// Standalone Runtimes resolve their account at service startup. Desktop
    /// Runtimes receive an authenticated identity in the connection snapshot.
    pub(super) async fn initialize_connection_service_owner(&self) -> Result<i64, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        let needs_identity = connection.auth_token.starts_with("wg-")
            || connection.authenticated_user_id.is_none()
            || connection.authenticated_user_name.is_none();
        let mut discovered_name = None;
        let owner = if needs_identity {
            let identity = self.resolve_connection_owner(&connection, false).await?;
            discovered_name = identity.as_ref().and_then(connection_user_name);
            identity
                .and_then(|identity| identity["id"].as_i64())
                .filter(|id| *id > 0)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "permission_denied",
                        "Connected account identity is unavailable",
                    )
                })?
        } else {
            self.connected_runtime_user(&connection).await?
        };
        let mut snapshot = self.backend_connection.lock().map_err(|_| {
            AppIpcError::new(
                "cloud_unavailable",
                "Runtime connection state is unavailable",
            )
        })?;
        let current = snapshot
            .as_mut()
            .filter(|current| {
                current.backend_url == connection.backend_url
                    && current.auth_token == connection.auth_token
                    && (current.authenticated_user_id == connection.authenticated_user_id
                        || current.authenticated_user_id == Some(owner))
            })
            .ok_or_else(|| AppIpcError::new("cloud_unavailable", "Runtime connection changed"))?;
        let owner_changed = current.authenticated_user_id != Some(owner);
        current.authenticated_user_id = Some(owner);
        if let Some(name) = discovered_name {
            current.authenticated_user_name = Some(name);
        }
        // A configured owner only becomes grant authority after a Backend lookup.
        if needs_identity {
            if let Ok(mut cache) = self.verified_connection_owner.lock() {
                *cache = Some((connection_owner_key(current), Some(owner)));
            }
        }
        drop(snapshot);
        if owner_changed || needs_identity {
            self.backend_connection_changed();
        }
        Ok(owner)
    }

    /// Display name of the connected account, exposed only for its own executions.
    pub(super) fn authenticated_user_name_for(&self, user: Option<i64>) -> Option<String> {
        let user = user?;
        let connection = self.backend_connection_snapshot().ok().flatten()?;
        (connection.authenticated_user_id == Some(user))
            .then_some(connection.authenticated_user_name)
            .flatten()
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
    }

    pub(super) fn verify_local_stand_in_owner(&self, user: i64) -> Result<(), AppIpcError> {
        if let Some(connection) = self.backend_connection_snapshot()? {
            if connection.authenticated_user_id != Some(user) {
                return Err(AppIpcError::new(
                    "permission_denied",
                    "The requested owner must match the connected account",
                ));
            }
        }
        Ok(())
    }

    pub(super) async fn revalidate_queued_source_owner(
        &self,
        user: i64,
    ) -> Result<(), AppIpcError> {
        if let Some(connection) = self.backend_connection_snapshot()? {
            let identity = self.resolve_connection_owner(&connection, false).await?;
            if identity.as_ref().and_then(|owner| owner["id"].as_i64()) != Some(user) {
                return Err(super::stand_in_role_delegation::denied());
            }
        }
        Ok(())
    }

    pub(super) async fn verify_runtime_user(&self, config: &Value) -> Result<(), AppIpcError> {
        let connection = self.require_runtime_connection()?;
        let user = self.connected_runtime_user(&connection).await?;
        if config["userId"].as_i64() != Some(user) {
            return Err(AppIpcError::new(
                "permission_denied",
                "The requested owner must match the connected account",
            ));
        }
        Ok(())
    }
}

pub(super) fn runtime_user(payload: &Value) -> Result<i64, AppIpcError> {
    payload["userId"]
        .as_i64()
        .filter(|user| *user >= 0)
        .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))
}

/// Owner carried by Runtime-created execution requests.
pub(super) fn request_user_id(request: &ExecutionRequest) -> Option<i64> {
    request
        .extra
        .get("user_id")
        .and_then(|value| {
            value
                .as_i64()
                .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
        })
        .or_else(|| {
            request
                .extra
                .get("user")
                .and_then(|user| user.get("id"))
                .and_then(Value::as_i64)
        })
}

fn connection_user_name(identity: &Value) -> Option<String> {
    identity["user_name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
#[path = "runtime_owner_tests.rs"]
mod tests;
