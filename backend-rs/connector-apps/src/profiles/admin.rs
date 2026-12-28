// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Activate a deployment-owned profile. No client-supplied URL, credentials,
//! action definitions or headers enter the shared system catalog.

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlTransaction, RequestMysql};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::sql_support::quote_sql_literal;

use super::{PREFIX, Profile, ReleaseRef, catalog, deployment, managed, releases};
use crate::{
    ConnectorApp,
    admin_connector_apps::handler::ensure_admin,
    apps_installed::{db, service::row_to_app},
    auth::SessionUser,
    http_compat::FastApiError,
    oauth::grant,
};

#[derive(Serialize)]
struct Summary {
    slug: String,
    name: String,
    description: String,
    auth_type: &'static str,
    tools: BTreeSet<String>,
    allowed_roles: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    release: Option<ReleaseRef>,
    enabled: bool,
    needs_reactivation: bool,
    revision: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Activation {
    enabled: bool,
    revision: String,
}

impl Profile {
    fn summary(&self, enabled: bool, needs_reactivation: bool, epoch: &str) -> Summary {
        let revision = Sha256::digest(format!(
            "{}:{epoch}:{enabled}:{needs_reactivation}",
            self.revision
        ));
        Summary {
            slug: self.slug.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            auth_type: self.auth_type(),
            tools: self.tools.clone(),
            allowed_roles: self.allowed_roles.clone(),
            release: self.release.clone(),
            enabled,
            needs_reactivation,
            revision: format!("{revision:x}"),
        }
    }

    fn current(&self, app: Option<&ConnectorApp>) -> Summary {
        app.map_or_else(
            || self.summary(false, false, ""),
            |app| {
                self.summary(
                    managed(app) && app.enabled,
                    app.activation_suspended,
                    &app.oauth_epoch,
                )
            },
        )
    }

    fn transition(
        &self,
        app: Option<&ConnectorApp>,
        change: &Activation,
        tools: Vec<Value>,
    ) -> Result<(Summary, Option<Value>), FastApiError> {
        // Compare the submitted revision with the installed release, not the
        // one selected for upgrade. A different piece needs a separate slug.
        let previous = app.and_then(|a| a.imported.as_deref());
        if app.is_none() && self.release.is_some() && super::reserved(&self.slug) {
            return Err(conflict());
        }
        if app.is_some()
            && (self.release.is_some() != previous.is_some()
                || previous.is_some_and(|p| p.piece != self.piece))
        {
            return Err(conflict());
        }
        let installed = previous.unwrap_or(self);
        let current = installed.current(app);
        if current.revision != change.revision
            || app.is_some_and(|a| !managed(a) || a.slug != self.slug)
        {
            return Err(conflict());
        }
        // Both choices on a suspended activation must retire the old epoch.
        // Otherwise reverting the deployment can resurrect a disabled grant.
        if !current.needs_reactivation
            && current.enabled == change.enabled
            && installed.revision == self.revision
        {
            return Ok((current, None));
        }
        let epoch = format!("{PREFIX}{}:{}", self.revision, grant::new_generation()?);
        let document = self.document(change.enabled, &epoch, tools);
        Ok((self.summary(change.enabled, false, &epoch), Some(document)))
    }

    pub(super) fn document(&self, enabled: bool, epoch: &str, tools: Vec<Value>) -> Value {
        let mut document = json!({
            "apiVersion":"agent.wecode.io/v1",
            "kind":"ConnectorApp",
            "metadata":{"name":self.slug,"namespace":"system"},
            "spec":{
                "name":self.name, "description":self.description, "enabled":enabled,
                "allowedRoles":self.allowed_roles,
                "visibility":if self.allowed_roles.is_empty() {"all"} else {"roles"},
                "transport":"http", "authType":self.auth_type(), "mcpUrl":self.endpoint,
                "toolLoadingMode":"lazy", "keywords":self.keywords,
                "toolAllowlist":self.tools, "httpTools":tools, "oauthClientEpoch":epoch,
                "oauthScope":self.oauth.as_ref().map(|client|&client.scope),
                "oauthClientRegistered":self.oauth.is_some(),
            }
        });
        if self.release.is_some() || self.assistant.is_some() {
            document["spec"]["pieceProfile"] = json!(self);
        }
        document
    }
}

fn conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Connector profile has changed or the name is in use",
    )
}

fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid connector release selection",
    )
}

