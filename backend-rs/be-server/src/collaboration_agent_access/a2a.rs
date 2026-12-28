// SPDX-License-Identifier: Apache-2.0

//! One A2A surface. The authenticated initiator stays the principal at every hop.
mod delivery;
mod registry;
#[cfg(test)]
pub(super) use registry::{verify_address, verify_card};
mod tasks;
#[cfg(test)]
pub(super) mod tests;

use super::{
    FastApiError, StatusCode,
    group_assistants::{self as evidence, directory, valid_id},
};
use crate::auth::RuntimeAccount;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::Arc};

type Result<T> = std::result::Result<T, FastApiError>;

fn invalid() -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid A2A request")
}
fn unavailable() -> FastApiError {
    FastApiError::not_found("A2A recipient or task unavailable")
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Target {
    Agent {
        team_id: i64,
        instance_id: String,
    },
    Assistant {
        group_id: String,
        user_id: String,
        address: String,
        source: evidence::Source,
        start: chrono::DateTime<chrono::Utc>,
        end: chrono::DateTime<chrono::Utc>,
    },
    External {
        project_id: String,
        agent_id: String,
        approved_text: String,
    },
}

impl Target {
    fn identity(&self) -> Result<String> {
        match self {
            Self::Agent {
                team_id,
                instance_id,
            } if *team_id > 0 && valid_id(instance_id) => Ok(format!("team:{team_id}")),
            Self::Assistant {
                group_id,
                user_id,
                address,
                source,
                start,
                end,
            } if valid_id(address) => {
                let user =
                    i32::try_from(directory::positive_id(user_id)?).map_err(|_| invalid())?;
                let window = evidence::Window {
                    group_id: group_id.clone(),
                    source: source.clone(),
                    start: *start,
                    end: *end,
                };
                window.group()?;
                Ok(format!("assistant:{user}"))
            }
            Self::External {
                project_id,
                agent_id,
                approved_text,
            } if valid_id(agent_id) && valid_text(approved_text) => {
                directory::positive_id(project_id).map_err(|_| invalid())?;
                Ok(format!("external:{project_id}:{agent_id}"))
            }
            _ => Err(invalid()),
        }
    }
}

fn valid_text(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 16384
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    device_id: String,
    targets: Vec<Target>,
    #[serde(default)]
    peers: Vec<Target>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_all_peers: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Text {
    text: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Data {
    data: Route,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    role: String,
    message_id: String,
    context_id: Option<String>,
    parts: (Text, Data),
}

impl Message {
    fn validate(&self) -> Result<()> {
        let (text, data) = &self.parts;
        let route = &data.data;
        if self.role != "ROLE_USER"
            || !valid_id(&self.message_id)
            || self.context_id.as_deref().is_some_and(|s| !valid_id(s))
            || !valid_text(&text.text)
            || route.device_id.trim().is_empty()
            || route.device_id.len() > 256
            || !(1..=super::PAGE_SIZE).contains(&route.targets.len())
            || route.peers.len() > 8
            || (route.require_all_peers && route.peers.is_empty())
            || (!route.peers.is_empty()
                && !matches!(route.targets.as_slice(), [Target::Agent { .. }]))
        {
            return Err(invalid());
        }
        let mut seen = BTreeSet::new();
        for target in route.targets.iter().chain(&route.peers) {
            if !seen.insert(target.identity()?) {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    jsonrpc: String,
    id: String,
    method: String,
    params: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SendParams {
    message: Message,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskId {
    id: String,
}

#[cfg(test)]
use crate::AppState;

/// Shared by the request and asynchronous A2A deliveries.
pub(crate) struct DeliveryResources {
    pub mysql: MysqlService,
    pub redis: Option<RedisService>,
    pub resolvers: EntityResolvers,
    pub auth: AuthConfig,
    pub decision_http: brz_http::Client,
    pub erp: Arc<dyn ErpProvider + Send + Sync>,
    pub socketio_rpc: Option<Arc<SocketIoRpc>>,
}

impl DeliveryResources {
    fn resource_lookup(&self) -> ResourceLookup<'_> {
        ResourceLookup {
            mysql: &self.mysql,
            redis: self.redis.as_ref(),
            entity_resolvers: &self.resolvers,
        }
    }
}

#[brz_http_server::post("/api/v1/collaboration-agents/a2a", api_log = false)]
#[tracing::instrument(skip_all, name = "collaboration.a2a")]
async fn rpc(
    #[inject(a2a_delivery)] state: &Arc<DeliveryResources>,
    #[auth] actor: RuntimeAccount,
    body: Request,
) -> Result<Value> {
    if body.jsonrpc != "2.0" || !valid_id(&body.id) {
        return Err(invalid());
    }
    let task = match body.method.as_str() {
        "SendMessage" => {
            let SendParams { message } =
                serde_json::from_value(body.params).map_err(|_| invalid())?;
            message.validate()?;
            tasks::submit(state, actor, message).await?
        }
        "GetTask" | "CancelTask" => {
            let TaskId { id } = serde_json::from_value(body.params).map_err(|_| invalid())?;
            if !valid_id(&id) {
                return Err(invalid());
            }
            tasks::get(
                state.resource_lookup(),
                &state.auth,
                &state.decision_http,
                &actor,
                &id,
                body.method == "CancelTask",
            )
            .await?
        }
        _ => return Err(invalid()),
    };
    Ok(json!({"jsonrpc":"2.0","id":body.id,"result":{"task":task}}))
}
