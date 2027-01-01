use serde_json::{json, Map, Value};

pub(crate) fn string_arg(value: &Value, key: &str) -> String {
    optional_string_arg(value, key).unwrap_or_default()
}

pub(crate) fn optional_string_arg(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

pub(crate) fn number_arg(value: &Value, key: &str) -> f64 {
    optional_number_arg(value, key).unwrap_or(0.0)
}

pub(crate) fn optional_number_arg(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

pub(crate) fn optional_u64_arg(value: &Value, key: &str) -> Option<u64> {
    value.get(key).and_then(|value| {
        value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|number| *number >= 0.0)
                .map(|number| number as u64)
        })
    })
}

pub(crate) fn optional_bool_arg(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

pub(crate) fn evaluate_action_violation(expression: &str) -> Option<&'static str> {
    let compact = expression
        .to_ascii_lowercase()
        .chars()
        .filter(|character| !character.is_ascii_whitespace())
        .collect::<String>();
    const DISALLOWED: &[(&str, &str)] = &[
        (".click(", "click invocation"),
        (".submit(", "form submission"),
        (".requestsubmit(", "form submission"),
        (".dispatchevent(", "synthetic event dispatch"),
        (".setattribute(", "DOM mutation"),
        (".removeattribute(", "DOM mutation"),
        (".appendchild(", "DOM mutation"),
        (".removechild(", "DOM mutation"),
        (".insertadjacent", "DOM mutation"),
        (".value=", "input value assignment"),
        (".checked=", "control state assignment"),
        (".innerhtml=", "DOM mutation"),
        (".outerhtml=", "DOM mutation"),
        (".textcontent=", "DOM mutation"),
        ("location.href=", "navigation"),
        ("location.assign(", "navigation"),
        ("location.replace(", "navigation"),
        ("window.open(", "navigation"),
        ("history.pushstate(", "navigation"),
        ("history.replacestate(", "navigation"),
    ];
    DISALLOWED
        .iter()
        .find_map(|(pattern, reason)| compact.contains(pattern).then_some(*reason))
}

pub(super) fn combined_inspect_payload(arguments: &Value) -> Value {
    let nested = &arguments["inspectOptions"];
    let field = |key: &str| nested.get(key).or_else(|| arguments.get(key));
    let boolean = |key: &str, default| field(key).and_then(Value::as_bool).unwrap_or(default);
    let number = |key: &str, default| field(key).and_then(Value::as_f64).unwrap_or(default);
    let timeout = optional_u64_arg(arguments, "inspectTimeoutMs")
        .or_else(|| optional_u64_arg(nested, "timeoutMs"))
        .or_else(|| optional_u64_arg(arguments, "timeoutMs"));
    json!({
        "action": "inspect",
        "options": {
            "mode": field("mode").and_then(Value::as_str).unwrap_or("compact"),
            "interactiveOnly": boolean("interactiveOnly", false),
            "includeTextBlocks": boolean("includeTextBlocks", true),
            "includeTextPreview": boolean("includeJson", false),
            "includeHidden": boolean("includeHidden", false),
            "maxNodes": number("maxNodes", 800.0),
            "maxTextChars": number("maxTextChars", 12000.0),
            "maxNameChars": number("maxNameChars", 120.0),
            "maxValueChars": number("maxValueChars", 120.0),
            "viewportMargin": number("viewportMargin", 600.0),
        },
        "timeoutMs": timeout.unwrap_or(3000)
    })
}

