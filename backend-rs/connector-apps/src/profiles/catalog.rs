// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Import only the explicitly enabled actions at activation, never on model turns.

use brz_http_server::StatusCode;
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

use super::{CredentialField, Profile, deployment, identifier};
use crate::{apps_installed::http_tools, http_compat::FastApiError};

#[derive(Deserialize)]
pub(super) struct Manifest {
    pub(super) version: String,
    pub(super) fields: Vec<String>,
    pub(super) oauth: bool,
    #[serde(deserialize_with = "actions")]
    pub(super) tools: BTreeMap<String, Action>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Action {
    pub(super) name: String,
    // The original static piece catalog has no display names.
    #[serde(default, rename(deserialize = "displayName"))]
    pub(super) display_name: String,
    pub(super) description: String,
    #[serde(rename = "inputSchema", skip_serializing)]
    pub(super) input_schema: Value,
    #[serde(skip_serializing)]
    pub(super) annotations: Value,
}

fn actions<'de, D: Deserializer<'de>>(input: D) -> Result<BTreeMap<String, Action>, D::Error> {
    let mut actions = BTreeMap::new();
    for action in Vec::<Action>::deserialize(input)? {
        if !identifier(&action.name) || actions.insert(action.name.clone(), action).is_some() {
            return Err(serde::de::Error::custom("Invalid or duplicate action"));
        }
    }
    Ok(actions)
}

pub(super) fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        "Cannot load private connector catalog",
    )
}

pub(super) fn mismatch() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Connector profile does not match the deployed actions or authentication fields",
    )
}

pub(super) async fn definitions(profile: &Profile) -> Result<Vec<Value>, FastApiError> {
    if let Some(reference) = &profile.release {
        let release = if profile.assistant.is_some() {
            super::releases::artifact(&reference.digest).await?
        } else {
            super::releases::fetch(&reference.digest).await?
        };
        return release.definitions(profile);
    }
    let manifest: Manifest = get(&profile.endpoint).await?.ok_or_else(unavailable)?;
    manifest.select(profile)
}

pub(super) async fn get<T: DeserializeOwned>(endpoint: &str) -> Result<Option<T>, FastApiError> {
    let service = deployment()?;
    tokio::time::timeout(Duration::from_secs(8), async {
        let client = super::runtime_client().map_err(|_| unavailable())?;
        let response = client
            .get(endpoint)
            .map_err(|_| unavailable())?
            .header("x-wegent-runtime-key", &service.key)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if response.status().as_u16() == 404 {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(unavailable());
        }
        let bytes = http_tools::read_bounded_body(response)
            .await
            .map_err(|_| unavailable())?;
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| unavailable())
    })
    .await
    .map_err(|_| unavailable())?
}

pub(super) fn valid_version(version: &str) -> bool {
    version.split('.').count() == 3
        && version
            .split('.')
            .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
}

impl Action {
    pub(super) fn read_only(&self) -> bool {
        self.annotations["readOnlyHint"] == true
            && self.annotations["destructiveHint"] == false
            && self.annotations["idempotentHint"] == true
            && self.input_schema["type"] == "object"
            && self.input_schema["additionalProperties"] == false
    }
}

impl Manifest {
    pub(super) fn matches_fields(&self, fields: &[CredentialField]) -> bool {
        let mut keys: Vec<_> = self.fields.iter().map(String::as_str).collect();
        keys.sort_unstable();
        let mut expected: Vec<_> = fields.iter().map(|f| f.key.as_str()).collect();
        expected.sort_unstable();
        keys == expected
    }

    pub(super) fn select(&self, profile: &Profile) -> Result<Vec<Value>, FastApiError> {
        let matching = if profile.oauth.is_some() {
            self.oauth && self.fields == ["token"]
        } else {
            self.matches_fields(&profile.fields)
        };
        if !matching
            || !valid_version(&self.version)
            || profile
                .assistant
                .as_ref()
                .is_some_and(|a| a.version != self.version)
        {
            return Err(mismatch());
        }
        profile
            .tools
            .iter()
            .map(|name| {
                let action = self.tools.get(name).ok_or_else(mismatch)?;
                if !action.read_only() {
                    return Err(mismatch());
                }
                Ok(json!({
                    "name": name,
                    "description": action.description,
                    "method": "POST",
                    "path": format!("/{}/{name}", self.version),
                    "input_schema": action.input_schema,
                    "annotations": action.annotations,
                }))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_checks_auth_shape_and_the_selected_actions_before_publication() {
        let profile: Profile = serde_json::from_value(json!({
            "slug":"ap-test","piece":"github","name":"GitHub","tools":["lookup"],
            "fields":[{"key":"token","label":"Token","secret":true}],
        }))
        .unwrap();
        let mut manifest = json!({
            "version":"1.2.3","fields":["token"],"oauth":true,
            "tools":[{
                "name":"lookup","description":"Read",
                "inputSchema":{"type":"object","additionalProperties":false},
                "annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true}
            }]
        });
        let select = |value: &Value| {
            serde_json::from_value::<Manifest>(value.clone())
                .unwrap()
                .select(&profile)
        };
        assert_eq!(select(&manifest).unwrap()[0]["path"], "/1.2.3/lookup");
        for (path, value) in [
            ("/fields", json!([])),
            ("/version", json!("1.2.3/other")),
            ("/tools/0/name", json!("unpublished")),
            ("/tools/0/annotations/destructiveHint", json!(true)),
            ("/tools/0/inputSchema/additionalProperties", json!(true)),
        ] {
            let target = manifest.pointer_mut(path).unwrap();
            let previous = std::mem::replace(target, value);
            assert!(select(&manifest).is_err(), "{path}");
            *manifest.pointer_mut(path).unwrap() = previous;
        }
    }
}
