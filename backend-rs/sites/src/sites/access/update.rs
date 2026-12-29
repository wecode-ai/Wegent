// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Replace the inner policy in one conditional Sites write.

use super::super::metadata::validate_length;
use super::{ACCESS, AccessPolicy, SessionUser, SitesClient, WriteHeaders, quote};
use crate::http_compat::{
    FastApiError,
    validation::{Issue, Rule, issues, lax_i64, optional, required},
};
use serde::Deserialize;
use serde_json::{Value, json};

// Keep u64 acceptance local to Sites so shared `Rule::Integer` callers that
// deserialize into i64 retain their existing validation boundary.
const JSON_INTEGER: Rule = Rule::Check(json_integer);

#[brz_http_server::put("/api/sites/:siteid/access")]
#[allow(clippy::too_many_arguments)]
async fn update_access_policy(
    #[inject(sites)] client: &SitesClient,
    #[inject(mysql)] mysql: &brz_mysql::MysqlService,
    #[inject(resolvers)] resolvers: &wegent_access::permissions::EntityResolvers,
    #[auth] user: SessionUser,
    siteid: &str,
    #[header("idempotency-key")] key: Option<&str>,
    #[header("x-request-id")] request_id: Option<&str>,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<AccessPolicy, FastApiError> {
    let input = decode(body, content_type)?;
    let (key, payload) = prepare(key, input, &user.user_name)?;
    validate_grants(mysql, resolvers, &payload).await?;
    replace(client, siteid, &user.user_name, key, request_id, payload).await
}

async fn validate_grants(
    mysql: &brz_mysql::MysqlService,
    resolvers: &wegent_access::permissions::EntityResolvers,
    payload: &Value,
) -> Result<(), FastApiError> {
    use brz_http_server::StatusCode;
    if payload["department_targets"]
        .as_array()
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| item["entity_type"] == "org_department")
        })
        && !resolvers.contains("org_department")
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Unsupported department type",
        ));
    }
    let Some(subjects) = payload["subjects"].as_str() else {
        return Ok(());
    };
    let names: Vec<_> = subjects.split(',').map(str::to_owned).collect();
    let placeholders = vec!["?"; names.len()].join(",");
    let rows: Vec<(String,)> = mysql
        .fetch_all(
            &format!(
                "SELECT user_name FROM users WHERE is_active=true AND user_name IN ({placeholders})"
            ),
            names,
        )
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let active: std::collections::HashSet<_> = rows.into_iter().map(|(name,)| name).collect();
    if subjects.split(',').any(|name| !active.contains(name)) {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid site member",
        ));
    }
    Ok(())
}

async fn replace(
    client: &SitesClient,
    siteid: &str,
    username: &str,
    key: &str,
    request_id: Option<&str>,
    payload: Value,
) -> Result<AccessPolicy, FastApiError> {
    let headers = WriteHeaders {
        username,
        key,
        request_id,
    };
    let path = format!("/api/v1/projects/{}/access", quote(siteid));
    let mut response = client
        .write_json(brz_http::Method::PUT, ACCESS, &path, headers, &payload)
        .await;
    // Pydantic accepts integer and boolean spellings before checking the policy.
    if let Ok(Some(policy)) = &mut response {
        let fields = [
            required("revision_number", JSON_INTEGER),
            optional("department_sharing", Rule::Boolean),
        ];
        if !issues(policy, &fields, vec![]).is_empty() {
            return Err(super::SitesError::UpstreamUnavailable.into_fastapi_error());
        }
    }
    super::validated_policy(response)
}

fn decode(body: &[u8], content_type: Option<&str>) -> Result<Value, FastApiError> {
    if body.is_empty() {
        return Ok(Value::Null);
    }
    if let Some(kind) = content_type.filter(|s| !s.is_empty()) {
        let mime = kind
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if mime != "application/json"
            && !(mime.starts_with("application/") && mime.ends_with("+json"))
        {
            return Ok(Value::String(String::from_utf8_lossy(body).into_owned()));
        }
    }
    serde_json::from_slice(body).map_err(|error| {
        let detail = wegent_python_compat::json_decode_error::describe(
            &String::from_utf8_lossy(body),
            &error,
        );
        FastApiError::request_validation([json!({
            "type":"json_invalid","loc":["body",detail.position],"msg":"JSON decode error",
            "input":{},"ctx":{"error":detail.message}
        })])
    })
}

