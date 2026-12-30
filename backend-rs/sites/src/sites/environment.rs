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
pub(super) fn quote(value: &str) -> String {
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

#[derive(Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    expected_revision_id: Option<String>,
    operations: Vec<Operation>,
}

#[derive(Serialize, serde::Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Upsert {
        key: String,
        #[serde(rename = "type")]
        kind: VariableType,
        value: String,
    },
    Remove {
        key: String,
    },
}
#[derive(Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum VariableType {
    Plain,
    Secret,
}

impl Patch {
    // Preserve absent vs explicit null revision IDs in the forwarded document.
    fn validate(body: &Value) -> bool {
        let Ok(Self {
            expected_revision_id: _,
            operations,
        }) = <Self as serde::Deserialize>::deserialize(body)
        else {
            return false;
        };
        (1..=128).contains(&operations.len())
    }
}

#[derive(Serialize)]
struct Revision {
    id: String,
    project_id: String,
    revision_number: i64,
    variables: Vec<EnvironmentVariable>,
    created_by: String,
    created_at: String,
}
impl Revision {
    fn parse(body: &Value) -> Option<Self> {
        let fields = body.as_object()?;
        require_keys(
            fields,
            &[
                "id",
                "project_id",
                "revision_number",
                "variables",
                "created_by",
                "created_at",
            ],
        )?;
        Some(Self {
            id: string_field(fields, "id")?,
            project_id: string_field(fields, "project_id")?,
            revision_number: fields.get("revision_number")?.as_i64()?,
            variables: fields
                .get("variables")?
                .as_array()?
                .iter()
                .map(EnvironmentVariable::parse)
                .collect::<Option<_>>()?,
            created_by: string_field(fields, "created_by")?,
            created_at: render_datetime(fields.get("created_at")?)?,
        })
    }
}

#[brz_http_server::patch("/api/sites/:siteid/environment-variables")]
async fn patch_environment_variables(
    #[inject(sites)] client: &SitesClient,
    #[auth] current_user: SessionUser,
    siteid: &str,
    #[header("idempotency-key")] key: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
    body: Value,
) -> Result<HttpResponse<Revision>, FastApiError> {
    use brz_http_server::StatusCode;
    let key = environment_patch_key(key, &body)?;
    let path = format!("/api/v1/projects/{}/environment-variables", quote(siteid));
    let revision = client
        .write_json(
            brz_http::Method::PATCH,
            ENVIRONMENT_PROFILE,
            &path,
            super::upstream::WriteHeaders {
                username: &current_user.user_name,
                key,
                request_id,
            },
            &body,
        )
        .await
        .map_err(SitesError::into_fastapi_error)?
        .as_ref()
        .and_then(Revision::parse)
        .ok_or_else(|| SitesError::UpstreamUnavailable.into_fastapi_error())?;
    HttpResponse::new(revision)
        .status(StatusCode::CREATED)
        .header("cache-control", "no-store")
        .map_err(|_| FastApiError::unhandled())
}

/// `Idempotency-Key: str = Header(..., min_length=8, max_length=128)` and the
/// `EnvironmentVariablesPatchRequest` body contract, rendered through the
/// application's `RequestValidationError` handler.
fn environment_patch_key<'a>(key: Option<&'a str>, body: &Value) -> Result<&'a str, FastApiError> {
    let mut errors = Vec::new();
    let Some(key) = key else {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type":"missing","loc":["header","Idempotency-Key"],
            "msg":"Field required","input":null
        })]));
    };
    super::metadata::validate_length(key, ["header", "Idempotency-Key"], 8, 128, &mut errors);
    if !Patch::validate(body) {
        errors.push(serde_json::json!({
            "type":"value_error","loc":["body"],
            "msg":"Value error, Invalid environment patch",
            "input":body
        }));
    }
    if errors.is_empty() {
        Ok(key)
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

#[test]
fn validates_atomic_patch_and_rejects_secret_leaks() {
    use serde_json::json;
    assert!(Patch::validate(
        &json!({"operations":[{"op":"upsert","key":"x","type":"secret","value":"example"},{"op":"remove","key":"y"}]})
    ));
    assert!(!Patch::validate(&json!({"operations":[]})));
    assert!(!Patch::validate(
        &json!({"operations":[{"op":"remove","key":"y","value":"unexpected"}]})
    ));
    assert!(Revision::parse(&json!({"id":"r","project_id":"p","revision_number":1,"created_by":"u","created_at":"2026-01-01T00:00:00Z","variables":[{"key":"x","type":"secret","configured":true,"value":"unexpected","updated_by":"u","updated_at":"2026-01-01T00:00:00Z"}]})).is_none());
}
