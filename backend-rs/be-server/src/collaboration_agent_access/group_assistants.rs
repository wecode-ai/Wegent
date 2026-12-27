// SPDX-License-Identifier: Apache-2.0

//! Requester-authorized reference sources for an isolated recipient turn.
pub(super) mod directory;
mod documents;
mod pulls;

use super::{FastApiError, StatusCode};
use crate::auth::RuntimeAccount;
use crate::permissions::ResourceLookup;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) type Targets<'a> = BTreeMap<i32, &'a str>;
pub(super) type References = BTreeMap<i32, Vec<Value>>;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Source {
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

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Window {
    pub group_id: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub source: Source,
}

impl Window {
    pub fn group(&self) -> Result<i64, FastApiError> {
        if self.start >= self.end
            || self.end - self.start > TimeDelta::days(31)
            || matches!(self.source,Source::Documents{id} if id<=0)
        {
            return Err(invalid());
        }
        directory::positive_id(&self.group_id)
    }

    pub async fn read(
        &self,
        lookup: ResourceLookup<'_>,
        decision_http: &brz_http::Client,
        actor: &RuntimeAccount,
        targets: &Targets<'_>,
    ) -> Result<(BTreeMap<i32, String>, References, bool), FastApiError> {
        let group = self.group()?;
        if !(1..=super::PAGE_SIZE).contains(&targets.len())
            || targets.values().any(|id| !valid_id(id))
        {
            return Err(invalid());
        }
        directory::require_targets(lookup.mysql, actor.id, group, targets).await?;
        let result = match &self.source {
            Source::Documents { id } => {
                documents::references(lookup, actor.id, targets, *id, self.start, self.end).await?
            }
            Source::Pulls { repository } => {
                pulls::references(
                    lookup.mysql,
                    decision_http,
                    actor,
                    targets,
                    repository,
                    self.start,
                    self.end,
                )
                .await?
            }
        };
        let names = directory::require_targets(lookup.mysql, actor.id, group, targets).await?;
        Ok((names, result.0, result.1))
    }
}
