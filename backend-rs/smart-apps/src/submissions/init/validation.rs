// SPDX-License-Identifier: Apache-2.0
//! SmartAppSubmissionInitRequest is validated before provider or database calls.
use super::{FastApiError, Value};
use serde_json::json;
use wegent_http_compat::validation::{Issue, Rule::*, defaulted, optional, required, validate};

fn length<const MIN: usize, const MAX: usize>(value: &mut Value) -> Result<(), Issue> {
    let list = value.is_array();
    let n = if let Some(items) = value.as_array() {
        items.len()
    } else {
        value.as_str().unwrap_or_default().chars().count()
    };
    let (bound, label, limit) = if n < MIN {
        ("min_length", "at least", MIN)
    } else if n > MAX {
        ("max_length", "at most", MAX)
    } else {
        return Ok(());
    };
    let suffix = if limit == 1 { "" } else { "s" };
    let kind = if n < MIN { "too_short" } else { "too_long" };
    if list {
        Err(Issue::new(
            kind,
            format!("List should have {label} {limit} item{suffix} after validation, not {n}"),
        )
        .context(json!({"field_type":"List",(bound):limit,"actual_length":n})))
    } else {
        Err(Issue::new(
            if n < MIN {
                "string_too_short"
            } else {
                "string_too_long"
            },
            format!("String should have {label} {limit} character{suffix}"),
        )
        .context(json!({(bound):limit})))
    }
}
fn size(value: &mut Value) -> Result<(), Issue> {
    match value.as_i64() {
        Some(n) if n <= 0 => {
            Err(Issue::new("greater_than", "Input should be greater than 0")
                .context(json!({"gt":0})))
        }
        Some(n) if n <= 52428800 => Ok(()),
        _ => Err(Issue::new(
            "less_than_equal",
            "Input should be less than or equal to 52428800",
        )
        .context(json!({"le":52428800}))),
    }
}
const SCOPE: wegent_http_compat::validation::Rule = Literal(&["private", "restricted", "public"]);
const TARGETS: wegent_http_compat::validation::Field = defaulted(
    "targets",
    List(&Model(&[
        required(
            "entityType",
            Literal(&["user", "namespace", "org_department"]),
        ),
        required("entityId", After(&Text, length::<1, 100>)),
        defaulted("displayName", Text),
    ])),
);

pub(in crate::submissions) fn access(id: &str, raw: &[u8]) -> Result<(i64, Value), FastApiError> {
    let (id, body) = wegent_http_compat::validation::path_id_and_body(
        "smart_app_id",
        id,
        Some((raw, &[required("scope", SCOPE), TARGETS])),
    )?;
    sharing(&body, false)?;
    Ok((id, body))
}

pub(super) fn fields(body: &mut Value) -> Result<(), FastApiError> {
    const FIELDS: &[wegent_http_compat::validation::Field] = &[
        optional("smartAppId", Integer),
        required("name", After(&Text, length::<1, 100>)),
        required("displayName", After(&Text, length::<1, 200>)),
        required("version", After(&Text, length::<1, 50>)),
        required("filename", After(&Text, length::<1, 255>)),
        required("sha256", After(&Text, length::<64, 64>)),
        required("sizeBytes", After(&Integer, size)),
        required("summary", After(&Text, length::<1, 500>)),
        defaulted("descriptionMd", Short(8192)),
        required("tags", After(&List(&Text), length::<1, 3>)),
        optional("iconDataUrl", Nonempty),
        optional("screenshotDataUrls", After(&List(&Text), length::<0, 5>)),
        defaulted("releaseNotes", Short(4096)),
        defaulted("extensions", Dict),
        defaulted("releaseExtensions", Dict),
        optional("scope", SCOPE),
        TARGETS,
    ];
    validate(body, FIELDS)?;
    sharing(body, body["smartAppId"].is_null())
}

fn sharing(body: &Value, new: bool) -> Result<(), FastApiError> {
    let scope = body["scope"].as_str();
    let targets = body["targets"].as_array().is_some_and(|a| !a.is_empty());
    let error = match scope {
        None | Some("private") if new => "New Smart apps must be restricted or public",
        _ if new && body["iconDataUrl"].is_null() => "New Smart apps require an icon",
        Some("restricted") if !targets => "Restricted sharing requires at least one target",
        Some("private") if targets => "Private sharing does not accept targets",
        Some("public") if targets => "Public sharing does not accept targets",
        None if targets => "Sharing scope is required when targets are provided",
        _ => return Ok(()),
    };
    Err(FastApiError::request_validation([
        json!({"loc":["body"],"type":"value_error","msg":format!("Value error, {error}"),"ctx":{"error":{}},"input":body}),
    ]))
}
#[test]
fn rejects_empty_icon_and_too_many_tags() {
    let mut body = json!({"name":"x","displayName":"x","version":"1","filename":"f","sha256":"a".repeat(64),"summary":"x","tags":["a"],"sizeBytes":"1","scope":"public","iconDataUrl":"x"});
    assert!(fields(&mut body).is_ok());
    assert_eq!(body["sizeBytes"], 1);
    body["iconDataUrl"] = json!("");
    assert!(fields(&mut body).is_err());
    body["iconDataUrl"] = json!("x");
    body["tags"] = json!(["a", "b", "c", "d"]);
    assert!(fields(&mut body).is_err());
}

#[test]
fn access_requires_scope_and_matching_targets() {
    for (body, location) in [
        (r#"{}"#, json!(["body", "scope"])),
        (r#"{"scope":"restricted"}"#, json!(["body"])),
        (
            r#"{"scope":"public","targets":[{"entityType":"user","entityId":"8"}]}"#,
            json!(["body"]),
        ),
        (
            r#"{"scope":"restricted","targets":[{"entityType":"user","entityId":""}]}"#,
            json!(["body", "targets", 0, "entityId"]),
        ),
    ] {
        let err = access("12", body.as_bytes()).unwrap_err();
        assert_eq!(err.body_json()["errors"][0]["loc"], location);
    }
}
