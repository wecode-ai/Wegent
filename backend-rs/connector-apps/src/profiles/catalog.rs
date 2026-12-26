// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Import only the explicitly enabled actions at activation, never on model turns.

use brz_http_server::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

use super::{Profile, deployment, identifier};
use crate::{apps_installed::http_tools, http_compat::FastApiError};

#[derive(Deserialize)]
struct Manifest {
    version: String,
    fields: Vec<String>,
    oauth: bool,
    tools: Vec<Action>,
}

#[derive(Deserialize)]
struct Action {
    name: String,
    description: String,
    #[serde(rename = "inputSchema")]
    input_schema: Value,
    annotations: Value,
}

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        "Cannot load private connector catalog",
    )
}

fn mismatch() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Connector profile does not match the deployed actions or authentication fields",
    )
}

pub(super) async fn definitions(profile: &Profile) -> Result<Vec<Value>, FastApiError> {
    let service = deployment()?;
    let bytes = tokio::time::timeout(Duration::from_secs(8), async {
        let client = super::runtime_client().map_err(|_| unavailable())?;
        let response = client
            .get(&profile.endpoint)
            .map_err(|_| unavailable())?
            .header("x-wegent-runtime-key", &service.key)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !response.status().is_success() {
            return Err(unavailable());
        }
        http_tools::read_bounded_body(response)
            .await
            .map_err(|_| unavailable())
    })
    .await
    .map_err(|_| unavailable())??;
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
    manifest.select(profile)
}

impl Manifest {
    fn select(self, profile: &Profile) -> Result<Vec<Value>, FastApiError> {
        let mut keys = self.fields;
        keys.sort_unstable();
        let mut expected: Vec<_> = profile.fields.iter().map(|f| f.key.as_str()).collect();
        expected.sort_unstable();
        let matching = if profile.oauth.is_some() {
            self.oauth && keys == ["token"]
        } else {
            keys == expected
        };
        if !matching
            || self.version.split('.').count() != 3
            || !self
                .version
                .split('.')
                .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
        {
            return Err(mismatch());
        }
        let mut actions = BTreeMap::new();
        for action in self.tools {
            if !identifier(&action.name) || actions.insert(action.name.clone(), action).is_some() {
                return Err(mismatch());
            }
        }
        profile
            .tools
            .iter()
            .map(|name| {
                let action = actions.remove(name).ok_or_else(mismatch)?;
                if action.annotations["readOnlyHint"] != true
                    || action.annotations["destructiveHint"] != false
                    || action.annotations["idempotentHint"] != true
                    || action.input_schema["type"] != "object"
                    || action.input_schema["additionalProperties"] != false
                {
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