// Direct actions and batch steps use the same tool definition and payload mapping.
pub(super) fn step_payload(name: &str, arguments: &Value) -> Result<Value, String> {
    Ok(match name {
        "browser_open" | "browser_navigate" => {
            json!({ "action": "open", "url": string_arg(arguments, "url"), "timeoutMs": optional_u64_arg(arguments, "timeoutMs") })
        }
        "browser_reload" => json!({
            "action": "reload",
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        }),
        "browser_inspect" => combined_inspect_payload(arguments),
        "browser_click" => action_target_payload("click", arguments),
        "browser_pointer" => {
            json!({"action":"pointer","options":arguments,"timeoutMs":optional_u64_arg(arguments,"timeoutMs")})
        }
        "browser_click_coordinates" => json!({
            "action": "click",
            "x": number_arg(arguments, "x"),
            "y": number_arg(arguments, "y"),
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        }),
        "browser_type" => action_target_payload("typeText", arguments),
        "browser_fill" => action_target_payload("fill", arguments),
        "browser_press_key" => action_target_payload("press", arguments),
        "browser_hover" => action_target_payload("hover", arguments),
        "browser_focus" => action_target_payload("focus", arguments),
        "browser_scroll_into_view" => action_target_payload("scrollIntoView", arguments),
        "browser_scroll" => json!({
            "action": "scroll",
            "x": optional_number_arg(arguments, "x"),
            "y": optional_number_arg(arguments, "y"),
            "options": {
                "direction": optional_string_arg(arguments, "direction").unwrap_or_else(|| "down".to_owned()),
                "amount": optional_number_arg(arguments, "amount").unwrap_or(600.0),
                "mode": optional_string_arg(arguments, "mode").unwrap_or_else(|| "smart".to_owned())
            },
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        }),
        "browser_select_option" => action_target_payload("select", arguments),
        "browser_set_checked" => action_target_payload("setChecked", arguments),
        "browser_wait_for" => wait_payload(name, arguments),
        _ => return Err("Unknown browser action. Choose a tool from tools/list.".into()),
    })
}

pub(crate) fn batch_payload(arguments: &Value) -> Result<Value, String> {
    super::tools::validate("browser_batch", arguments)?;
    let raw_steps = arguments["steps"].as_array().expect("validated steps");
    let mut steps = Vec::with_capacity(raw_steps.len());
    for (index, step) in raw_steps.iter().enumerate() {
        let name = super::tools::step_tool(index, step)?;
        steps.push(step_payload(name, step)?);
    }
    let inspect_after = optional_bool_arg(arguments, "inspectAfter").unwrap_or(false);
    let mut payload = Map::new();
    payload.insert("action".to_owned(), Value::String("batch".to_owned()));
    payload.insert("steps".to_owned(), Value::Array(steps));
    if inspect_after {
        payload.insert("inspectAfter".to_owned(), Value::Bool(true));
        let inspect = combined_inspect_payload(arguments);
        if let Some(options) = inspect.get("options").cloned() {
            payload.insert("inspectOptions".to_owned(), options);
        }
    }
    if let Some(auto_settle) = optional_bool_arg(arguments, "autoSettle") {
        payload.insert("autoSettle".to_owned(), Value::Bool(auto_settle));
    }
    if let Some(settle_ms) = optional_u64_arg(arguments, "settleMs") {
        payload.insert("settleMs".to_owned(), json!(settle_ms));
    }
    let timeout_ms = optional_u64_arg(arguments, "timeoutMs")
        .unwrap_or(30_000)
        .clamp(1_000, 40_000);
    payload.insert("timeoutMs".to_owned(), json!(timeout_ms));
    Ok(Value::Object(payload))
}

