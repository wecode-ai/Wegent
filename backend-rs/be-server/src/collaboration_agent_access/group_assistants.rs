// SPDX-License-Identifier: Apache-2.0

//! Member assistant access and optional, requester-authorized capabilities.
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

#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Capability {
    #[default]
    #[serde(skip)]
    Message,
    PublishedReferences {
        source: Source,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    },
}

impl Capability {
    pub fn is_message(&self) -> bool {
        matches!(self, Self::Message)
    }

    pub fn validate(&self) -> Result<(), FastApiError> {
        if let Self::PublishedReferences { source, start, end } = self
            && (start >= end
                || *end - *start > TimeDelta::days(31)
                || matches!(source, Source::Documents{id} if *id <= 0))
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub async fn resolve(
        &self,
        lookup: ResourceLookup<'_>,
        decision_http: &brz_http::Client,
        actor: &RuntimeAccount,
        group: i64,
        targets: &Targets<'_>,
    ) -> Result<(BTreeMap<i32, String>, Option<(References, bool)>), FastApiError> {
        let names = directory::require_targets(lookup.mysql, actor.id, group, targets).await?;
        let Self::PublishedReferences { source, start, end } = self else {
            return Ok((names, None));
        };
        let result = match source {
            Source::Documents { id } => {
                documents::references(lookup, actor.id, targets, *id, *start, *end).await?
            }
            Source::Pulls { repository } => {
                pulls::references(
                    lookup.mysql,
                    decision_http,
                    actor,
                    targets,
                    repository,
                    *start,
                    *end,
                )
                .await?
            }
        };
        // Recheck membership after the source read.
        let names = directory::require_targets(lookup.mysql, actor.id, group, targets).await?;
        Ok((names, Some(result)))
    }
}