#[brz_http_server::get("/api/admin/connector-profiles")]
async fn profiles(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
) -> Result<Vec<Summary>, FastApiError> {
    ensure_admin(&admin)?;
    let service = deployment()?;
    if service.base.is_empty() {
        return Ok(vec![]);
    }
    // Both sources share the same published rows. Do not contact the runtime
    // or fetch the complete package directory to render the management page.
    let rows: Vec<db::KindRow> = mysql
        .fetch_all(
            format!(
                "SELECT {} FROM kinds WHERE kinds.namespace = 'system' AND kinds.user_id = 0 \
         AND kinds.kind = 'ConnectorApp' AND kinds.is_active = 1 AND kinds.name LIKE 'ap-%'",
                db::SUMMARY_COLUMNS
            ),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    let mut summaries: BTreeMap<_, _> = service
        .profiles
        .iter()
        .map(|(slug, profile)| (slug.as_str(), profile.current(None)))
        .collect();
    for row in &rows {
        let app = row_to_app(row);
        if let Some(profile) =
            installed_profile(&app.slug, app.imported.as_deref(), &service.profiles)
        {
            summaries.insert(&row.kinds_name, profile.current(Some(&app)));
        }
    }
    Ok(summaries.into_values().collect())
}

// A later change to the static deployment file cannot take over a live
// installation. Listing and changing its activation must agree on ownership.
fn installed_profile<'a>(
    slug: &str,
    imported: Option<&'a Profile>,
    configured: &'a BTreeMap<String, Profile>,
) -> Option<&'a Profile> {
    imported
        .or_else(|| configured.get(slug))
        .filter(|p| p.slug == slug)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    slug: String,
    name: String,
    auth_type: String,
    tools: BTreeSet<String>,
    allowed_roles: Vec<String>,
    revision: Option<String>,
}

#[brz_http_server::post("/api/admin/connector-releases/:digest/import")]
async fn import_release(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
    digest: String,
    body: &[u8],
) -> Result<Summary, FastApiError> {
    ensure_admin(&admin)?;
    if body.len() > 32_768 {
        return Err(invalid());
    }
    let selection: Selection = serde_json::from_slice(body).map_err(|_| invalid())?;
    let release = releases::fetch(&digest).await?;
    let profile = release.profile(
        selection.slug,
        selection.name,
        selection.tools,
        selection.allowed_roles,
    )?;
    if selection.auth_type != profile.auth_type() {
        return Err(conflict());
    }
    let tools = release.definitions(&profile)?;
    let change = Activation {
        enabled: true,
        revision: selection
            .revision
            .unwrap_or_else(|| profile.current(None).revision),
    };
    publish(&mysql, &profile, &change, tools).await
}

#[brz_http_server::put("/api/admin/connector-profiles/:slug")]
async fn activate(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
    slug: String,
    body: &[u8],
) -> Result<Summary, FastApiError> {
    ensure_admin(&admin)?;
    let change: Activation = serde_json::from_slice(body).map_err(|_| {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid connector profile change",
        )
    })?;
    let service = deployment()?;
    let imported = db::projected_app_by_slug(&mysql, &slug, db::SUMMARY_COLUMNS)
        .await
        .map_err(|_| FastApiError::internal())?
        .and_then(|row| row_to_app(&row).imported);
    let profile = installed_profile(&slug, imported.as_deref(), &service.profiles)
        .ok_or_else(|| FastApiError::not_found("Connector profile not found"))?;
    // Revalidate the immutable release before enabling. Deactivation must
    // remain available even when the release or runtime is offline.
    let tools = if change.enabled {
        catalog::definitions(profile).await?
    } else {
        vec![]
    };
    publish(&mysql, profile, &change, tools).await
}

async fn publish(
    mysql: &impl Mysql,
    profile: &Profile,
    change: &Activation,
    tools: Vec<Value>,
) -> Result<Summary, FastApiError> {
    transaction_outcome::run(
        mysql,
        async |tx| {
            let result = save(tx, profile, change, tools).await?;
            Ok(Completion::Commit(result))
        },
        FastApiError::internal,
    )
    .await
}

