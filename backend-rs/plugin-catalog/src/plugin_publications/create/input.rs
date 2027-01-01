// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Normalize exactly the model fields that participate in the idempotency digest.
use std::collections::HashSet;

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, Timelike, Utc};
use serde_json::{Value, json};

use super::super::iso_datetime;
use crate::http_compat::{
    FastApiError,
    validation::{self, Field, Issue, Rule::*, defaulted, optional, required},
};

const RISK: &[Field] = &[
    defaulted("externalNetworkAccess", Boolean),
    defaulted("externalDomains", After(&List(&Text), strings)),
    defaulted("executesCommands", Boolean),
    defaulted("commandExamples", After(&List(&Text), strings)),
    defaulted("readsOrWritesLocalFiles", Boolean),
    defaulted("usesCredentials", Boolean),
    defaulted("applicationPermissions", After(&List(&Text), strings)),
    defaulted("additionalNotes", Short(2000)),
];

const SNAPSHOT: &[Field] = &[
    required("requestedVersion", After(&Short(50), nonempty)),
    defaulted("filename", After(&Short(255), nonempty)),
    required("snapshotSha256", After(&Short(64), digest)),
    required("sizeBytes", After(&Integer, size)),
    optional("sourceReleaseId", After(&Integer, positive)),
    required("releaseNotes", After(&Short(2000), notes)),
    required("testNotes", After(&Short(1000), notes)),
    defaulted("riskDeclaration", Model(RISK)),
];
const SOURCE: &[Field] = &[
    optional("sourcePluginId", After(&Integer, positive)),
    optional("slug", After(&Short(100), nonempty)),
    optional("displayName", Short(200)),
    defaulted("listingType", Literal(&["plugin", "skill"])),
];

fn strings(value: &mut Value) -> Result<(), Issue> {
    let items = value.as_array().unwrap();
    if items.len() > 100 {
        return Err(Issue::new(
            "too_long",
            format!(
                "List should have at most 100 items after validation, not {}",
                items.len()
            ),
        )
        .context(json!({"field_type":"List","max_length":100,"actual_length":items.len()})));
    }
    let mut seen = HashSet::new();
    *value = items
        .iter()
        .map(|entry| entry.as_str().unwrap().trim())
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .map(|s| Value::String(s.chars().take(500).collect()))
        .collect();
    Ok(())
}

fn positive(value: &mut Value) -> Result<(), Issue> {
    if value.as_i64().unwrap() <= 0 {
        return Err(
            Issue::new("greater_than", "Input should be greater than 0").context(json!({"gt":0}))
        );
    }
    Ok(())
}

fn size(value: &mut Value) -> Result<(), Issue> {
    positive(value)?;
    const MAX: i64 = 50 * 1024 * 1024;
    if value.as_i64().unwrap() > MAX {
        return Err(Issue::new(
            "less_than_equal",
            format!("Input should be less than or equal to {MAX}"),
        )
        .context(json!({"le":MAX})));
    }
    Ok(())
}

fn nonempty(value: &mut Value) -> Result<(), Issue> {
    if value.as_str() == Some("") {
        return Err(Issue::new(
            "string_too_short",
            "String should have at least 1 character",
        )
        .context(json!({"min_length":1})));
    }
    Ok(())
}

fn notes(value: &mut Value) -> Result<(), Issue> {
    nonempty(value)?;
    let s = value.as_str().unwrap().trim();
    if s.is_empty() {
        return Err(Issue::value("value must not be blank"));
    }
    *value = s.into();
    Ok(())
}

fn digest(value: &mut Value) -> Result<(), Issue> {
    let s = value.as_str().unwrap();
    if s.chars().count() < 64 {
        return Err(Issue::new(
            "string_too_short",
            "String should have at least 64 characters",
        )
        .context(json!({"min_length":64})));
    }
    if !s.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Issue::value("snapshotSha256 must be hexadecimal"));
    }
    *value = s.to_ascii_lowercase().into();
    Ok(())
}

