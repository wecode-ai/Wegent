// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::plugin_account_auth::{broker, local_http};

#[derive(PartialEq, Eq)]
pub(super) enum BrokerOwner {
    Connected { account: String, cloud: bool },
    Offline(PluginAccountScope),
}

impl BrokerOwner {
    pub(super) fn restores(
        &self,
        base: &DeviceConfig,
        profile: &LocalBackendConnectionProfile,
    ) -> bool {
        matches!(self, Self::Offline(scope)
            if !plugin_auth_cloud_mode(base, profile)
                && profile.connection.backend_url.trim_end_matches('/') == scope.backend_url
                && profile.connection.authenticated_user_id == Some(scope.user_id))
    }

    pub(super) fn for_profile(
        base: &DeviceConfig,
        profile: Option<&LocalBackendConnectionProfile>,
        offline: Option<PluginAccountScope>,
    ) -> Option<Self> {
        match profile {
            Some(profile) => Some(Self::Connected {
                account: local_http::account_scope(&profile.connection),
                cloud: plugin_auth_cloud_mode(base, profile),
            }),
            None => offline.map(Self::Offline),
        }
    }
}

pub(super) fn offline_scope(params: &Value) -> Result<Option<PluginAccountScope>, AppIpcError> {
    let Some(scope) = params.get("offline_plugin_scope") else {
        return Ok(None);
    };
    let invalid = || AppIpcError::new("bad_request", "Invalid offline plugin account scope");
    if params.as_object().map(|fields| fields.len()) != Some(1) {
        return Err(invalid());
    }
    let scope: PluginAccountScope = serde_json::from_value(scope.clone()).map_err(|_| invalid())?;
    PluginAccountScope::new(scope.backend_url, scope.user_id)
        .map(Some)
        .map_err(|_| invalid())
}

impl LocalBackendConnectionController {
    pub(super) async fn ensure_plugin_broker(&self, state: &mut LocalBackendConnectionState) {
        if state.plugin_broker.is_some() {
            return;
        }
        let cloud = match &state.plugin_broker_owner {
            None => return,
            Some(BrokerOwner::Connected { cloud, .. }) => *cloud,
            Some(BrokerOwner::Offline(_)) => false,
        };
        match broker::start_native(
            self.plugin_auth.clone(),
            crate::config::paths::executor_home(),
            self.connection_status.clone(),
            cloud,
        )
        .await
        {
            Ok(broker) => state.plugin_broker = Some(broker),
            Err(_) => write_executor_error_line("plugin auth broker unavailable"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // Serializes the process-wide broker and executor home.
    async fn offline_owner_partitions_local_work_without_a_cloud_connection() {
        let _guard = crate::test_env::lock();
        let _broker = broker::test_lock().lock().await;
        let controller = LocalBackendConnectionController::start(DeviceConfig::default()).await;
        let scope = json!({"backendUrl": "https://backend.example", "userId": 7});
        controller
            .configure_backend(json!({"offline_plugin_scope": scope}))
            .await
            .unwrap();
        assert_eq!(broker::account_scope(), Some(scope.clone()));
        assert!(controller.connection_snapshot().lock().unwrap().is_none());
        assert!(controller.auth_transport().await.is_err());
        let status = controller.backend_status().await.unwrap();
        for field in ["configured", "connected", "explicitly_disconnected"] {
            assert_eq!(status[field], false);
        }
        assert!(controller
            .configure_backend(json!({
                "offline_plugin_scope": scope, "backend_url": "https://other.example", "auth_token": "test"
            }))
            .await
            .is_err());
        let next = json!({"backendUrl": "https://backend.example", "userId": 8});
        controller
            .configure_backend(json!({"offline_plugin_scope": next}))
            .await
            .unwrap();
        assert_eq!(broker::account_scope(), Some(next));
        controller.configure_backend(json!({})).await.unwrap();
        assert_eq!(broker::account_scope(), None);
        assert!(broker::environment().is_empty());
    }
}