async fn save(
    tx: &mut impl MysqlTransaction,
    profile: &Profile,
    change: &Activation,
    tools: Vec<Value>,
) -> Result<Summary, FastApiError> {
    if change.enabled && change.revision == profile.current(None).revision {
        db::lock_catalog_creation(tx)
            .await
            .map_err(|_| FastApiError::internal())?;
    }
    let slug = quote_sql_literal(&profile.slug);
    let predicate = format!(
        "kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' AND kinds.name = {slug} AND kinds.user_id = 0"
    );
    let row = grant::locked_kind(tx, &predicate)
        .await
        .map_err(|_| FastApiError::internal())?;
    let app = row.as_ref().map(row_to_app);
    let (summary, update) = profile.transition(app.as_ref(), change, tools)?;
    let Some(document) = update else {
        return Ok(summary);
    };
    if let Some(row) = row {
        grant::update_document(tx, &row, &document, true)
            .await
            .map_err(|_| FastApiError::internal())?;
    } else {
        let payload = quote_sql_literal(&crate::json_compat::python_json_value(&document));
        tx.execute(format!("INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES (0, 'ConnectorApp', {slug}, 'system', {payload}, 1, NOW(), NOW())"),()).await.map_err(|_|FastApiError::internal())?;
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_later_static_preset_cannot_displace_an_installed_release() {
        let preset: Profile = serde_json::from_value(json!({
            "slug":"ap-chat", "name":"Preset", "piece":"chat", "tools":["read"]
        }))
        .unwrap();
        let slug = preset.slug.clone();
        let presets = BTreeMap::from([(slug.clone(), preset)]);
        let installed: Profile = serde_json::from_value(json!({
            "slug":slug, "name":"Existing", "piece":"chat", "tools":["read"],
            "release":{"piece":"chat", "version":"1.0.0", "digest":"a".repeat(64)}
        }))
        .unwrap();
        let target = installed_profile(&slug, Some(&installed), &presets).unwrap();
        assert_eq!(target.release, installed.release);
        assert!(
            installed_profile(&slug, None, &presets)
                .unwrap()
                .release
                .is_none()
        );
    }

    #[test]
    fn disabling_a_suspended_activation_retires_its_grants_even_on_config_rollback() {
        static PROFILE: std::sync::LazyLock<Profile> = std::sync::LazyLock::new(|| {
            let mut profile: Profile = serde_json::from_value(json!({
                "slug":"ap-chat","name":"Chat","piece":"slack","tools":["slack_get_channel_info"],
                "fields":[{"key":"token","label":"Token","secret":true}]
            }))
            .unwrap();
            profile.prepare("http://runtime").unwrap();
            profile
        });
        let old = "piece-v1:previous:activation";
        let mut row = db::KindRow {
            kinds_id: 1,
            kinds_user_id: 0,
            kinds_kind: "ConnectorApp".into(),
            kinds_name: PROFILE.slug.clone(),
            kinds_namespace: "system".into(),
            kinds_json: brz_mysql::Json(PROFILE.document(true, old, vec![]).into()),
            kinds_is_active: true,
            kinds_created_at: Default::default(),
            kinds_updated_at: Default::default(),
        };
        let app = row_to_app(&row);
        let suspended = PROFILE.current(Some(&app));
        assert!(!suspended.enabled && suspended.needs_reactivation);
        let change = Activation {
            enabled: false,
            revision: suspended.revision,
        };
        let (summary, document) = PROFILE.transition(Some(&app), &change, vec![]).unwrap();
        let document =
            document.expect("explicit disable must persist even when access is suspended");
        assert_eq!(document["spec"]["enabled"], false);
        assert_ne!(document["spec"]["oauthClientEpoch"], old);
        assert!(!summary.enabled && !summary.needs_reactivation);
        row.kinds_json = brz_mysql::Json(document.into());
        let disabled = row_to_app(&row);
        assert!(
            PROFILE
                .transition(Some(&disabled), &change, vec![])
                .is_err()
        );
        let repeat = Activation {
            enabled: false,
            revision: summary.revision,
        };
        assert!(
            PROFILE
                .transition(Some(&disabled), &repeat, vec![])
                .unwrap()
                .1
                .is_none()
        );
    }

    #[test]
    fn admin_profile_routes_are_registered() {
        use brz_http_server::__private::inventory;
        let routes = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .collect::<Vec<_>>();
        for (method, path) in [
            (1u16 << 1, "/api/admin/connector-profiles"),
            (1u16 << 6, "/api/admin/connector-profiles/:slug"),
            (1u16 << 1, "/api/admin/connector-releases"),
            (1u16 << 1, "/api/admin/connector-releases/:digest"),
            (1u16 << 5, "/api/admin/connector-releases/:digest/import"),
            (1u16 << 5, "/api/admin/connector-marketplace/search"),
            (1u16 << 5, "/api/admin/connector-marketplace/install"),
            (1u16 << 5, "/api/admin/connector-marketplace/publish"),
        ] {
            assert!(
                routes
                    .iter()
                    .any(|route| route.path == path && route.methods & method != 0)
            );
        }
    }
}