// The request digest retains the offset. MySQL DATETIME stores wall-clock time.
fn parse_datetime(input: &Value) -> Option<(NaiveDateTime, String)> {
    let s = input.as_str().unwrap_or("");
    if let Ok(d) = DateTime::parse_from_rfc3339(s) {
        let offset = if d.offset().local_minus_utc() == 0 {
            "Z".to_owned()
        } else {
            d.offset().to_string()
        };
        return Some((d.naive_local(), offset));
    }
    if let Ok(d) = s.parse::<NaiveDate>() {
        return Some((d.and_hms_opt(0, 0, 0)?, String::new()));
    }
    if let Ok(d) = s
        .parse::<NaiveDateTime>()
        .or_else(|_| NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f"))
    {
        return Some((d, String::new()));
    }
    let n = input.as_f64().or_else(|| s.parse().ok())?;
    if !n.is_finite() {
        return None;
    }
    let seconds = if n.abs() > 20_000_000_000.0 {
        n / 1000.0
    } else {
        n
    };
    let date = DateTime::<Utc>::from_timestamp_micros((seconds * 1e6).round() as i64)?;
    Some((date.naive_utc(), "Z".into()))
}

fn source_date(input: &mut Value, errors: &mut Vec<Value>) -> NaiveDateTime {
    let Some(value) = input.get_mut("sourceUpdatedAt").filter(|v| !v.is_null()) else {
        return super::EPOCH_TIME;
    };
    if let Some((d, offset)) = parse_datetime(value)
        && (1..=9999).contains(&d.year())
        && d.nanosecond() < 1_000_000_000
    {
        let date = d.with_nanosecond(d.nanosecond() / 1000 * 1000).unwrap();
        *value = format!("{}{offset}", iso_datetime(date)).into();
        return date;
    }
    let kind = if value.is_string() {
        "datetime_from_date_parsing"
    } else {
        "datetime_type"
    };
    errors.push(json!({
        "type":kind,"loc":["body","sourceUpdatedAt"],"msg":"Input should be a valid datetime or date",
        "input":value
    }));
    super::EPOCH_TIME
}

pub(super) fn parse(body: &[u8]) -> Result<(Value, NaiveDateTime), FastApiError> {
    let mut input = validation::required_json(body)?;
    let missing_source = input["sourcePluginId"].is_null()
        && input["slug"].as_str().is_none_or(|s| s.trim().is_empty());
    let original = missing_source.then(|| input.clone());
    let mut errors = validation::issues(&mut input, SNAPSHOT, vec![json!("body")]);
    if input.is_object() {
        errors.extend(validation::issues(&mut input, SOURCE, vec![json!("body")]));
    }
    let date = source_date(&mut input, &mut errors);
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    if let Some(raw) = original {
        return Err(FastApiError::request_validation([json!({
            "type":"value_error","loc":["body"],"msg":"Value error, sourcePluginId or slug is required",
            "input":raw,"ctx":{"error":{}}
        })]));
    }
    let mut fields = snapshot(&mut input);
    let mut source =
        json!({"sourcePluginId":null,"slug":null,"displayName":null,"listingType":"plugin"});
    fill_known(&mut source, &mut input);
    fields
        .as_object_mut()
        .unwrap()
        .append(source.as_object_mut().unwrap());
    Ok((fields, date))
}

pub(in crate::plugin_publications) fn revision(
    raw_id: &str,
    body: &[u8],
) -> Result<(i64, Value, NaiveDateTime), FastApiError> {
    let (id, mut input) =
        validation::path_id_and_body("request_id", raw_id, Some((body, SNAPSHOT)))?;
    let mut errors = Vec::new();
    let date = source_date(&mut input, &mut errors);
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    Ok((id, snapshot(&mut input), date))
}

fn snapshot(input: &mut Value) -> Value {
    let mut risk = json!({"externalNetworkAccess":false,"externalDomains":[],
        "executesCommands":false,"commandExamples":[],"readsOrWritesLocalFiles":false,
        "usesCredentials":false,"applicationPermissions":[],"additionalNotes":""});
    let mut fields = json!({"requestedVersion":null,"filename":"plugin.zip","snapshotSha256":null,
        "sizeBytes":null,"sourceReleaseId":null,"releaseNotes":null,"testNotes":null,
        "sourceUpdatedAt":null});
    fill_known(&mut risk, &mut input["riskDeclaration"]);
    fill_known(&mut fields, input);
    fields["riskDeclaration"] = risk;
    fields
}

fn fill_known(defaults: &mut Value, input: &mut Value) {
    for (key, slot) in defaults.as_object_mut().unwrap() {
        if let Some(value) = input.get_mut(key) {
            *slot = value.take();
        }
    }
}

#[test]
fn canonical_payload_matches_equivalent_explicit_defaults() {
    let mut raw = json!({"slug":"example","requestedVersion":"1.0.0","snapshotSha256":"A".repeat(64),
        "sizeBytes":"21","releaseNotes":" release ","testNotes":"test","extra":true,
        "sourceUpdatedAt":"2025-01-01T01:02:03.4+00:00",
        "riskDeclaration":{"externalDomains":[" a ","","a"],"usesCredentials":"yes","extra":42}});
    let (actual, _) = parse(raw.to_string().as_bytes()).unwrap();
    assert_eq!(actual["snapshotSha256"], "a".repeat(64));
    assert_eq!(actual["sourceUpdatedAt"], "2025-01-01T01:02:03.400000Z");
    assert_eq!(actual["riskDeclaration"]["externalDomains"], json!(["a"]));
    assert_eq!(actual["riskDeclaration"]["usesCredentials"], true);
    assert_eq!(actual["filename"], "plugin.zip");
    assert!(actual.get("extra").is_none() && actual["riskDeclaration"].get("extra").is_none());
    assert_eq!(actual, parse(actual.to_string().as_bytes()).unwrap().0);
    raw["testNotes"] = " ".into();
    assert!(parse(raw.to_string().as_bytes()).is_err());
}
