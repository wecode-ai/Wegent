// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project access policies and owner-managed collaborators.

mod update;

use std::{
    collections::{BTreeMap, HashSet},
    num::NonZeroU64,
};

use brz_http_server::{HttpResponse, StatusCode};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use super::application_types::render_datetime;
use super::environment::quote;
use super::upstream::{SitesClient, SitesError, WriteHeaders};
use crate::{auth::SessionUser, http_compat::FastApiError};

pub(super) const ACCESS: &str = "http://sites/api/v1/projects/access";
const COLLABORATORS: &str = "http://sites/api/v1/projects/collaborators";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Target {
    Inner,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Audience {
    All,
    Login,
    Owner,
    Custom,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
enum DepartmentKind {
    Namespace,
    OrgDepartment,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DepartmentTarget {
    entity_type: DepartmentKind,
    entity_id: String,
    display_name: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AccessPolicy {
    id: String,
    project_id: String,
    target: Target,
    audience: Audience,
    subjects: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    department_targets: Option<Vec<DepartmentTarget>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    department_sharing: Option<bool>,
    revision_number: NonZeroU64,
    created_by: String,
    #[serde(deserialize_with = "date")]
    created_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Collaborator {
    subject: String,
    added_by: String,
    #[serde(deserialize_with = "date")]
    created_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct Collaborators {
    items: Vec<Collaborator>,
}

fn date<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    render_datetime(&Value::deserialize(input)?)
        .ok_or_else(|| serde::de::Error::custom("invalid Sites timestamp"))
}

fn validated<T: DeserializeOwned>(
    response: Result<Option<Value>, SitesError>,
) -> Result<T, FastApiError> {
    response
        .map_err(SitesError::into_fastapi_error)?
        .and_then(|value| serde_json::from_value(value).ok())
        .ok_or_else(|| SitesError::UpstreamUnavailable.into_fastapi_error())
}

// Some v2 upstreams still return namespace IDs with a separate label map.
fn validated_policy(
    mut response: Result<Option<Value>, SitesError>,
) -> Result<AccessPolicy, FastApiError> {
    if let Ok(Some(Value::Object(fields))) = &mut response
        && (fields.contains_key("department_ids") || fields.contains_key("department_names"))
    {
        let invalid = || SitesError::UpstreamUnavailable.into_fastapi_error();
        let ids_value = fields.remove("department_ids").unwrap_or(Value::Null);
        let names_value = fields.remove("department_names").unwrap_or(Value::Null);
        let legacy_present = !ids_value.is_null() || !names_value.is_null();
        let typed_value = fields.remove("department_targets");
        let typed_present = typed_value.as_ref().is_some_and(|value| !value.is_null());
        if legacy_present && typed_present {
            return Err(invalid());
        }
        if let Some(value) = typed_value.filter(|value| !value.is_null()) {
            fields.insert("department_targets".into(), value);
        }
        if legacy_present {
            let ids: Vec<String> = if ids_value.is_null() {
                Vec::new()
            } else {
                serde_json::from_value(ids_value).map_err(|_| invalid())?
            };
            let names: BTreeMap<String, String> = if names_value.is_null() {
                BTreeMap::new()
            } else {
                serde_json::from_value(names_value).map_err(|_| invalid())?
            };
            if ids.len() > 100
                || ids.iter().any(|id| !valid_namespace(id))
                || ids.iter().collect::<HashSet<_>>().len() != ids.len()
            {
                return Err(invalid());
            }
            let targets = ids
                .iter()
                .map(|id| {
                    let display_name = names
                        .get(id)
                        .filter(|name| !name.trim().is_empty())
                        .map_or(id.as_str(), String::as_str);
                    json!({"entity_type":"namespace","entity_id":id,"display_name":display_name})
                })
                .collect();
            fields.insert("department_targets".into(), Value::Array(targets));
        }
    }
    validated(response)
}

fn valid_namespace(id: &str) -> bool {
    id.parse::<i64>()
        .is_ok_and(|n| n > 0 && n.to_string() == id)
}

#[brz_http_server::get("/api/sites/:siteid/access")]
async fn get_access_policy(
    #[inject(sites)] client: &SitesClient,
    #[auth] user: SessionUser,
    siteid: &str,
) -> Result<AccessPolicy, FastApiError> {
    fetch_policy(client, siteid, &user.user_name).await
}

async fn fetch_policy(
    client: &SitesClient,
    siteid: &str,
    username: &str,
) -> Result<AccessPolicy, FastApiError> {
    let path = format!("/api/v1/projects/{}/access", quote(siteid));
    validated_policy(
        client
            .get_json(ACCESS, &path, &[("target", "inner".into())], username)
            .await,
    )
}

#[brz_http_server::get("/api/sites/:siteid/collaborators")]
async fn list_collaborators(
    #[inject(sites)] client: &SitesClient,
    #[auth] user: SessionUser,
    siteid: &str,
) -> Result<Collaborators, FastApiError> {
    let path = format!("/api/v1/projects/{}/collaborators", quote(siteid));
    validated(
        client
            .get_json(COLLABORATORS, &path, &[], &user.user_name)
            .await,
    )
}

#[brz_http_server::post("/api/sites/:siteid/collaborators")]
async fn add_collaborator(
    #[inject(sites)] client: &SitesClient,
    #[auth] user: SessionUser,
    siteid: &str,
    #[header("idempotency-key")] key: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
    body: Value,
) -> Result<HttpResponse<Collaborator>, FastApiError> {
    let (key, subject) = collaborator_input(key, &body)?;
    let generated;
    let request_id = match request_id.filter(|value| !value.is_empty()) {
        Some(id) => id,
        None => {
            let candidate = wegent_identity::wework_auth_tokens::uuid4_hex()?;
            generated = candidate[..8].to_owned();
            &generated
        }
    };
    let path = format!("/api/v1/projects/{}/collaborators", quote(siteid));
    let response = client
        .write_json(
            brz_http::Method::POST,
            COLLABORATORS,
            &path,
            WriteHeaders {
                username: &user.user_name,
                key,
                request_id: Some(request_id),
            },
            &json!({"subject": subject.trim()}),
        )
        .await;
    Ok(HttpResponse::new(validated::<Collaborator>(response)?).status(StatusCode::CREATED))
}

fn collaborator_input<'a>(
    key: Option<&'a str>,
    body: &'a Value,
) -> Result<(&'a str, &'a str), FastApiError> {
    let mut errors = Vec::new();
    let Some(key) = key else {
        return Err(FastApiError::request_validation([
            json!({"type":"missing","loc":["header","Idempotency-Key"],"msg":"Field required","input":null}),
        ]));
    };
    super::metadata::validate_length(key, ["header", "Idempotency-Key"], 8, 128, &mut errors);
    let Some(fields) = body.as_object() else {
        return Err(super::metadata::invalid_body(body));
    };
    let subject = match fields.get("subject") {
        Some(Value::String(s)) => {
            super::metadata::validate_length(s, ["body", "subject"], 1, 255, &mut errors);
            s.as_str()
        }
        Some(v) => {
            errors.push(json!({"type":"string_type","loc":["body","subject"],"msg":"Input should be a valid string","input":v}));
            ""
        }
        None => {
            errors.push(json!({"type":"missing","loc":["body","subject"],"msg":"Field required","input":body}));
            ""
        }
    };
    for (field, value) in fields {
        if field != "subject" {
            errors.push(json!({"type":"extra_forbidden","loc":["body",field],"msg":"Extra inputs are not permitted","input":value}));
        }
    }
    if errors.is_empty() {
        Ok((key, subject))
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, time::Duration};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    fn policy() -> Value {
        json!({
            "id":"policy", "project_id":"project", "target":"inner", "audience":"custom",
            "subjects":["dev"],"revision_number":1,"created_by":"owner","created_at":"2025-02-03T04:05:06.100Z"
        })
    }

    #[tokio::test]
    async fn access_request_encodes_id_and_supplies_the_authenticated_username() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let client = Arc::new(SitesClient::with_settings(url, "", Duration::from_secs(3)).unwrap());
        let mysql =
            brz_mysql::MysqlService::connect_lazy("mysql://unused@127.0.0.1/unused").unwrap();
        let resolvers = wegent_access::permissions::EntityResolvers::public(mysql.clone());
        let _router =
            crate::routes(client.clone(), mysql, resolvers).expect("all site methods coexist");
        let serve = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 4096];
            let mut size = 0;
            while !bytes[..size].windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut bytes[size..]).await.unwrap();
                assert_ne!(n, 0);
                size += n;
            }
            let mut snapshot = policy();
            snapshot["department_targets"] =
                json!([{"entity_type":"namespace","entity_id":"7","display_name":"Engineering"}]);
            snapshot["department_sharing"] = json!(true);
            let body = snapshot.to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            let head = std::str::from_utf8(&bytes[..size])
                .unwrap()
                .to_ascii_lowercase();
            assert!(head.starts_with("get /api/v1/projects/a%2fb/access?target=inner http/1.1"));
            assert!(head.contains("\r\nx-wegent-username: reader\r\n"));
            assert!(head.contains("\r\nx-site-access-policy-version: 3\r\n"));
        };
        let ((), response) = tokio::join!(serve, fetch_policy(&client, "a/b", "reader"));
        let mut expected = policy();
        expected["department_targets"] =
            json!([{"entity_type":"namespace","entity_id":"7","display_name":"Engineering"}]);
        expected["department_sharing"] = json!(true);
        expected["created_at"] = json!("2025-02-03T04:05:06.100000Z");
        assert_eq!(serde_json::to_value(response.unwrap()).unwrap(), expected);
    }

    #[test]
    fn v2_policies_upgrade_without_losing_namespace_grants() {
        for count in [0, 21, 100] {
            let mut input = policy();
            input["department_ids"] = json!((1..=count).map(|n| n.to_string()).collect::<Vec<_>>());
            input["department_names"] = json!({"1":"Team"});
            let result = validated_policy(Ok(Some(input.clone())))
                .unwrap()
                .department_targets
                .unwrap();
            assert_eq!(result.len(), count);
            if count > 0 {
                assert_eq!(result[0].display_name, "Team");
            }
            input["department_targets"] = json!([]);
            assert!(validated_policy(Ok(Some(input))).is_err());
        }
        let mut blank = policy();
        blank["department_ids"] = json!(["7"]);
        blank["department_names"] = json!({"7": "  "});
        let targets = validated_policy(Ok(Some(blank)))
            .unwrap()
            .department_targets
            .unwrap();
        assert_eq!(targets[0].display_name, "7");
    }

    #[test]
    fn v2_policies_accept_explicit_null_department_fields() {
        let mut input = policy();
        input["department_ids"] = Value::Null;
        input["department_names"] = Value::Null;
        input["department_sharing"] = json!(true);
        let parsed = validated_policy(Ok(Some(input.clone()))).unwrap();
        assert!(parsed.department_targets.is_none());
        assert_eq!(parsed.department_sharing, Some(true));

        input["department_targets"] = Value::Null;
        let parsed = validated_policy(Ok(Some(input))).unwrap();
        assert!(parsed.department_targets.is_none());

        let mut ids_only = policy();
        ids_only["department_ids"] = json!(["7"]);
        ids_only["department_names"] = Value::Null;
        let targets = validated_policy(Ok(Some(ids_only)))
            .unwrap()
            .department_targets
            .unwrap();
        assert_eq!(targets[0].entity_id, "7");
        assert_eq!(targets[0].display_name, "7");

        let mut empty_ids = policy();
        empty_ids["department_ids"] = json!([]);
        empty_ids["department_names"] = Value::Null;
        assert!(
            validated_policy(Ok(Some(empty_ids)))
                .unwrap()
                .department_targets
                .unwrap()
                .is_empty()
        );

        let mut typed = policy();
        typed["department_ids"] = Value::Null;
        typed["department_names"] = Value::Null;
        typed["department_targets"] = json!([
            {"entity_type":"org_department","entity_id":"eng","display_name":"Engineering"}
        ]);
        let targets = validated_policy(Ok(Some(typed)))
            .unwrap()
            .department_targets
            .unwrap();
        assert_eq!(targets[0].entity_id, "eng");
    }

    #[test]
    fn legacy_policy_omits_unavailable_department_fields() {
        let mut expected = policy();
        expected["created_at"] = json!("2025-02-03T04:05:06.100000Z");
        let parsed = validated::<AccessPolicy>(Ok(Some(policy()))).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), expected);
    }

    #[test]
    fn policy_rejects_unknown_fields_invalid_targets_and_invalid_revisions() {
        for (field, value) in [
            ("extra", json!(true)),
            ("department_targets", json!([7])),
            ("revision_number", json!(0)),
            ("target", json!("outer")),
            ("audience", json!("other")),
            ("created_at", json!("yesterday")),
        ] {
            let mut input = policy();
            input[field] = value;
            let err = validated::<AccessPolicy>(Ok(Some(input))).unwrap_err();
            assert_eq!(err.status(), StatusCode::BAD_GATEWAY);
        }
    }

    #[test]
    fn collaborator_input_requires_header_and_only_accepts_subject() {
        let input = json!({"subject":" member "});
        assert_eq!(
            collaborator_input(Some("example-key"), &input)
                .unwrap()
                .1
                .trim(),
            "member"
        );
        assert!(collaborator_input(None, &input).is_err());
        assert!(collaborator_input(Some("short"), &input).is_err());
        assert!(
            collaborator_input(
                Some("example-key"),
                &json!({"subject":"member","extra":true})
            )
            .is_err()
        );
        let view=validated::<Collaborators>(Ok(Some(json!({"items":[{
            "subject":"member","added_by":"owner","created_at":"2025-02-03T04:05:06.100Z","internal":1
        }]})))).unwrap();
        assert_eq!(view.items[0].created_at, "2025-02-03T04:05:06.100000Z");
        assert_eq!(
            serde_json::to_value(view).unwrap()["items"][0]
                .as_object()
                .unwrap()
                .len(),
            3
        );
    }
}
