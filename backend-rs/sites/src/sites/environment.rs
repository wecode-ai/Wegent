// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/sites/{siteid}/environment-variables` — one accessible Site
//! Project's latest environment configuration.
//!
//! Source pipeline (`app.api.endpoints.sites.get_environment_variables`):
//!
//! 1. `security.get_current_user` — the bearer-session user;
//! 2. `sites_service.get_environment_variables` issues
//!    `GET /api/v1/projects/{quote(siteid, safe='')}/environment-variables`
//!    with `X-Wegent-Username`;
//! 3. `EnvironmentSnapshot.model_validate` (`extra="forbid"`, discriminator on
//!    the item `type`) renders the snapshot;
//! 4. the endpoint sets `Cache-Control: no-store`.
use brz_http_server::HttpResponse;
use serde::Serialize;
use serde_json::Value;

use super::application_types::render_datetime;
use super::upstream::{SitesClient, SitesError};
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;

/// Stable metric profile for the environment-snapshot route.
const ENVIRONMENT_PROFILE: &str = "http://sites/api/v1/projects/environment-variables";

/// `EnvironmentSnapshot` (`app.schemas.site`); field order preserved.
#[derive(Debug, Serialize)]
pub(super) struct EnvironmentSnapshot {
    revision_id: Option<String>,
    project_id: String,
    revision_number: i64,
    items: Vec<EnvironmentVariable>,
}

/// `EnvironmentVariableMetadata`: the discriminated union on `type`.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(super) enum EnvironmentVariable {
    Plain(PlainVariable),
    Masked(MaskedVariable),
}

/// `PlainEnvironmentVariableMetadata`; field order preserved.
#[derive(Debug, Serialize)]
pub(super) struct PlainVariable {
    key: String,
    #[serde(rename = "type")]
    kind: &'static str,
    value: String,
    updated_by: String,
    updated_at: String,
}

/// `MaskedEnvironmentVariableMetadata`: write-only metadata whose value never
/// crosses the API boundary; field order preserved.
#[derive(Debug, Serialize)]
pub(super) struct MaskedVariable {
    key: String,
    #[serde(rename = "type")]
    kind: &'static str,
    configured: bool,
    updated_by: String,
    updated_at: String,
}

/// The non-`plain` environment variable type's wire name.
const MASKED_VARIABLE_TYPE: &str = "secret";

/// GET /api/sites/:siteid/environment-variables: the authenticated snapshot.
#[brz_http_server::get("/api/sites/:siteid/environment-variables")]
async fn get_environment_variables(
    #[inject(sites)] client: &SitesClient,
    #[auth] current_user: SessionUser,
    siteid: &str,
) -> Result<HttpResponse<EnvironmentSnapshot>, FastApiError> {
    let snapshot = fetch_snapshot(client, siteid, &current_user.user_name)
        .await
        .map_err(SitesError::into_fastapi_error)?;
    // `response.headers["Cache-Control"] = "no-store"`.
    HttpResponse::new(snapshot)
        .header("cache-control", "no-store")
        .map_err(|_| FastApiError::unhandled())
}

/// `SitesService.get_environment_variables` plus `_parse_environment_snapshot`.
async fn fetch_snapshot(
    client: &SitesClient,
    siteid: &str,
    username: &str,
) -> Result<EnvironmentSnapshot, SitesError> {
    let path = format!("/api/v1/projects/{}/environment-variables", quote(siteid));
    let payload = client
        .get_json(ENVIRONMENT_PROFILE, &path, &[], username)
        .await?;
    // A `204` decodes as `None`, which pydantic rejects like any other
    // non-object, so both render the invalid-snapshot `502`.
    payload
        .as_ref()
        .and_then(EnvironmentSnapshot::parse)
        .ok_or(SitesError::UpstreamUnavailable)
}

impl EnvironmentSnapshot {
    /// `EnvironmentSnapshot.model_validate` for one decoded upstream document.
    fn parse(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        if !object.keys().all(|key| {
            matches!(
                key.as_str(),
                "revision_id" | "project_id" | "revision_number" | "items"
            )
        }) {
            return None;
        }
        let revision_id = match object.get("revision_id")? {
            Value::Null => None,
            Value::String(value) => Some(value.clone()),
            _ => return None,
        };
        let project_id = object.get("project_id")?.as_str()?.to_owned();
        let revision_number = object.get("revision_number")?.as_i64()?;
        let items = object
            .get("items")?
            .as_array()?
            .iter()
            .map(EnvironmentVariable::parse)
            .collect::<Option<Vec<_>>>()?;
        Some(Self {
            revision_id,
            project_id,
            revision_number,
            items,
        })
    }
}

