// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Full replacement sent to a persisted device without the delta protocol.
use super::*;

pub(super) enum Issue<'a> {
    Delta(Option<&'a DispatchClock>),
    Full(&'a mut PackageKeys),
}

pub(in crate::plugins_installed) async fn build_persisted<Q: MysqlExecutor>(
    query: &mut Q,
    user: i64,
    device: &str,
    binding: Option<&DeviceBinding>,
    keys: &mut PackageKeys,
) -> Result<Value, BuildError> {
    let skills = load_installed_skills(query, user).await?;
    let rows = installed_kind_rows(query, user, "InstalledPlugin").await?;
    let plugins = resolve_plugin_payloads(
        query,
        user,
        device,
        rows,
        binding,
        None,
        Some(Issue::Full(keys)),
    )
    .await?;
    let mcps = load_installed_mcps(query, user).await?;
    Ok(serde_json::json!({"mode":"replace", "skills":skills, "mcps":mcps, "plugins":plugins}))
}

/// A marketplace delta sends one release. Retrying its generation write
/// must reuse the signing instant of that delivery.
pub(crate) type DispatchClock = tokio::sync::OnceCell<chrono::DateTime<Utc>>;

pub(super) async fn dispatch_time(
    release: Option<&PluginReleaseRow>,
    dispatch: Option<&DispatchClock>,
) -> Result<Option<chrono::DateTime<Utc>>, BuildError> {
    let Some(clock) = dispatch else {
        return Ok(None);
    };
    if !release.is_some_and(|r| r.status == "ready" && r.scan_status == "passed") {
        return Ok(None);
    }
    let issued = clock.get_or_init(|| async { Utc::now() }).await;
    Ok(Some(*issued))
}

/// Hold the signing inputs outside the serialized payload. A comparison may
/// become a dispatch on retry, but a stable comparison has no observed clock.
#[derive(Default)]
pub(in crate::plugins_installed) struct PackageKeys(HashMap<i64, String>);

impl PackageKeys {
    pub(super) fn retain_key(&mut self, _id: i64, _release: Option<&PluginReleaseRow>) {}

    pub(in crate::plugins_installed) async fn on_dispatch(
        &mut self,
        _device: &str,
        payload: &mut Value,
    ) -> Result<(), BuildError> {
        if self.0.is_empty() {
            return Ok(());
        }
        for plugin in payload["plugins"].as_array_mut().into_iter().flatten() {
            if plugin["download_url_expires_at"]
                .as_str()
                .is_none_or(str::is_empty)
            {
                continue;
            }
            let Some(id) = plugin["installed_plugin_id"].as_i64() else {
                continue;
            };
            let Some(key) = self.0.get(&id) else { continue };
            let now = Utc::now();
            let (path, expires) = presign_download(key, now)?;
            plugin["download_path"] = Value::String(path);
            plugin["download_url_expires_at"] = Value::String(expires);
        }
        self.0.clear();
        Ok(())
    }
}
