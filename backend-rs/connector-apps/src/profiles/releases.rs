// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Browse an operator's reviewed releases. Only the pinned runtime manifest
//! supplies schemas, credential fields and action paths for activation.

pub(super) mod marketplace;

use std::collections::BTreeSet;

use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    CredentialField, Profile, ReleaseRef,
    catalog::{self, Action, Manifest, mismatch, unavailable},
    deployment, identifier, valid_digest,
};
use crate::{
    admin_connector_apps::handler::ensure_admin, auth::SessionUser, http_compat::FastApiError,
};

#[derive(Deserialize, Serialize)]
struct Metadata {
    digest: String,
    piece: String,
    name: String,
    description: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum AuthType {
    None,
    Bearer,
    Oauth2,
}

#[derive(Deserialize, Serialize)]
struct Summary {
    #[serde(flatten)]
    metadata: Metadata,
    version: String,
    tool_count: usize,
    auth_type: AuthType,
}

#[derive(Deserialize)]
pub(super) struct Release {
    #[serde(skip)]
    client: Option<super::OAuthClient>,
    #[serde(flatten)]
    metadata: Metadata,
    #[serde(flatten)]
    manifest: Manifest,
    credential_fields: Vec<CredentialField>,
}

#[derive(Serialize)]
struct Detail {
    #[serde(flatten)]
    summary: Summary,
    credential_fields: Vec<CredentialField>,
    tools: Vec<Action>,
}

// The publisher limits text in JS string units, including for localized names.
pub(super) fn text(value: &str, limit: usize) -> bool {
    value.encode_utf16().count() <= limit
        && value
            .chars()
            .all(|c| !c.is_control() || matches!(c, '\r' | '\n' | '\t'))
}

pub(super) fn label(value: &str) -> bool {
    !value.trim().is_empty() && text(value, 128)
}

pub(super) fn valid_key(value: &str) -> bool {
    identifier(value) && !matches!(value, "__proto__" | "prototype" | "constructor")
}

pub(super) fn valid_identity(piece: &str, version: &str, max_length: usize) -> bool {
    (1..=max_length).contains(&piece.len())
        && !piece.starts_with('-')
        && piece
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && version.len() <= 32
        && catalog::valid_version(version)
}

impl Metadata {
    fn valid(&self, version: &str, tool_count: usize) -> bool {
        valid_digest(&self.digest)
            && valid_identity(&self.piece, version, 77)
            && label(&self.name)
            && text(&self.description, 512)
            && (1..=128).contains(&tool_count)
    }
}

#[brz_http_server::get("/api/admin/connector-releases")]
async fn list_releases(#[auth] admin: SessionUser) -> Result<Option<Vec<Summary>>, FastApiError> {
    ensure_admin(&admin)?;
    let base = &deployment()?.base;
    if base.is_empty() {
        return Ok(None);
    }
    let summaries: Vec<Summary> = catalog::get(&format!("{base}/v1/releases"))
        .await?
        .ok_or_else(unavailable)?;
    let mut seen = BTreeSet::new();
    // The runtime combines two read-only libraries, each capped at 128 releases.
    if summaries.len() > 256
        || summaries.iter().any(|entry| {
            !entry.metadata.valid(&entry.version, entry.tool_count)
                || !seen.insert(&entry.metadata.digest)
        })
    {
        return Err(unavailable());
    }
    Ok(Some(summaries))
}

#[brz_http_server::get("/api/admin/connector-releases/:digest")]
async fn release_detail(
    #[auth] admin: SessionUser,
    digest: String,
) -> Result<Detail, FastApiError> {
    ensure_admin(&admin)?;
    Ok(fetch(&digest).await?.detail())
}

pub(super) async fn fetch(digest: &str) -> Result<Release, FastApiError> {
    let mut release = artifact(digest).await?;
    if release.manifest.oauth
        && let Some(client) = super::live_oauth::configured(digest).await?
    {
        release.client = Some(client);
        release.credential_fields.clear();
    }
    Ok(release)
}

// An administrator can separately publish the same bytes with a deployment
// OAuth client. That registration is not part of the private installation.
pub(super) async fn artifact(digest: &str) -> Result<Release, FastApiError> {
    if !valid_digest(digest) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid connector release digest",
        ));
    }
    let base = &deployment()?.base;
    let missing = || FastApiError::not_found("Connector release not found");
    if base.is_empty() {
        return Err(missing());
    }
    let release: Release = catalog::get(&format!("{base}/v1/releases/{digest}"))
        .await?
        .ok_or_else(missing)?;
    release.validate(digest)?;
    Ok(release)
}

