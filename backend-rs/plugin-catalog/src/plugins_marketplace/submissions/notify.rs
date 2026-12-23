// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::super::db::{KIND_COLUMNS, UserRepository};
use crate::CatalogState;
use brz_mysql::{FromMysqlRow, Json};
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(FromMysqlRow)]
struct Install {
    #[mysql(rename = "kinds_user_id")]
    user_id: i64,
    #[mysql(rename = "kinds_json")]
    json: Json<Value>,
}

fn recipients(rows: Vec<Install>, plugin: i64, release: i64) -> BTreeSet<i64> {
    rows.into_iter()
        .filter_map(|row| {
            let spec = &row.json.0["spec"];
            (spec["source"]["type"] == "marketplace"
                && spec["pluginId"].as_i64() == Some(plugin)
                && spec["releaseId"].as_i64() != Some(release)
                && spec["updatePolicy"] == "auto")
                .then_some(row.user_id)
        })
        .collect()
}

use super::super::db::{PluginReleaseRow, PluginRow};

pub(super) async fn published_release(
    state: &CatalogState,
    release_id: i64,
    notify: bool,
) -> Option<(PluginRow, PluginReleaseRow)> {
    let release = UserRepository::find_release_by_id(&state.mysql, release_id)
        .await
        .ok()??;
    let plugin = UserRepository::find_plugin_by_id(&state.mysql, release.plugin_id)
        .await
        .ok()??;
    if notify && let Err(error) = dispatch(state, &plugin, &release).await {
        tracing::warn!(release_id, %error, "Plugin notification failed after publication");
    }
    Some((plugin, release))
}

async fn dispatch(
    state: &CatalogState,
    plugin: &PluginRow,
    release: &PluginReleaseRow,
) -> anyhow::Result<()> {
    let release_id = release.id;
    if release.status != "ready"
        || release.scan_status != "passed"
        || plugin.latest_release_id != release_id
    {
        return Ok(());
    }
    let rows = state.mysql.fetch_all(format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = 'InstalledPlugin' AND kinds.namespace = 'default' AND kinds.is_active IS true"), ()).await?;
    let users = recipients(rows, release.plugin_id, release_id);
    if users.is_empty() {
        return Ok(());
    }
    let redis = state
        .redis
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("Redis unavailable"))?;
    crate::plugin_release_publish::emit_release(
        redis,
        release.plugin_id,
        release_id,
        &release.version,
        users,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn notify_once_per_outdated_auto_install_owner() {
        let install = |user_id, release, policy: &str| Install {
            user_id,
            json: Json(
                serde_json::json!({"spec":{"source":{"type":"marketplace"},"pluginId":2,"releaseId":release,"updatePolicy":policy}}),
            ),
        };
        let rows = vec![
            install(2, 1, "auto"),
            install(2, 1, "auto"),
            install(3, 1, "manual"),
            install(4, 3, "auto"),
        ];
        assert_eq!(recipients(rows, 2, 3), BTreeSet::from([2]));
    }
}
