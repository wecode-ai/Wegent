// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! ConnectorAppWrite and ConnectorAppUpdate share field validation. Only the
//! explicit wire fields below can enter a spec; ownership is server-controlled.

use std::collections::BTreeSet;

use brz_http_server::StatusCode;
use serde_json::{Map, Value, json};
use wegent_http_compat::validation::{
    Field, Issue, Rule::*, defaulted, issues, optional, required,
};

use crate::{http_compat::FastApiError, json_compat::python_json_value, sensitive_data};

fn fields(create: bool) -> Vec<Field> {
    let needed = if create { required } else { optional };
    let field = if create { defaulted } else { optional };
    let mut fields = vec![
        needed("name", After(&Short(200), nonempty)),
        field("description", Short(10000)),
        optional("icon_url", Short(2048)),
        field("enabled", Boolean),
        field("visibility", Literal(&["all", "roles"])),
        field("allowed_roles", List(&Text)),
        field("auth_type", Literal(&["none", "bearer", "oauth2"])),
        optional("oauth_scope", Short(200)),
        field("transport", Literal(&["streamable-http", "sse", "http"])),
        needed("mcp_url", After(&Short(2048), http_url)),
        field("tool_loading_mode", Literal(&["static", "lazy"])),
        field("keywords", After(&List(&Text), keywords)),
        field("provider_headers", Map(&Text)),
        field("forward_user_context_headers", Boolean),
        field("tool_allowlist", List(&Text)),
        field(
            "http_tools",
            After(&List(&After(&Model(TOOL), tool)), |v| limit(v, 100)),
        ),
    ];
    if create {
        fields.insert(
            0,
            required("slug", After(&Short(100), |v| identifier(v, true))),
        );
    } else {
        fields.push(defaulted("clear_provider_headers", Boolean));
        fields.push(defaulted("clear_oauth_client", Boolean));
    }
    fields
}

const TOOL: &[Field] = &[
    required("name", After(&Short(100), |v| identifier(v, false))),
    defaulted("description", Short(10000)),
    defaulted(
        "method",
        Literal(&["GET", "POST", "PUT", "PATCH", "DELETE"]),
    ),
    required(
        "path",
        After(&Short(2048), |v| {
            let path = v.as_str().unwrap();
            if !path.starts_with('/') || path.starts_with("//") || path.contains(['?', '#']) {
                return Err(Issue::value(
                    "HTTP tool path must be an absolute-path reference",
                ));
            }
            Ok(())
        }),
    ),
    defaulted("input_schema", After(&Dict, schema)),
    defaulted(
        "argument_locations",
        Map(&Literal(&["path", "query", "body"])),
    ),
    defaulted(
        "timeout_seconds",
        After(&Integer, |v| {
            if !(1..=120).contains(&v.as_i64().unwrap()) {
                return Err(Issue::value("timeout_seconds must be between 1 and 120"));
            }
            Ok(())
        }),
    ),
];

fn nonempty(v: &mut Value) -> Result<(), Issue> {
    if v == "" {
        return Err(Issue::new(
            "string_too_short",
            "String should have at least 1 character",
        )
        .context(json!({"min_length":1})));
    }
    Ok(())
}

fn identifier(v: &mut Value, slug: bool) -> Result<(), Issue> {
    let s = v.as_str().unwrap();
    if !s.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !s
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
        || (slug && (s.contains('.') || s.bytes().any(|b| b.is_ascii_uppercase())))
    {
        let pattern = if slug {
            "^[a-z0-9][a-z0-9_-]*$"
        } else {
            "^[A-Za-z0-9][A-Za-z0-9_.-]*$"
        };
        return Err(Issue::new(
            "string_pattern_mismatch",
            format!("String should match pattern '{pattern}'"),
        )
        .context(json!({"pattern":pattern})));
    }
    Ok(())
}