fn prepare<'a>(
    key: Option<&'a str>,
    mut input: Value,
    username: &str,
) -> Result<(&'a str, Value), FastApiError> {
    let mut errors = Vec::new();
    if let Some(key) = key {
        validate_length(key, ["header", "Idempotency-Key"], 8, 128, &mut errors);
    } else {
        errors.push(json!({"type":"missing","loc":["header","Idempotency-Key"],"msg":"Field required","input":null}));
    }
    let payload = validate_fields(&mut input, username, &mut errors);
    match (key, payload) {
        (Some(key), Some(payload)) if errors.is_empty() => Ok((key, payload)),
        _ => Err(FastApiError::request_validation(errors)),
    }
}

fn value_error(loc: Value, input: &Value, message: &str) -> Value {
    json!({"type":"value_error","loc":loc,"msg":format!("Value error, {message}"),"input":input,"ctx":{"error":message}})
}

fn positive(value: &mut Value) -> Result<(), Issue> {
    if value.as_u64().is_some_and(|n| n >= 1) {
        Ok(())
    } else {
        Err(Issue::new(
            "greater_than_equal",
            "Input should be greater than or equal to 1",
        )
        .context(json!({"ge":1})))
    }
}

/// Pydantic integer coercion that also accepts revisions above `i64::MAX`.
fn json_integer(value: &mut Value) -> Result<(), Issue> {
    if value.is_i64() || value.is_u64() {
        return Ok(());
    }
    if let Some(flag) = value.as_bool() {
        *value = json!(i64::from(flag));
        return Ok(());
    }
    if let Some(text) = value.as_str() {
        if let Ok(number) = lax_i64(text) {
            *value = json!(number);
            return Ok(());
        }
        if let Ok(number) = lax_u64(text) {
            *value = json!(number);
            return Ok(());
        }
        return Err(Issue::new(
            "int_parsing",
            "Input should be a valid integer, unable to parse string as an integer",
        ));
    }
    if let Some(number) = value.as_f64() {
        if number.fract() == 0.0 && number >= i64::MIN as f64 && number < -(i64::MIN as f64) {
            *value = json!(number as i64);
            return Ok(());
        }
        return Err(Issue::new(
            "int_from_float",
            "Input should be a valid integer, got a number with a fractional part",
        ));
    }
    Err(Issue::new("int_type", "Input should be a valid integer"))
}

fn lax_u64(raw: &str) -> Result<u64, std::num::ParseIntError> {
    let value = raw.trim();
    let base = match value.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() && fraction.bytes().all(|b| b == b'0') => {
            whole
        }
        _ => value,
    };
    let digits = match base.strip_prefix('+') {
        Some(rest) if !rest.starts_with('+') => rest,
        _ => base,
    };
    if !digits.contains('_') {
        return digits.parse();
    }
    if digits
        .split('_')
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return digits.parse();
    }
    digits.replace('_', "").parse()
}

fn validate_fields(input: &mut Value, username: &str, errors: &mut Vec<Value>) -> Option<Value> {
    if input.is_null() {
        errors.push(json!({"type":"missing","loc":["body"],"msg":"Field required","input":null}));
        return None;
    }
    let start = errors.len();
    errors.extend(issues(
        input,
        &[required(
            "audience",
            Rule::Literal(&["all", "login", "owner", "custom"]),
        )],
        vec![json!("body")],
    ));
    let fields = input.as_object()?;
    let subjects = normalize(input, "subjects", 1000, errors);
    let departments = normalize(input, "department_targets", 100, errors);
    // Model-level validation errors must retain the uncoerced input.
    let mut revision = json!({"expected_revision_number":input["expected_revision_number"]});
    errors.extend(issues(
        &mut revision,
        &[optional(
            "expected_revision_number",
            Rule::After(&JSON_INTEGER, positive),
        )],
        vec![json!("body")],
    ));
    reject_unknown_fields(fields, errors);
    if errors.len() != start {
        return None;
    }
    if let Some(message) = policy_error(input) {
        errors.push(value_error(json!(["body"]), input, message));
        return None;
    }
    Some(payload(
        username,
        &input["audience"],
        subjects,
        departments,
        revision["expected_revision_number"].take(),
    ))
}

