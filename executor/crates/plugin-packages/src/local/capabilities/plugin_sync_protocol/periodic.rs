// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) fn record_applied_snapshot(manifest: &mut Value, payload: &Value) {
    let (Some(revision), Some(device)) = (
        payload["desired_revision"].as_u64(),
        payload["device_id"].as_str().filter(|id| !id.is_empty()),
    ) else {
        return;
    };
    // Independent skills and MCPs share the manifest but have no plugin generation.
    manifest["plugin_sync"]["applied"] = json!({
        "revision":revision,
        "device_id":device,
        "generation":complete_generation(manifest),
        "plugin_count":manifest["plugins"].as_object().map(Map::len)
    });
}

impl<P: CapabilityPackageProvider> CapabilitySyncHandler<P> {
    /// This is a drift hint, never a substitute for execution-time verification.
    pub fn healthy_plugin_revision(&self, device_id: &str) -> Option<u64> {
        self.plugin_sync_binding.check().ok()?;
        let scope = self.store.account_scope.lock().ok()?.clone()?;
        let snapshot = self.store.manifest.load_installed_snapshot().ok()?;
        let manifest = snapshot.manifest();
        manifest_migration::validate_current_value(&self.store.manifest.path, manifest).ok()?;
        let receipt = &manifest["plugin_sync"]["applied"];
        if manifest["plugin_sync_binding"] != self.plugin_sync_binding.identity
            || manifest["plugin_sync_account_scope"] != json!(scope)
            || receipt["device_id"] != device_id
            || receipt["generation"].as_u64()? != complete_generation(manifest)
            || receipt["generation"] != manifest["plugin_sync"]["latest_generation"]
            || receipt["plugin_count"].as_u64()? != manifest["plugins"].as_object()?.len() as u64
            || snapshot.recovery_pending
        {
            return None;
        }
        // Rotate one runtime per tick. Never traverse trees or hash packages here.
        if !snapshot.runtime_ids.is_empty() {
            let probe = self
                .plugin_sync_binding
                .probe
                .load(std::sync::atomic::Ordering::Relaxed);
            let id = snapshot.runtime_ids[probe % snapshot.runtime_ids.len()];
            let entry = snapshot.installed_plugin(id).ok()??;
            let spec = PluginSyncSpec::from_value(entry).ok()?;
            for (path, field) in self.store.plugin_runtime_targets(&spec) {
                if entry["runtime"][field].as_str()? != path.to_str()? || !path.is_dir() {
                    return None;
                }
            }
        }
        self.plugin_sync_binding
            .probe
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        receipt["revision"].as_u64()
    }
}