fn http_url(v: &mut Value) -> Result<(), Issue> {
    nonempty(v)?;
    let s = v.as_str().unwrap().trim_start();
    let (scheme, tail) = s.split_once("://").unwrap_or_default();
    let authority = tail.split(['/', '?', '#']).next().unwrap_or_default();
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https") || authority.is_empty() {
        return Err(Issue::value(
            "URL must use http or https and include a host",
        ));
    }
    if authority.contains('@') {
        return Err(Issue::value("URL must not contain embedded credentials"));
    }
    let url = url::Url::parse(s).map_err(|_| Issue::value("URL is invalid"))?;
    if !url.has_host() || !url.username().is_empty() || url.password().is_some() {
        return Err(Issue::value("URL is invalid"));
    }
    Ok(())
}

fn limit(v: &Value, max: usize) -> Result<(), Issue> {
    let len = v.as_array().unwrap().len();
    if len > max {
        return Err(Issue::new(
            "too_long",
            format!("List should have at most {max} items after validation, not {len}"),
        )
        .context(json!({"field_type":"List", "max_length":max, "actual_length":len})));
    }
    Ok(())
}

fn keywords(v: &mut Value) -> Result<(), Issue> {
    limit(v, 50)?;
    let mut seen = BTreeSet::new();
    let normalized = v
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap().trim())
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .collect::<Vec<_>>();
    *v = json!(normalized);
    Ok(())
}

fn schema(v: &mut Value) -> Result<(), Issue> {
    if v.get("type").is_some_and(|t| t != "object") {
        return Err(Issue::value(
            "HTTP tool input_schema must describe an object",
        ));
    }
    if v.get("properties").is_some_and(|p| !p.is_object()) {
        return Err(Issue::value(
            "HTTP tool input_schema properties must be an object",
        ));
    }
    if !jsonschema::draft202012::meta::is_valid(v) {
        return Err(Issue::value(
            "HTTP tool input_schema must be valid JSON Schema",
        ));
    }
    Ok(())
}

fn tool(value: &mut Value) -> Result<(), Issue> {
    let fields = value.as_object_mut().unwrap();
    // Keep the source model's defaults, ignoring any extra tool fields.
    fields.retain(|key, _| {
        matches!(
            key.as_str(),
            "name"
                | "description"
                | "method"
                | "path"
                | "input_schema"
                | "argument_locations"
                | "timeout_seconds"
        )
    });
    fields.entry("description").or_insert(json!(""));
    fields.entry("method").or_insert(json!("POST"));
    fields
        .entry("input_schema")
        .or_insert_with(|| json!({"type":"object","properties":{}}));
    fields
        .entry("argument_locations")
        .or_insert_with(|| json!({}));
    fields.entry("timeout_seconds").or_insert(json!(30));

    let path = value["path"].as_str().unwrap();
    let schema = &value["input_schema"];
    let properties = &schema["properties"];
    let required: BTreeSet<_> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let placeholders = path
        .split('{')
        .skip(1)
        .filter_map(|p| p.split_once('}').map(|(k, _)| k))
        .collect::<BTreeSet<_>>();
    for (key, location) in value["argument_locations"].as_object().unwrap() {
        if properties.get(key).is_none() {
            return Err(Issue::value(format!(
                "argument_locations must reference input_schema properties: {key}"
            )));
        }
        if location == "path" && !placeholders.contains(key.as_str()) {
            return Err(Issue::value(format!(
                "path arguments require matching placeholders: {key}"
            )));
        }
    }
    if placeholders.iter().any(|key| {
        !key.is_empty()
            && key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
            && (properties.get(*key).is_none() || !required.contains(key))
    }) {
        return Err(Issue::value(
            "path placeholders must be required input_schema properties",
        ));
    }
    Ok(())
}

pub(super) struct Change {
    pub fields: Map<String, Value>,
    pub clear_headers: bool,
    pub clear_client: bool,
}

fn invalid(message: &str) -> FastApiError {
    FastApiError::request_validation([json!({
        "type":"value_error", "loc":["body"], "msg":format!("Value error, {message}"),
        "input":{}, "ctx":{"error":{}}
    })])
}

