// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Source sync_plugin_to_other_devices_after_change runs independently of the
//! install response, retaining the request context for the device fan-out.
use crate::{PluginState, plugins_installed::marketplace_broadcast};

pub(super) fn schedule(
    state: &PluginState,
    user: i64,
    installed_id: i64,
    device_id: Option<String>,
) {
    let state = state.clone();
    let current = device_id.filter(|id| !id.is_empty());
    tokio::spawn(async move {
        if let Err(error) =
            marketplace_broadcast::broadcast_others(&state, user, installed_id, current).await
        {
            tracing::warn!(%error, user, installed_id, "background plugin sync failed");
        }
    });
}