pub(crate) fn action_target_payload(action: &str, value: &Value) -> Value {
    let mut payload = Map::new();
    payload.insert("action".to_owned(), Value::String(action.to_owned()));
    let mut options = Map::new();
    for key in ["locator", "locatorIdentity"] {
        if let Some(option) = value.get(key) {
            options.insert(key.into(), option.clone());
        }
    }
    if action == "click" {
        for field in [
            "expect",
            "eventTimeoutMs",
            "waitForNavigation",
            "dialogText",
            "accept",
            "promptText",
        ] {
            if let Some(option) = value.get(field) {
                options.insert(field.into(), option.clone());
            }
        }
    }
    if let Some(text) =
        optional_string_arg(value, "text").or_else(|| optional_string_arg(value, "value"))
    {
        payload.insert("text".to_owned(), Value::String(text));
    }
    if let Some(key) = optional_string_arg(value, "key") {
        payload.insert("key".to_owned(), Value::String(key));
    }
    if let Some(ref_value) = optional_string_arg(value, "ref") {
        payload.insert("ref".to_owned(), Value::String(ref_value));
    }
    if let Some(inspect_id) = optional_string_arg(value, "inspectId") {
        payload.insert("inspectId".to_owned(), Value::String(inspect_id));
    }
    if let Some(index) = optional_u64_arg(value, "index") {
        payload.insert("index".to_owned(), json!(index));
    }
    if let Some(selector) =
        optional_string_arg(value, "selector").or_else(|| optional_string_arg(value, "element"))
    {
        payload.insert(
            "selector".to_owned(),
            Value::String(
                selector
                    .strip_prefix("css=")
                    .unwrap_or(&selector)
                    .to_owned(),
            ),
        );
    }
    if let Some(role) = optional_string_arg(value, "role") {
        payload.insert("role".to_owned(), Value::String(role));
    }
    if let Some(name) = optional_string_arg(value, "name") {
        payload.insert("name".to_owned(), Value::String(name));
    }
    if let Some(exact) = optional_bool_arg(value, "exact") {
        payload.insert("exact".to_owned(), Value::Bool(exact));
    }
    if let Some(wait_for_target_ms) = optional_u64_arg(value, "waitForTargetMs") {
        payload.insert("waitForTargetMs".to_owned(), json!(wait_for_target_ms));
    }
    if let Some(timeout_ms) = optional_u64_arg(value, "timeoutMs") {
        payload.insert("timeoutMs".to_owned(), json!(timeout_ms));
    }
    if let Some(values) = value.get("values").filter(|value| value.is_array()) {
        options.insert("values".to_owned(), values.clone());
    } else if let Some(value_arg) = optional_string_arg(value, "value") {
        options.insert("value".to_owned(), Value::String(value_arg));
    }
    if let Some(by) = optional_string_arg(value, "by") {
        options.insert("by".to_owned(), Value::String(by));
    }
    if let Some(checked) = optional_bool_arg(value, "checked") {
        options.insert("checked".to_owned(), Value::Bool(checked));
    }
    if let Some(direction) = optional_string_arg(value, "direction") {
        options.insert("direction".to_owned(), Value::String(direction));
    }
    if let Some(amount) = optional_number_arg(value, "amount") {
        options.insert("amount".to_owned(), json!(amount));
    }
    if let Some(mode) = optional_string_arg(value, "mode") {
        options.insert("mode".to_owned(), Value::String(mode));
    }
    if !options.is_empty() {
        payload.insert("options".to_owned(), Value::Object(options));
    }
    Value::Object(payload)
}

pub(crate) fn upload_file_payload(value: &Value) -> Value {
    let mut payload = Map::new();
    payload.insert("action".to_owned(), Value::String("uploadFile".to_owned()));
    if let Some(paths) = value.get("paths") {
        payload.insert("paths".into(), paths.clone());
    } else {
        payload.insert("path".to_owned(), Value::String(string_arg(value, "path")));
    }
    if let Some(selector) = optional_string_arg(value, "selector") {
        payload.insert(
            "selector".to_owned(),
            Value::String(
                selector
                    .strip_prefix("css=")
                    .unwrap_or(&selector)
                    .to_owned(),
            ),
        );
    }
    if let Some(timeout_ms) = optional_u64_arg(value, "timeoutMs") {
        payload.insert("timeoutMs".to_owned(), json!(timeout_ms));
    }
    if let Some(id) = optional_string_arg(value, "chooserId") {
        payload.insert("selector".into(), Value::String(id));
    }
    Value::Object(payload)
}

pub(crate) fn clear_data_payload(value: &Value) -> Value {
    let mut options = Map::new();
    // Preserve invalid values for the host to reject. Dropping them could broaden a clear.
    for key in ["kinds", "range"] {
        if let Some(field) = value.get(key) {
            options.insert(key.to_owned(), field.clone());
        }
    }
    json!({
        "action": "clearData",
        "options": options,
    })
}