fn parse(bytes: &[u8], create: bool) -> Result<Value, FastApiError> {
    let mut body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(bytes).map_err(|e| FastApiError::request_validation([json!({
        "type":"json_invalid","loc":["body",e.column().saturating_sub(1)],"msg":"JSON decode error",
        "input":{},"ctx":{"error":e.to_string()}
    })]))?
    };
    if body.is_null() {
        return Err(FastApiError::request_validation([json!({
            "type":"missing","loc":["body"],"msg":"Field required","input":null
        })]));
    }
    if create && body["slug"].as_str().is_some_and(crate::profiles::reserved) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Connector slug reserved for managed profiles",
        ));
    }
    if body["tool_loading_mode"] == "direct" {
        body["tool_loading_mode"] = json!("static");
    } else if body["tool_loading_mode"] == "skill" {
        body["tool_loading_mode"] = json!("lazy");
    }
    let mut errors = issues(&mut body, &fields(create), vec![json!("body")]);
    if !errors.is_empty() {
        // A missing field's error may contain the whole input, including secrets.
        for error in &mut errors {
            if error["loc"][1] == "provider_headers" || error["type"] == "missing" {
                error["input"] = json!({});
            }
        }
        return Err(FastApiError::request_validation(errors));
    }
    Ok(body)
}

impl Change {
    pub fn create(bytes: &[u8], admin_id: i64) -> Result<(String, Value), FastApiError> {
        let body = parse(bytes, true)?;
        let slug = body["slug"].as_str().unwrap().to_owned();
        let mut spec = json!({
            "description":"", "iconUrl":null, "enabled":true, "visibility":"all",
            "allowedRoles":[], "authType":"none", "oauthScope":null, "oauthClientEncrypted":null,
            "transport":"streamable-http", "toolLoadingMode":"static", "keywords":[],
            "providerHeadersEncrypted":null, "forwardUserContextHeaders":false,
            "toolAllowlist":[], "httpTools":[], "createdBy":admin_id
        });
        spec.as_object_mut()
            .unwrap()
            .extend(Self::from_body(body)?.fields);
        validate_configuration(&spec, true)?;
        Ok((slug, spec))
    }

    pub fn patch(bytes: &[u8]) -> Result<Self, FastApiError> {
        Self::from_body(parse(bytes, false)?)
    }

    fn from_body(mut body: Value) -> Result<Self, FastApiError> {
        let mut fields = Map::new();
        let mut nulls = Vec::new();
        for (wire, stored) in [
            ("name", "name"),
            ("description", "description"),
            ("icon_url", "iconUrl"),
            ("enabled", "enabled"),
            ("visibility", "visibility"),
            ("allowed_roles", "allowedRoles"),
            ("auth_type", "authType"),
            ("oauth_scope", "oauthScope"),
            ("transport", "transport"),
            ("mcp_url", "mcpUrl"),
            ("tool_loading_mode", "toolLoadingMode"),
            ("keywords", "keywords"),
            ("forward_user_context_headers", "forwardUserContextHeaders"),
            ("tool_allowlist", "toolAllowlist"),
            ("http_tools", "httpTools"),
        ] {
            if let Some(value) = body.get_mut(wire) {
                if value.is_null() && !matches!(wire, "icon_url" | "oauth_scope") {
                    nulls.push(wire);
                }
                fields.insert(stored.to_owned(), value.take());
            }
        }
        if !nulls.is_empty() {
            nulls.sort_unstable();
            return Err(invalid(&format!(
                "Fields cannot be null: {}",
                nulls.join(", ")
            )));
        }
        if let Some(headers) = body["provider_headers"].as_object() {
            let ciphertext = if headers.is_empty() {
                Value::Null
            } else {
                let plaintext = python_json_value(&body["provider_headers"]);
                json!(
                    sensitive_data::encrypt_sensitive_data(&plaintext)
                        .map_err(|_| FastApiError::unhandled())?
                )
            };
            fields.insert("providerHeadersEncrypted".into(), ciphertext);
        }
        Ok(Self {
            fields,
            clear_headers: body["clear_provider_headers"] == true
                && body["provider_headers"].is_null(),
            clear_client: body["clear_oauth_client"] == true,
        })
    }
}

