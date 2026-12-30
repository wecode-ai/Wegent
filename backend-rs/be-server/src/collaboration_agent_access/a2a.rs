// SPDX-License-Identifier: Apache-2.0

//! One A2A surface. The authenticated initiator stays the principal at every hop.
mod delivery;
mod recipient;
mod registry;
use recipient::{Recipient, ReplyPolicy};
#[cfg(test)]
pub(super) use registry::{verify_address, verify_card};
mod tasks;
#[cfg(test)]
pub(super) mod tests;

use super::{
    FastApiError, StatusCode,
    group_assistants::{self as members, directory, valid_id},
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
use wegent_protocol::a2a::{Address, valid_content, valid_text};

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
        #[serde(default, skip_serializing_if = "members::Capability::is_message")]
        capability: members::Capability,
    },
    External {
        project_id: String,
        agent_id: String,
        approved_text: String,
    },
}

impl Target {
    fn address(&self) -> Result<Address<'_>> {
        match self {
            Self::Agent {
                team_id,
                instance_id,
            } if *team_id > 0 && valid_id(instance_id) => Ok(Address::Agent {
                team_id: *team_id,
                instance_id,
            }),
            Self::Assistant {
                group_id,
                user_id,
                address,
                capability,
            } if valid_id(address) => {
                i32::try_from(directory::positive_id(user_id)?).map_err(|_| invalid())?;
                directory::positive_id(group_id)?;
                capability.validate()?;
                Ok(Address::Assistant {
                    group_id,
                    user_id,
                    address,
                })
            }
            Self::External {
                project_id,
                agent_id,
                approved_text,
            } if valid_id(agent_id) && valid_text(approved_text) => {
                directory::positive_id(project_id).map_err(|_| invalid())?;
                Ok(Address::External {
                    project_id,
                    agent_id,
                })
            }
            _ => Err(invalid()),
        }
    }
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
struct RoutingPart {
    data: Route,
}

// The last part is reserved for routing. Data inside earlier parts is opaque,
// even if it contains keys that look like addresses or authorization metadata.
#[derive(Deserialize)]
#[serde(try_from = "Vec<Value>")]
struct Parts {
    content: Value,
    route: Route,
}

impl TryFrom<Vec<Value>> for Parts {
    type Error = &'static str;

    fn try_from(mut parts: Vec<Value>) -> std::result::Result<Self, Self::Error> {
        let routing: RoutingPart = serde_json::from_value(parts.pop().ok_or("Missing route")?)
            .map_err(|_| "Invalid route")?;
        let content = match parts.as_mut_slice() {
            [Value::Object(part)] if part.len() == 1 && part.contains_key("text") => part
                .remove("text")
                .filter(Value::is_string)
                .ok_or("Invalid text")?,
            _ => Value::Array(parts),
        };
        if !valid_content(&content) {
            return Err("Invalid message content");
        }
        Ok(Self {
            content,
            route: routing.data,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    role: String,
    message_id: String,
    context_id: Option<String>,
    parts: Parts,
}

impl Message {
    fn validate(&self) -> Result<()> {
        let route = &self.parts.route;
        if self.role != "ROLE_USER"
            || !valid_id(&self.message_id)
            || self.context_id.as_deref().is_some_and(|s| !valid_id(s))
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
        for target in &route.targets {
            if let Target::External { approved_text, .. } = target
                && self.parts.content.as_str() != Some(approved_text.as_str())
            {
                return Err(invalid());
            }
        }
        let mut seen = BTreeSet::new();
        for target in route.targets.iter().chain(&route.peers) {
            if !seen.insert(target.address()?.identity()) {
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
