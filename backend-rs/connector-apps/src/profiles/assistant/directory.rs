// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Only metadata passes between the personal marketplace and the installer.
//! In particular the administration install and publish operations are never
//! available through these handlers.

use crate::{
    auth::SessionUser,
    http_compat::FastApiError,
    profiles::{
        CredentialField,
        releases::{
            label,
            marketplace::{Operation, send},
            text, valid_identity, valid_key,
        },
    },
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    query: String,
    offset: u32,
}

#[derive(Serialize, Deserialize)]
struct Resolve {
    piece: String,
    version: String,
}

#[derive(Serialize, Deserialize)]
struct Page {
    total: u32,
    items: Vec<Offer>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Action {
    pub(super) name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) title: Option<String>,
    #[serde(skip_serializing)]
    pub(super) change: Option<super::Change>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    watch: Option<&'static str>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Offer {
    pub(super) piece: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) revision: Option<String>,
    pub(super) version: String,
    pub(super) name: String,
    pub(super) description: String,
    pub(super) tools: Vec<Action>,
    #[serde(skip_serializing)]
    pub(super) fields: Vec<CredentialField>,
    #[serde(skip_serializing)]
    pub(super) digest: Option<String>,
    available: bool,
    #[serde(skip_deserializing)]
    auth_type: &'static str,
}

impl Offer {
    fn valid(&self) -> bool {
        let mut keys = BTreeSet::new();
        let id = if self.available {
            self.piece.as_str()
        } else {
            self.piece
                .strip_prefix("@activepieces/")
                .unwrap_or(&self.piece)
        };
        valid_identity(id, &self.version, 83)
            && match &self.revision {
                Some(revision) => self.available && crate::profiles::valid_digest(revision),
                None => !self.available,
            }
            && self
                .digest
                .as_ref()
                .is_none_or(|d| self.available && crate::profiles::valid_digest(d))
            && label(&self.name)
            && text(&self.description, 512)
            && self.fields.len() <= 16
            && self.available != self.tools.is_empty()
            && (self.available || self.fields.is_empty())
            && self.tools.len() <= 128
            && self.tools.iter().all(|t| {
                valid_key(&t.name)
                    && keys.insert(&t.name)
                    && t.title.as_ref().is_none_or(|title| label(title))
                    && text(&t.description, 2048)
                    && t.change.as_ref().is_none_or(super::Change::valid)
            })
            && self
                .fields
                .iter()
                .all(|f| valid_key(&f.key) && label(&f.label))
    }
}

impl Operation for Search {
    const PATH: &'static str = "personal/search";
    type Reply = Page;

    fn valid(&self) -> bool {
        text(&self.query, 100)
    }

    fn accepts(&self, page: &Page) -> bool {
        page.items.len() <= 20
            && page.items.len() <= page.total.saturating_sub(self.offset) as usize
            && page.items.iter().all(Offer::valid)
    }
}

impl Operation for Resolve {
    const PATH: &'static str = "personal/resolve";
    type Reply = Offer;

    fn valid(&self) -> bool {
        valid_identity(&self.piece, &self.version, 77)
    }

    fn accepts(&self, item: &Offer) -> bool {
        item.available && item.piece == self.piece && item.version == self.version && item.valid()
    }
}

#[brz_http_server::post("/api/assistant-connectors/search")]
async fn search(#[auth] _user: SessionUser, body: Search) -> Result<Page, FastApiError> {
    let mut page = send(&body).await?;
    for item in &mut page.items {
        for action in &mut item.tools {
            action.watch = action.change.as_ref().map(super::Change::mode);
        }
        item.auth_type = if item.fields.is_empty() {
            "none"
        } else {
            "bearer"
        };
    }
    Ok(page)
}

pub(super) async fn resolve(piece: String, version: String) -> Result<Offer, FastApiError> {
    send(&Resolve { piece, version }).await
}