impl Release {
    fn validate(&self, digest: &str) -> Result<(), FastApiError> {
        let manifest = &self.manifest;
        let fields = &self.credential_fields;
        let mut keys = BTreeSet::new();
        if self.metadata.digest != digest
            || !self.metadata.valid(&manifest.version, manifest.tools.len())
            || fields.len() > 16
            || fields.len() != manifest.fields.len()
            || fields.iter().zip(&manifest.fields).any(|(field, key)| {
                field.key != *key || !valid_key(key) || !keys.insert(key) || !label(&field.label)
            })
            || (!fields.is_empty() && !fields.iter().any(|field| field.secret))
            || (manifest.oauth && manifest.fields != ["token"])
            || !manifest
                .tools
                .values()
                .all(|action| valid_action(action, !fields.is_empty()))
        {
            return Err(unavailable());
        }
        Ok(())
    }

    fn detail(self) -> Detail {
        let summary = Summary {
            metadata: self.metadata,
            version: self.manifest.version,
            tool_count: self.manifest.tools.len(),
            auth_type: if self.client.is_some() {
                AuthType::Oauth2
            } else if self.credential_fields.is_empty() {
                AuthType::None
            } else {
                AuthType::Bearer
            },
        };
        Detail {
            summary,
            credential_fields: self.credential_fields,
            tools: self.manifest.tools.into_values().collect(),
        }
    }

    fn reference(&self) -> ReleaseRef {
        ReleaseRef {
            digest: self.metadata.digest.clone(),
            piece: self.metadata.piece.clone(),
            version: self.manifest.version.clone(),
        }
    }

    pub(super) fn profile(
        &self,
        slug: String,
        name: String,
        tools: BTreeSet<String>,
        allowed_roles: Vec<String>,
    ) -> Result<Profile, FastApiError> {
        if !label(&name)
            || slug == "ap-"
            || slug.bytes().any(|b| b.is_ascii_uppercase())
            // Match the width of users.role, including custom roles.
            || allowed_roles.iter().any(|role| {
                role.trim() != role || role.chars().count() > 20 || role.chars().any(char::is_control)
            })
            || tools.len() > self.manifest.tools.len()
            || tools
                .iter()
                .any(|name| !self.manifest.tools.contains_key(name))
        {
            return Err(mismatch());
        }
        let mut profile = Profile {
            slug,
            name,
            piece: self.metadata.piece.clone(),
            description: self.metadata.description.clone(),
            keywords: vec![self.metadata.piece.clone()],
            tools,
            allowed_roles,
            fields: self.credential_fields.clone(),
            oauth: self.client.clone(),
            release: Some(self.reference()),
            assistant: None,
            endpoint: String::new(),
            revision: String::new(),
        };
        profile
            .prepare(&deployment()?.base)
            .map_err(|_| mismatch())?;
        Ok(profile)
    }

    pub(super) fn definitions(&self, profile: &Profile) -> Result<Vec<Value>, FastApiError> {
        if profile.release.as_ref() != Some(&self.reference())
            || profile.piece != self.metadata.piece
            || profile.description != self.metadata.description
            || profile.oauth != self.client
            || profile.fields.len() != self.credential_fields.len()
            || profile
                .fields
                .iter()
                .zip(&self.credential_fields)
                .any(|(a, b)| a.key != b.key || a.label != b.label || a.secret != b.secret)
        {
            return Err(mismatch());
        }
        self.manifest.select(profile)
    }
}

