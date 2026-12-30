// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Self-service activations live outside both the administrator's published
//! catalog and the executor's account-wide connector synchronization.

mod directory;
mod observation;
pub(super) use observation::Change;

use std::collections::{BTreeMap, BTreeSet};

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, RequestMysql};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{AssistantBinding, Profile, ReleaseRef, assistant_store as store, catalog, deployment};
use crate::{
    ConnectorApp,
    apps_catalog::{models::ConnectorAppResponse, service::user_responses},
    apps_installed::{db, service as apps},
    auth::{ReadOnlyRuntimeAccount, SessionUser},
    connector_runtime::{
        models::{ConnectorToolCallResponse, ConnectorToolListResponse},
        service::{call_app_tool, list_connected_tools},
    },
    http_compat::FastApiError,
};

fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid assistant connector selection",
    )
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && id.trim() == id && !id.chars().any(char::is_control)
}

fn check_id(id: &str) -> Result<(), FastApiError> {
    valid_id(id).then_some(()).ok_or_else(invalid)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    assistant_id: String,
    #[serde(default)]
    include_watches: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Install {
    assistant_id: String,
    piece: String,
    version: String,
    revision: String,
    tools: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Remove {
    assistant_id: String,
    slug: String,
}

#[derive(Serialize)]
struct Installation {
    piece: String,
    version: String,
    tools: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    titles: BTreeMap<String, String>,
    app: ConnectorAppResponse,
    watches: Vec<observation::Watch>,
}

#[derive(Serialize)]
struct Installations {
    items: Vec<Installation>,
}

async fn project(
    mysql: &impl Mysql,
    user: i64,
    apps: Vec<ConnectorApp>,
) -> Result<Installations, FastApiError> {
    let responses = user_responses(mysql, &apps, user)
        .await
        .map_err(|_| FastApiError::internal())?;
    let items = apps
        .into_iter()
        .zip(responses)
        .filter_map(|(installed, app)| {
            let watches = observation::watches(&installed);
            let profile = installed.imported?;
            let binding = profile.assistant.as_ref()?;
            Some(Installation {
                piece: profile.piece.clone(),
                version: binding.version.clone(),
                titles: binding.titles.clone(),
                tools: installed.tool_allowlist,
                watches,
                app,
            })
        })
        .collect();
    Ok(Installations { items })
}

#[brz_http_server::post("/api/assistant-connectors/list")]
async fn list(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: SessionUser,
    body: Scope,
) -> Result<Installations, FastApiError> {
    check_id(&body.assistant_id)?;
    let owner = i64::from(user.id);
    let columns = if body.include_watches {
        db::KIND_COLUMNS
    } else {
        db::SUMMARY_COLUMNS
    };
    let apps = store::list(&mysql, owner, &body.assistant_id, columns).await?;
    project(&mysql, owner, apps).await
}

impl Install {
    async fn resolve(self) -> Result<Profile, FastApiError> {
        check_id(&self.assistant_id)?;
        if !super::valid_digest(&self.revision) || !(1..=128).contains(&self.tools.len()) {
            return Err(invalid());
        }
        let tools = self.tools.iter().cloned().collect::<BTreeSet<_>>();
        if tools.len() != self.tools.len()
            || !tools.iter().all(|key| super::releases::valid_key(key))
        {
            return Err(invalid());
        }
        let item = directory::resolve(self.piece, self.version).await?;
        if item.revision.as_deref() != Some(self.revision.as_str()) {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Connector policy changed. Review the available tools again.",
            ));
        }
        let approved: BTreeSet<_> = item
            .tools
            .iter()
            .map(|action| action.name.as_str())
            .collect();
        if tools.iter().any(|tool| !approved.contains(tool.as_str())) {
            return Err(invalid());
        }
        let mut changes = BTreeMap::new();
        let mut titles = BTreeMap::new();
        for action in item.tools {
            if !tools.contains(&action.name) {
                continue;
            }
            if let Some(title) = action.title {
                titles.insert(action.name.clone(), title);
            }
            if let Some(change) = action.change {
                changes.insert(action.name, change);
            }
        }
        let release = item.digest.map(|digest| ReleaseRef {
            digest,
            piece: item.piece.clone(),
            version: item.version.clone(),
        });
        let mut profile = Profile {
            slug: store::new_slug()?,
            name: item.name,
            description: item.description,
            tools,
            keywords: vec![item.piece.clone()],
            piece: item.piece,
            fields: item.fields,
            assistant: Some(AssistantBinding {
                id: self.assistant_id,
                version: item.version,
                changes,
                titles,
            }),
            allowed_roles: vec![],
            oauth: None,
            release,
            endpoint: String::new(),
            revision: String::new(),
        };
        profile
            .prepare(&deployment()?.base)
            .map_err(|_| catalog::mismatch())?;
        Ok(profile)
    }
}