pub(crate) fn combined_action_payload(name: &str, arguments: &Value) -> Option<Value> {
    match name {
        "browser_open_and_inspect" => Some(json!({
            "action": "open",
            "url": string_arg(arguments, "url"),
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        })),
        "browser_reload_and_inspect" => Some(json!({
            "action": "reload",
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        })),
        "browser_click_and_inspect" => Some(action_target_payload("click", arguments)),
        "browser_fill_and_inspect" => Some(action_target_payload("fill", arguments)),
        "browser_type_and_inspect" => Some(action_target_payload("typeText", arguments)),
        "browser_wait_and_inspect" => None,
        _ => None,
    }
}

pub(super) fn wait_payload(name: &str, arguments: &Value) -> Value {
    let mut condition = wait_condition(name, arguments);
    let mut payload = Map::new();
    payload.insert("action".into(), json!("waitFor"));
    if let Some(timeout) = optional_u64_arg(arguments, "timeoutMs") {
        payload.insert("timeoutMs".into(), json!(timeout));
    }
    if condition.is_empty() {
        condition.insert("waitUntil".into(), json!("pageStable"));
        if !super::tools::wait_only(name) {
            payload.insert(
                "expression".into(),
                json!(
                    "document.readyState === 'interactive' || document.readyState === 'complete'"
                ),
            );
        }
    }
    // Keep bridge targets consistent with the structured predicates. The
    // browser evaluates URL patterns and titles directly without injected JS.
    for (key, target) in [
        ("textVisible", "text"),
        ("selectorVisible", "selector"),
        ("selectorAttached", "selector"),
        ("urlIncludes", "url"),
        ("expression", "expression"),
    ] {
        if let Some(value) = condition.get(key) {
            payload.entry(target).or_insert_with(|| value.clone());
        }
    }
    let mut options = Map::new();
    options.insert("condition".into(), Value::Object(condition));
    for key in ["pollMs", "quietMs"] {
        if let Some(ms) = optional_u64_arg(arguments, key) {
            options.insert(key.into(), json!(ms));
        }
    }
    payload.insert("options".into(), Value::Object(options));
    Value::Object(payload)
}

fn wait_condition(name: &str, arguments: &Value) -> Map<String, Value> {
    let mut condition = arguments
        .get("condition")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    use super::tools::{wait_fields, WAIT_FIELDS, WAIT_TARGETS};
    let selector_visible = condition.contains_key("selectorVisible");
    for &(key, target) in WAIT_FIELDS.iter().chain(WAIT_TARGETS) {
        if key == target {
            continue;
        }
        if let Some(value) = condition.remove(key) {
            if key != "selector" || !selector_visible {
                condition.entry(target).or_insert(value);
            }
        }
    }
    for (key, target) in wait_fields(name) {
        if key == "selector" && selector_visible {
            continue;
        }
        if let Some(value) = arguments.get(key) {
            condition.entry(target).or_insert_with(|| value.clone());
        }
    }
    condition
}

pub(super) fn normalize_wait_result(name: &str, arguments: &Value, value: &Value) -> Value {
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(true);
    let reason = value["reason"].as_str().unwrap_or_else(|| {
        if !ok {
            return "timeout";
        }
        let condition = wait_condition(name, arguments);
        if condition.contains_key("textVisible") {
            "text_visible"
        } else if condition.contains_key("selectorVisible")
            || condition.contains_key("selectorAttached")
        {
            "selector_visible"
        } else if condition.contains_key("urlIncludes") || condition.contains_key("urlMatches") {
            "url_matched"
        } else if condition.get("waitUntil").is_some_and(|v| v == "domStable")
            || condition.contains_key("domStable")
        {
            "dom_stable"
        } else {
            "load_finished"
        }
    });
    json!({
        "ok": ok,
        "reason": reason,
        "elapsedMs": value.get("elapsedMs").cloned().unwrap_or_else(|| json!(0)),
        "observed": value.get("observed").cloned().unwrap_or_else(|| json!({})),
        "warnings": value.get("warnings").cloned().unwrap_or_else(|| json!([])),
        "error": value.get("error").cloned()
            .or_else(|| value.get("errorCode").map(|code| json!({ "code": code })))
    })
}

pub(crate) fn collect_warnings(target: &mut Vec<Value>, warnings: Option<&Value>) {
    if let Some(items) = warnings.and_then(Value::as_array) {
        target.extend(items.iter().cloned());
    }
}