impl EnvironmentVariable {
    /// `EnvironmentVariableMetadata.model_validate` for one item.
    fn parse(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let kind = object.get("type")?.as_str()?;
        if kind == MASKED_VARIABLE_TYPE {
            require_keys(
                object,
                &["key", "type", "configured", "updated_by", "updated_at"],
            )?;
            if object.get("configured")? != &Value::Bool(true) {
                return None;
            }
            return Some(Self::Masked(MaskedVariable {
                key: string_field(object, "key")?,
                kind: MASKED_VARIABLE_TYPE,
                configured: true,
                updated_by: string_field(object, "updated_by")?,
                updated_at: render_datetime(object.get("updated_at")?)?,
            }));
        }
        if kind == "plain" {
            require_keys(
                object,
                &["key", "type", "value", "updated_by", "updated_at"],
            )?;
            return Some(Self::Plain(PlainVariable {
                key: string_field(object, "key")?,
                kind: "plain",
                value: string_field(object, "value")?,
                updated_by: string_field(object, "updated_by")?,
                updated_at: render_datetime(object.get("updated_at")?)?,
            }));
        }
        None
    }
}

/// `extra="forbid"`: the object's keys must be exactly the declared fields.
fn require_keys(object: &serde_json::Map<String, Value>, names: &[&str]) -> Option<()> {
    object
        .keys()
        .all(|key| names.contains(&key.as_str()))
        .then_some(())
}

/// A required string field.
fn string_field(object: &serde_json::Map<String, Value>, name: &str) -> Option<String> {
    Some(object.get(name)?.as_str()?.to_owned())
}

/// `urllib.parse.quote(value, safe="")`: keep only unreserved characters and
/// percent-encode the UTF-8 bytes of everything else with uppercase hex.
fn quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                quoted.push(byte as char);
            }
            _ => quoted.push_str(&format!("%{byte:02X}")),
        }
    }
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn renders_an_empty_snapshot_in_source_field_order() {
        let payload = json!({
            "revision_id": null,
            "project_id": "prj_test",
            "revision_number": 0,
            "items": [],
        });
        let snapshot = EnvironmentSnapshot::parse(&payload).expect("valid snapshot");
        assert_eq!(
            serde_json::to_string(&snapshot).expect("serializes"),
            r#"{"revision_id":null,"project_id":"prj_test","revision_number":0,"items":[]}"#
        );
    }

    #[test]
    fn renders_every_metadata_variant() {
        let payload = json!({
            "revision_id": "rev-1",
            "project_id": "prj_test",
            "revision_number": 2,
            "items": [
                {
                    "key": "API_URL",
                    "type": "plain",
                    "value": "https://example.test",
                    "updated_by": "owner",
                    "updated_at": "2025-01-02T03:04:05.678Z",
                },
                {
                    "key": "API_TOKEN",
                    "type": MASKED_VARIABLE_TYPE,
                    "configured": true,
                    "updated_by": "owner",
                    "updated_at": "2025-01-02T03:04:05Z",
                },
            ],
        });
        let snapshot = EnvironmentSnapshot::parse(&payload).expect("valid snapshot");
        assert_eq!(
            serde_json::to_string(&snapshot).expect("serializes"),
            format!(
                r#"{{"revision_id":"rev-1","project_id":"prj_test","revision_number":2,"items":[{{"key":"API_URL","type":"plain","value":"https://example.test","updated_by":"owner","updated_at":"2025-01-02T03:04:05.678000Z"}},{{"key":"API_TOKEN","type":"{MASKED_VARIABLE_TYPE}","configured":true,"updated_by":"owner","updated_at":"2025-01-02T03:04:05Z"}}]}}"#
            )
        );
    }

    #[test]
    fn rejects_the_same_documents_pydantic_rejects() {
        let base = json!({
            "revision_id": null,
            "project_id": "prj_test",
            "revision_number": 0,
            "items": [],
        });
        assert!(EnvironmentSnapshot::parse(&base).is_some());

        for mutate in [
            |value: &mut Value| value["extra"] = json!(1),
            |value: &mut Value| {
                value.as_object_mut().unwrap().remove("items");
            },
            |value: &mut Value| value["project_id"] = json!(7),
            |value: &mut Value| value["revision_number"] = json!("zero"),
            |value: &mut Value| value["items"] = json!([{"key": "A", "type": "unknown"}]),
            |value: &mut Value| {
                value["items"] = json!([{
                    "key": "A",
                    "type": "plain",
                    "value": "v",
                    "updated_by": "owner",
                    "updated_at": "2025-01-02T03:04:05Z",
                    "extra": true,
                }])
            },
            |value: &mut Value| {
                value["items"] = json!([{
                    "key": "A",
                    "type": MASKED_VARIABLE_TYPE,
                    "configured": false,
                    "updated_by": "owner",
                    "updated_at": "2025-01-02T03:04:05Z",
                }])
            },
        ] {
            let mut value = base.clone();
            mutate(&mut value);
            assert!(
                EnvironmentSnapshot::parse(&value).is_none(),
                "accepted {value}"
            );
        }
        assert!(EnvironmentSnapshot::parse(&Value::Null).is_none());
    }

    #[test]
    fn quotes_like_urllib_parse() {
        assert_eq!(
            quote("prj_01m7a5rt0y7cwrjz0txp3a5ezq"),
            "prj_01m7a5rt0y7cwrjz0txp3a5ezq"
        );
        assert_eq!(quote("a/b c&d"), "a%2Fb%20c%26d");
        assert_eq!(quote(".-_~"), ".-_~");
    }
}