fn reject_unknown_fields(fields: &serde_json::Map<String, Value>, errors: &mut Vec<Value>) {
    for (field, value) in fields {
        if !matches!(
            field.as_str(),
            "audience" | "subjects" | "department_targets" | "expected_revision_number"
        ) {
            let mut error = json!({"type":"extra_forbidden","loc":["body",field],"msg":"Extra inputs are not permitted"});
            // `_sanitize_validation_errors` omits inputs for `json` locations so a
            // rejected model spec cannot echo credentials.
            if field != "json" {
                error["input"] = value.clone();
            }
            errors.push(error);
        }
    }
}

fn payload(
    username: &str,
    audience: &Value,
    subjects: Value,
    departments: Value,
    revision: Value,
) -> Value {
    let mut payload = json!({"username":username,"target":"inner","audience":audience});
    if !subjects.is_null() {
        payload["subjects"] = subjects;
    }
    if !departments.is_null() {
        payload["department_targets"] = departments;
    }
    if !revision.is_null() {
        payload["expected_revision_number"] = revision;
    }
    payload
}

fn normalize(input: &Value, field: &str, limit: usize, errors: &mut Vec<Value>) -> Value {
    let Some(raw) = input.get(field) else {
        return Value::Null;
    };
    let personal = field == "subjects";
    if !personal && raw.is_null() {
        return Value::Null;
    }
    let loc = json!(["body", field]);
    let Some(list) = raw.as_array() else {
        errors.push(
            json!({"type":"list_type","loc":loc,"msg":"Input should be a valid list","input":raw}),
        );
        return Value::Null;
    };
    if list.len() > limit {
        errors.push(json!({
            "type":"too_long", "loc":loc, "input":raw,
            "msg":format!("List should have at most {limit} items after validation, not {}",list.len()),
            "ctx":{"field_type":"List","max_length":limit,"actual_length":list.len()}
        }));
        return Value::Null;
    }
    if !personal {
        let mut targets = std::collections::BTreeMap::new();
        for (i, item) in list.iter().enumerate() {
            let Ok(target) = super::DepartmentTarget::deserialize(item) else {
                errors.push(value_error(
                    json!(["body", field, i]),
                    item,
                    "Invalid department target",
                ));
                return Value::Null;
            };
            let id = &target.entity_id;
            let valid = match target.entity_type {
                super::DepartmentKind::Namespace => super::valid_namespace(id),
                super::DepartmentKind::OrgDepartment => {
                    !id.is_empty() && id.trim() == id && id.chars().count() <= 100
                }
            };
            if !valid
                || target.display_name.chars().nth(100).is_some()
                || target.display_name.trim().is_empty()
                || targets
                    .insert((target.entity_type, target.entity_id), item)
                    .is_some()
            {
                errors.push(value_error(
                    loc,
                    raw,
                    "Expected unique department targets with valid IDs and names",
                ));
                return Value::Null;
            }
        }
        return json!(targets.into_values().collect::<Vec<_>>());
    }
    let mut values = Vec::with_capacity(list.len());
    for (i, item) in list.iter().enumerate() {
        if let Some(s) = item.as_str() {
            values.push(
                s.trim_matches(|c: char| c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)),
            );
        } else {
            errors.push(json!({"type":"string_type","loc":["body",field,i],"msg":"Input should be a valid string","input":item}));
        }
    }
    if values.len() != list.len() {
        return Value::Null;
    }
    if let Err(message) = check_values(&mut values) {
        errors.push(value_error(loc, raw, message));
        return Value::Null;
    }
    if values.is_empty() {
        Value::Null
    } else {
        Value::String(values.join(","))
    }
}

fn check_values(values: &mut [&str]) -> Result<(), &'static str> {
    for value in values.iter() {
        if !(1..=255).contains(&value.len())
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        {
            return Err("subjects must contain valid site account names");
        }
    }
    values.sort_unstable();
    if values.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err("subjects must be unique");
    }
    Ok(())
}

fn policy_error(input: &Value) -> Option<&'static str> {
    let custom = input["audience"] == "custom";
    let grants = ["subjects", "department_targets"]
        .iter()
        .any(|field| input[*field].as_array().is_some_and(|ids| !ids.is_empty()));
    if custom && !grants {
        Some("subjects or department_targets are required for custom access")
    } else if !custom && grants {
        Some("subjects and department_targets are accepted only for custom access")
    } else if !input["department_targets"].is_null() && input["expected_revision_number"].is_null()
    {
        Some("expected_revision_number is required for department access")
    } else {
        None
    }
}

#[cfg(test)]
mod tests;
