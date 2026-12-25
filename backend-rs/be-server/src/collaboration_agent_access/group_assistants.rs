// SPDX-License-Identifier: Apache-2.0

//! The primary assistant's synchronous evidence skill. SendMessage accepts
//! one structured part. Never forward a remote prompt to the owner's Runtime.
mod directory;
mod documents;
mod pulls;
#[cfg(test)]
pub(super) mod tests;

use super::{AppState, FastApiError, StatusCode};
use crate::auth::RuntimeAccount;
use chrono::{DateTime, TimeDelta, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

type Targets<'a> = BTreeMap<i32, &'a str>;
type References = BTreeMap<i32, Vec<Value>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    #[serde(deserialize_with = "user_id")]
    user_id: i32,
    address: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    jsonrpc: String,
    id: String,
    method: String,
    params: Params,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    message: Message,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    role: String,
    message_id: String,
    parts: [Part; 1],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    data: Evidence,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Evidence {
    group_id: String,
    targets: Vec<Target>,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    source: Source,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Source {
    Documents {
        #[serde(rename = "knowledgeBaseId")]
        id: i32,
    },
    Pulls {
        repository: String,
    },
}

fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid assistant evidence request",
    )
}

fn user_id<'de, D: serde::Deserializer<'de>>(input: D) -> Result<i32, D::Error> {
    let value = String::deserialize(input)?;
    value
        .parse::<i32>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == value)
        .ok_or_else(|| serde::de::Error::custom("Invalid user ID"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

impl Request {
    fn validate(&self) -> Result<(i64, Targets<'_>), FastApiError> {
        let message = &self.params.message;
        let data = &message.parts[0].data;
        let group = directory::positive_id(&data.group_id)?;
        if self.jsonrpc != "2.0"
            || self.method != "SendMessage"
            || !valid_id(&self.id)
            || message.role != "ROLE_USER"
            || !valid_id(&message.message_id)
            || !(1..=super::PAGE_SIZE).contains(&data.targets.len())
            || data.start >= data.end
            || data.end - data.start > TimeDelta::days(31)
            || matches!(data.source, Source::Documents { id } if id <= 0)
        {
            return Err(invalid());
        }
        let mut targets = BTreeMap::new();
        for target in &data.targets {
            if target.address.is_empty()
                || target.address.len() > 256
                || targets
                    .insert(target.user_id, target.address.as_str())
                    .is_some()
            {
                return Err(invalid());
            }
        }
        Ok((group, targets))
    }
}

#[brz_http_server::post("/api/v1/collaboration-agents/group-assistants/a2a", api_log = false)]
#[tracing::instrument(skip_all, name = "collaboration.group_assistant_evidence")]
async fn send_message(
    #[inject(state)] state: &AppState,
    #[auth] actor: RuntimeAccount,
    body: Request,
) -> Result<Value, FastApiError> {
    let (group, targets) = body.validate()?;
    let message = &body.params.message;
    let data = &message.parts[0].data;
    let authorize = || directory::require_targets(state, actor.id, group, &targets);
    authorize().await?;
    let (mut items, truncated) = match &data.source {
        Source::Documents { id } => {
            documents::references(state, actor.id, &targets, *id, data.start, data.end).await?
        }
        Source::Pulls { repository } => {
            pulls::references(state, &actor, &targets, repository, data.start, data.end).await?
        }
    };
    // Group membership or the target's publication can change during a provider read.
    authorize().await?;
    let results = data
        .targets
        .iter()
        .map(|target| {
            let items = items.remove(&target.user_id).unwrap_or_default();
            json!({"userId":target.user_id.to_string(),"address":target.address,"items":items})
        })
        .collect::<Vec<_>>();
    let reply =
        wegent_identity::wework_auth_tokens::uuid4_hex().map_err(|_| FastApiError::internal())?;
    Ok(json!({"jsonrpc":"2.0","id":body.id,"result":{"message":{
        "role":"ROLE_AGENT","messageId":reply,"contextId":message.message_id,
        "parts":[{"data":{"groupId":data.group_id,"results":results,"truncated":truncated}}]
    }}}))
}