#[brz_http_server::post("/api/assistant-connectors/install")]
async fn install(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: SessionUser,
    body: Install,
) -> Result<Installation, FastApiError> {
    let owner = i64::from(user.id);
    let profile = body.resolve().await?;
    let binding = profile.assistant.as_ref().ok_or_else(invalid)?;
    // Re-check the running image before taking a lock. The directory cannot
    // choose a network destination, action path or input schema.
    let definitions = catalog::definitions(&profile).await?;
    let app = store::install(&mysql, owner, &binding.id, &profile, definitions).await?;
    project(&mysql, owner, vec![app])
        .await?
        .items
        .pop()
        .ok_or_else(FastApiError::internal)
}

#[brz_http_server::post("/api/assistant-connectors/remove")]
async fn remove(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: SessionUser,
    body: Remove,
) -> Result<Value, FastApiError> {
    check_id(&body.assistant_id)?;
    store::remove(&mysql, i64::from(user.id), &body.assistant_id, &body.slug).await?;
    Ok(serde_json::json!({"removed":true}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Discover {
    assistant_id: String,
    user_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invoke {
    assistant_id: String,
    user_id: i64,
    name: String,
    #[serde(default)]
    arguments: Map<String, Value>,
}

// The executor derives the role from its bound conversation. Check its
// account too so a switch of the current device account cannot redirect a call.
fn account(authenticated: i32, expected: i64, assistant: &str) -> Result<i64, FastApiError> {
    check_id(assistant)?;
    let id = i64::from(authenticated);
    if id != expected {
        return Err(FastApiError::forbidden("Assistant account changed"));
    }
    Ok(id)
}

#[brz_http_server::post("/api/assistant-connectors/tools")]
async fn tools(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: ReadOnlyRuntimeAccount,
    body: Discover,
) -> Result<ConnectorToolListResponse, FastApiError> {
    let owner = account(user.id, body.user_id, &body.assistant_id)?;
    let apps = store::list(&mysql, owner, &body.assistant_id, db::KIND_COLUMNS).await?;
    let visible = apps::list_visible_apps(&apps, &*user);
    let grants = apps::grants(&mysql, visible.iter().copied(), owner)
        .await
        .map_err(|_| FastApiError::internal())?;
    let connected = visible
        .into_iter()
        .filter(|app| apps::available(app, &grants));
    let tools = list_connected_tools(&mysql, connected, &*user, &grants, true).await?;
    Ok(ConnectorToolListResponse {
        tools,
        deferred_tools: None,
    })
}

impl Invoke {
    async fn target(
        &self,
        mysql: &impl Mysql,
        owner: i64,
    ) -> Result<(ConnectorApp, &str), FastApiError> {
        if self.name.len() > 300 {
            return Err(invalid());
        }
        let (slug, tool) =
            wegent_protocol::connector::split_tool(&self.name).ok_or_else(invalid)?;
        Ok((
            store::find(mysql, owner, &self.assistant_id, &slug).await?,
            tool,
        ))
    }
}

#[brz_http_server::post("/api/assistant-connectors/call")]
async fn call(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: ReadOnlyRuntimeAccount,
    body: Invoke,
) -> Result<ConnectorToolCallResponse, FastApiError> {
    let owner = account(user.id, body.user_id, &body.assistant_id)?;
    let (app, tool) = body.target(&mysql, owner).await?;
    call_app_tool(&mysql, &*user, &app, tool, &body.arguments).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_and_installation_are_not_supplied_by_the_model() {
        assert!(account(1, 2, "@primary").is_err());
        assert!(account(1, 1, "").is_err());
        assert!(account(1, 1, "@primary").is_ok());
        let mut request = serde_json::json!({
            "piece":"github","version":"1.0.0","revision":"a".repeat(64),
            "tools":["get_repository"],"assistant_id":"dev"
        });
        assert!(serde_json::from_value::<Install>(request.clone()).is_ok());
        request["host"] = Value::String("example.org".into());
        assert!(serde_json::from_value::<Install>(request).is_err());
        let routes = crate::registered_routes();
        for name in [
            "search", "list", "install", "remove", "tools", "call", "observe",
        ] {
            let path = format!("/api/assistant-connectors/{name}");
            assert_eq!(
                routes
                    .iter()
                    .filter(|(p, m)| *p == path && m & (1 << 5) != 0)
                    .count(),
                1
            );
        }
    }
}
