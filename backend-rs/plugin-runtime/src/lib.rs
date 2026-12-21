// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Installed plugin synchronization and device account authorization.

#![forbid(unsafe_code)]
#![recursion_limit = "256"]

use std::sync::Arc;

use wegent_access::permissions;
use wegent_backend_config as config;
use wegent_backend_persistence::sql_support;
use wegent_device_identity as device_identity;
use wegent_devices::device_online_state as devices;
use wegent_http_compat as http_compat;
use wegent_identity::{auth, headers, jwt_compat, user_reader, wework_auth_tokens};
use wegent_plugin_catalog::plugins_marketplace;
use wegent_python_compat::json_compat;
use wegent_socket_events::{socketio_emit, socketio_rpc};

#[cfg(test)]
use wegent_backend_test_support as sql_test_support;

mod builtin_history_queue;
mod dsh_plugin_storage;
pub use builtin_history_queue::{BuiltinHistoryDevice, BuiltinHistoryQueue};
pub mod plugin_account_auth;
mod plugins_installed;

#[cfg(feature = "test-support")]
pub mod test_support;

pub use plugins_installed::removal_sync::has_pending_removals;
pub use plugins_installed::{
    CapabilityDispatch, DispatchOutcome, PluginPreparation, PluginWriteTracker,
    builtin_plugin_names, prepare_plugins_for_registered_device,
    prepare_plugins_for_registered_device_bound, reconcile_builtin_for_device,
    record_registration_sync_result, refresh_builtin_history, sync_registration_capabilities,
    sync_registration_capabilities_bound,
};

#[derive(Clone)]
pub struct PluginState {
    pub devices: Option<Arc<wegent_devices::DevicesState>>,
    pub builtin_history: BuiltinHistoryQueue,
    pub mysql: brz_mysql::MysqlService,
    pub redis: Option<brz_redis::RedisService>,
    /// The Socket.IO Redis adapter's own connection (`sio.emit`), kept apart
    /// from the shared client so an adapter publish never shares a session
    /// with plugin-write lease commands.
    pub socketio_redis: Option<brz_redis::RedisService>,
    pub auth: config::AuthConfig,
    pub attachment_http: brz_http::Client,
    pub entity_resolvers: permissions::EntityResolvers,
    pub socketio_rpc: Option<Arc<socketio_rpc::SocketIoRpc>>,
    pub write_tracker: Arc<PluginWriteTracker>,
}

brz_http_server::registry!(
    dependencies(state: Arc<PluginState>, attachment_http: brz_http::Client),
    auth = auth::AppAuthenticator
);

pub fn routes(
    state: Arc<PluginState>,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    let attachment_http = state.attachment_http.clone();
    brz_http_server::handlers!(state = state, attachment_http = attachment_http)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
