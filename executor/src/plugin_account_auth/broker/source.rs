use super::{connection_account, endpoint, AuthError, Endpoint, ExecutionRequest};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const DENIED: AuthError = AuthError("plugin_auth_broker_unauthorized");
pub(super) type Registry = Arc<Mutex<HashMap<String, (i64, String)>>>;

pub(crate) struct SourceLease {
    registry: Registry,
    token: String,
}

impl SourceLease {
    pub(crate) fn dingtalk(
        user: i64,
        profile: &str,
        mut set: impl FnMut(&str, &str),
    ) -> Option<Self> {
        set("WEGENT_PLUGIN_AUTH_MODE", "cloud");
        let (corp, member) = profile.split_once(':')?;
        if user <= 0
            || [corp, member].iter().any(|part| {
                part.is_empty()
                    || *part == "*"
                    || part.starts_with('-')
                    || part.contains([':', ',', '\0'])
                    || part.contains(char::is_whitespace)
            })
        {
            return None;
        }
        let endpoint = endpoint().lock().ok()?.clone()?;
        let (token, _) = super::new_token().ok()?;
        let registry = endpoint.sources;
        registry
            .lock()
            .ok()?
            .insert(token.clone(), (user, profile.to_owned()));
        let lease = Self { registry, token };
        set("WEGENT_PLUGIN_AUTH_BROKER", &endpoint.url);
        set("WEGENT_PLUGIN_AUTH_BROKER_TOKEN", &lease.token);
        set("WEGENT_EXECUTOR_HOME", &endpoint.home.to_string_lossy());
        Some(lease)
    }
}

impl Drop for SourceLease {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.remove(&self.token);
        }
    }
}

pub(super) fn active(endpoint: &Endpoint, token: Option<&str>) -> bool {
    token.is_none_or(|token| {
        endpoint
            .sources
            .lock()
            .is_ok_and(|registry| registry.contains_key(token))
    })
}

pub(super) async fn authorize(
    endpoint: &Endpoint,
    token: &str,
    transport: &impl super::super::PluginAuthTransport,
    request: &mut ExecutionRequest,
) -> Result<String, AuthError> {
    let (user, profile) = endpoint
        .sources
        .lock()
        .map_err(|_| DENIED)?
        .get(token)
        .cloned()
        .ok_or(DENIED)?;
    if request.connector_slug != "dingtalk-access"
        || request.account_id.as_ref().is_some_and(|id| id != &profile)
    {
        return Err(DENIED);
    }
    let account = connection_account()
        .await
        .ok_or(AuthError("plugin_auth_broker_unavailable"))?;
    if account.scope()["userId"] != user
        || !Arc::ptr_eq(&account.endpoint.sources, &endpoint.sources)
    {
        return Err(DENIED);
    }
    let (installed_id, checksum) = crate::runtime_work::dingtalk_installation(account.scope())
        .await
        .ok_or(AuthError("plugin_auth_package_sync_required"))?;
    if request.installed_plugin_id != installed_id {
        return Err(DENIED);
    }
    request.account_id = Some(profile);
    super::require_account_scope(
        &transport.for_plugin(installed_id, true),
        account.native_scope(),
    )?;
    Ok(checksum)
}