pub(super) fn validate_configuration(spec: &Value, create: bool) -> Result<(), FastApiError> {
    let fail = |create_message, patch_message| {
        if create {
            invalid(create_message)
        } else {
            FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, patch_message)
        }
    };
    if spec["visibility"] == "roles" && spec["allowedRoles"].as_array().is_none_or(Vec::is_empty) {
        return Err(fail(
            "allowed_roles is required for role visibility",
            "Roles required",
        ));
    }
    let http = spec["transport"] == "http";
    let tools = spec["httpTools"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if http && tools.is_empty() {
        return Err(fail(
            "http_tools is required for HTTP connectors",
            "HTTP tool definitions are required",
        ));
    }
    if !http && !tools.is_empty() {
        return Err(fail(
            "http_tools is only supported by HTTP connectors",
            "HTTP tool definitions require the HTTP transport",
        ));
    }
    let names: BTreeSet<_> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    if names.len() != tools.len() {
        return Err(fail(
            "HTTP tool names must be unique",
            "HTTP tool names must be unique",
        ));
    }
    if http
        && spec["toolAllowlist"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|n| n.as_str().is_none_or(|s| !names.contains(s)))
    {
        return Err(fail(
            "tool_allowlist must reference configured HTTP tools",
            "HTTP tool allowlist references an unknown tool",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_apps_keep_legacy_loading_modes() {
        let body = br#"{"slug":"plain","name":"App","mcp_url":"https://example.org"}"#;
        let (_, spec) = Change::create(body, 7).unwrap();
        assert_eq!(spec["toolLoadingMode"], "static");
        assert!(Change::patch(b"{}").unwrap().fields.is_empty());
        for (mode, expected) in [("direct", "static"), ("skill", "lazy"), ("lazy", "lazy")] {
            let input = json!({"tool_loading_mode":mode});
            let edit = Change::patch(input.to_string().as_bytes()).unwrap();
            assert_eq!(edit.fields["toolLoadingMode"], expected);
        }
    }

    #[test]
    fn invalid_fields_are_reported_once_and_patch_distinguishes_null_from_omission() {
        let bad = br#"{"slug":"app","name":5,"mcp_url":[],"provider_headers":false}"#;
        let error = Change::create(bad, 7).unwrap_err().body_json();
        let fields = error["errors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|issue| issue["loc"][1].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(fields, ["name", "mcp_url", "provider_headers"]);
        let edit = br#"{"name":null,"enabled":null,"oauth_scope":null,"icon_url":null}"#;
        let error = Change::patch(edit).err().unwrap().body_json();
        assert_eq!(
            error["errors"][0]["msg"],
            "Value error, Fields cannot be null: enabled, name"
        );
        assert_eq!(error["errors"][0]["loc"], json!(["body"]));
    }

    #[test]
    fn http_tool_placeholders_must_be_required_and_listed_in_the_schema() {
        let mut body = json!({
            "slug":"plain","name":"App","mcp_url":"https://example.org","transport":"http",
            "http_tools":[{"name":"status","path":"/jobs/{id}","argument_locations":{"id":"path"},
                "input_schema":{"type":"object","properties":{"id":{"type":"string"}}}}]
        });
        let error = Change::create(body.to_string().as_bytes(), 7).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        body["http_tools"][0]["input_schema"]["required"] = json!(["id"]);
        let (_, spec) = Change::create(body.to_string().as_bytes(), 7).unwrap();
        assert_eq!(spec["httpTools"][0]["method"], "POST");
        assert_eq!(spec["httpTools"][0]["timeout_seconds"], 30);
    }
}