// Generated releases expose flat, scalar inputs. Do not pass through references
// to external schemas or runtime-specific metadata to the model.
fn valid_action(action: &Action, authenticated: bool) -> bool {
    let schema = &action.input_schema;
    let Some(properties) = schema["properties"].as_object() else {
        return false;
    };
    let Some(required) = schema["required"].as_array() else {
        return false;
    };
    let Some(remote) = action.annotations["openWorldHint"].as_bool() else {
        return false;
    };
    let mut seen = BTreeSet::new();
    action.read_only()
        && valid_key(&action.name)
        && label(&action.display_name)
        && text(&action.description, 2048)
        && (!authenticated || remote)
        && action
            .annotations
            .as_object()
            .is_some_and(|obj| obj.len() == 4)
        && schema.as_object().is_some_and(|obj| obj.len() == 4)
        && properties.len() <= 128
        && required.iter().all(|key| {
            key.as_str()
                .is_some_and(|key| properties.contains_key(key) && seen.insert(key))
        })
        && properties
            .iter()
            .all(|(key, prop)| valid_key(key) && valid_input(prop, remote))
}

fn valid_input(prop: &Value, remote: bool) -> bool {
    let Some(obj) = prop.as_object() else {
        return false;
    };
    if !prop["description"].as_str().is_some_and(label) {
        return false;
    }
    // Accept only the fixed constraints generated by release-policy.mjs.
    match prop["type"].as_str() {
        Some("number" | "boolean") => obj.len() == 2,
        Some("string") if remote => {
            obj.len() == 5
                && prop["minLength"] == 1
                && prop["maxLength"] == 512
                && prop["pattern"] == "^[.]*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$"
        }
        Some("string") => obj.len() == 4 && prop["minLength"] == 0 && prop["maxLength"] == 16384,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest() -> Value {
        json!({
            "digest":"a".repeat(64), "piece":"records", "version":"1.2.3",
            "name":"Records", "description":"Record lookup",
            "fields":["token"], "oauth":false,
            "credential_fields":[{"key":"token","label":"Access token","secret":true}],
            "tools":[{
                "name":"lookup","displayName":"Lookup","description":"Read",
                "inputSchema":{"type":"object","additionalProperties":false,"required":["id"],
                    "properties":{"id":{"type":"number","description":"ID"}}},
                "annotations":{"readOnlyHint":true,"destructiveHint":false,
                    "idempotentHint":true,"openWorldHint":true}
            }]
        })
    }

    #[test]
    fn release_detail_only_exposes_review_metadata() {
        let mut document = manifest();
        document["tools"][0]["path"] = json!("not part of the public contract");
        let release: Release = serde_json::from_value(document).unwrap();
        release.validate(&"a".repeat(64)).unwrap();
        let detail = serde_json::to_value(release.detail()).unwrap();
        assert_eq!(detail["auth_type"], "bearer");
        assert_eq!(detail["tool_count"], 1);
        assert_eq!(
            detail["tools"],
            json!([
                {"name":"lookup","display_name":"Lookup","description":"Read"}
            ])
        );
        assert!(detail.get("fields").is_none() && detail.get("oauth").is_none());
    }

    #[test]
    fn a_mismatched_release_or_unreviewed_schema_cannot_be_imported() {
        let valid = |value| {
            serde_json::from_value::<Release>(value)
                .is_ok_and(|release| release.validate(&"a".repeat(64)).is_ok())
        };
        let original = manifest();
        for (path, value) in [
            ("/digest", json!("b".repeat(64))),
            ("/piece", json!("../other")),
            ("/credential_fields/0/key", json!("other")),
            ("/credential_fields/0/secret", json!(false)),
            ("/tools/0/displayName", json!(" ")),
            ("/tools/0/annotations/openWorldHint", json!(false)),
            ("/tools/0/inputSchema/required", json!(["other"])),
            (
                "/tools/0/inputSchema/properties/id",
                json!({"type":"number","description":"ID","$ref":"unapproved"}),
            ),
            (
                "/tools",
                json!([original["tools"][0], original["tools"][0]]),
            ),
        ] {
            let mut changed = original.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert!(!valid(changed), "{path}");
        }
    }
}
