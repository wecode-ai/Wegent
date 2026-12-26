// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Activate a deployment-owned profile. No client-supplied URL, credentials,
//! action definitions or headers enter the shared system catalog.

use brz_http_server::StatusCode;
use brz_mysql::{MysqlTransaction, RequestMysql};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::sql_support::quote_sql_literal;

use super::{PREFIX, Profile, catalog, deployment, managed};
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
    slug: &'static str,
    name: &'static str,
    description: &'static str,
    auth_type: &'static str,
    tools: &'static std::collections::BTreeSet<String>,
    allowed_roles: &'static [String],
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
    fn summary(&'static self, enabled: bool, needs_reactivation: bool, epoch: &str) -> Summary {
        let revision = Sha256::digest(format!(
            "{}:{epoch}:{enabled}:{needs_reactivation}",
            self.revision
        ));
        Summary {
            slug: &self.slug,
            name: &self.name,
            description: &self.description,
            auth_type: self.auth_type(),
            tools: &self.tools,
            allowed_roles: &self.allowed_roles,
            enabled,
            needs_reactivation,
            revision: format!("{revision:x}"),
        }
    }

    fn current(&'static self, app: Option<&ConnectorApp>) -> Summary {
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
        &'static self,
        app: Option<&ConnectorApp>,
        change: &Activation,
        tools: Vec<Value>,
    ) -> Result<(Summary, Option<Value>), FastApiError> {
        let current = self.current(app);
        if current.revision != change.revision
            || app.is_some_and(|a| !managed(a) || a.slug != self.slug)
        {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Connector profile has changed or the name is in use",
            ));
        }
        // Both choices on a suspended activation must retire the old epoch.
        // Otherwise reverting the deployment can resurrect a disabled grant.
        if !current.needs_reactivation && current.enabled == change.enabled {
            return Ok((current, None));
        }
        let epoch = format!("{PREFIX}{}:{}", self.revision, grant::new_generation()?);
        let document = self.document(change.enabled, &epoch, tools);
        Ok((self.summary(change.enabled, false, &epoch), Some(document)))
    }

    fn document(&self, enabled: bool, epoch: &str, tools: Vec<Value>) -> Value {
        json!({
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
        })
    }
}

#[brz_http_server::get("/api/admin/connector-profiles")]
async fn profiles(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
) -> Result<Vec<Summary>, FastApiError> {
    ensure_admin(&admin)?;
    let configured = &deployment()?.profiles;
    if configured.is_empty() {
        return Ok(vec![]);
    }
    let rows = db::named_apps(&mysql, configured.keys().map(String::as_str))
        .await
        .map_err(|_| FastApiError::internal())?;
    let apps: BTreeMap<_, _> = rows
        .iter()
        .map(|row| (&row.kinds_name, row_to_app(row)))
        .collect();
    Ok(configured
        .values()
        .map(|p| p.current(apps.get(&p.slug)))
        .collect())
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
    let profile = deployment()?.profiles.get(&slug).ok_or_else(|| {
        FastApiError::detail(StatusCode::NOT_FOUND, "Connector profile not found")
    })?;
    // Never hold a database transaction during network I/O. Deactivation must
    // remain possible even if the runtime is unavailable.
    let tools = if change.enabled {
        catalog::definitions(profile).await?
    } else {
        vec![]
    };
    transaction_outcome::run(
        &mysql,
        async |tx| {
            let result = save(tx, profile, &change, tools).await?;
            Ok(Completion::Commit(result))
        },
        FastApiError::internal,
    )
    .await
}

async fn save(
    tx: &mut impl MysqlTransaction,
    profile: &'static Profile,
    change: &Activation,
    tools: Vec<Value>,
) -> Result<Summary, FastApiError> {
    // Kinds have no unique natural key. Serialize initial publications on
    // one existing row even with READ COMMITTED, before looking up the app.
    // Later changes serialize on the app itself. Never lock during discovery.
    if change.enabled && change.revision == profile.current(None).revision {
        let _: brz_mysql::MysqlRow = tx
            .fetch_one("SELECT id FROM users ORDER BY id LIMIT 1 FOR UPDATE", ())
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
        ] {
            assert!(
                routes
                    .iter()
                    .any(|route| route.path == path && route.methods & method != 0)
            );
        }
    }
}
