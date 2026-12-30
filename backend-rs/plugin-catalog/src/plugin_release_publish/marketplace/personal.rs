// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Publish the inspected snapshot inside the caller's publication transaction.

use super::{
    PLUGIN_QUERY, PluginRow, UploadInfo, conflict, current_release, database_error, emit_release,
    publish_release, unprocessable,
};
use crate::{
    CatalogState,
    http_compat::FastApiError,
    plugins_marketplace::{kind_name, legacy_kind_name},
};
use brz_http_server::StatusCode;
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};

pub(crate) struct PersonalRelease {
    pub release_id: i64,
    pub created: bool,
    pub storage_key: Option<String>,
    notification: Option<Notification>,
}

struct Notification {
    plugin_id: i64,
    version: String,
    name: String,
    legacy_name: String,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish(
    tx: &mut impl MysqlTransaction,
    plugin_id: i64,
    user_id: i32,
    request_id: i64,
    revision: i64,
    digest: &str,
    package: &[u8],
    parsed: &UploadInfo,
    security_report: &Value,
) -> Result<PersonalRelease, FastApiError> {
    let columns = PLUGIN_QUERY.split_once(" WHERE").unwrap().0;
    let plugin = tx
        .fetch_optional::<_, _, PluginRow>(
            format!("{columns} WHERE plugins.id=? FOR UPDATE"),
            (plugin_id,),
        )
        .await
        .map_err(database_error)?
        .filter(|plugin| plugin.owner_user_id == i64::from(user_id))
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Personal plugin not found"))?;
    if plugin.visibility != "personal"
        || plugin.status == "deleted"
        || plugin.catalog_namespace != format!("personal/{user_id}")
    {
        return Err(conflict("Source plugin is not a personal plugin"));
    }
    validate_name(&parsed.name, &plugin.slug)?;
    let current = current_release(tx, &plugin).await?;
    let result = publish_release(
        tx, &plugin, package, parsed, security_report, 0, "",
        json!({"kind":"publication_source","requestId":request_id,"revision":revision,"snapshotSha256":digest}),
        current.as_ref(),"personal",digest
    ).await?;
    Ok(PersonalRelease {
        release_id: result.release_id,
        created: result.created,
        storage_key: result.storage_key,
        notification: result.promoted.then(|| Notification {
            plugin_id,
            version: parsed.version.clone().unwrap_or_default(),
            name: kind_name(&plugin.catalog_namespace, &plugin.slug),
            legacy_name: legacy_kind_name(&plugin.slug),
        }),
    })
}

impl PersonalRelease {
    /// Only newly promoted releases notify installs after commit.
    pub(crate) async fn notify(&self, state: &CatalogState) {
        if let Some(notification) = &self.notification
            && let Err(error) = notification.dispatch(state, self.release_id).await
        {
            tracing::warn!(release_id=self.release_id,%error,"Plugin notification failed after publication");
        }
    }
}

impl Notification {
    async fn dispatch(&self, state: &CatalogState, release_id: i64) -> anyhow::Result<()> {
        let Some(redis) = &state.redis else {
            anyhow::bail!("Plugin release notification requires Redis")
        };
        // Match current and pre-namespace installation names using the same
        // indexed selection as access revocation. The plugin ID disambiguates aliases.
        let users: Vec<(i64,)> = state
            .mysql
            .fetch_all(
                "SELECT DISTINCT user_id FROM kinds WHERE name IN (?,?) AND kind='InstalledPlugin' \
             AND namespace='default' AND is_active=true \
             AND JSON_EXTRACT(json,'$.spec.pluginId')=? \
             AND NOT (JSON_EXTRACT(json,'$.spec.releaseId') <=> ?) \
             AND BINARY JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.source.type'))='marketplace' \
             AND BINARY JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.updatePolicy'))='auto'",
                (
                    self.name.as_str(),
                    self.legacy_name.as_str(),
                    self.plugin_id,
                    release_id,
                ),
            )
            .await?;
        emit_release(
            redis,
            self.plugin_id,
            release_id,
            &self.version,
            users.into_iter().map(|(user,)| user).collect(),
        )
        .await
    }
}

pub(crate) fn validate_name(name: &str, slug: &str) -> Result<(), FastApiError> {
    if matches!(name, "." | "..") || name.contains(['/', '\\', ':', '\0']) {
        return Err(unprocessable(
            "Personal plugin manifest name must be a safe path component",
        ));
    }
    static PATTERN: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new("[^a-z0-9._-]+").expect("slug pattern"));
    if PATTERN.replace_all(&name.to_lowercase(), "-") != slug {
        return Err(unprocessable(
            "Personal plugin slug must match the manifest name",
        ));
    }
    Ok(())
}
