use serde_json::{json, Map, Value};

pub(crate) fn tools() -> Vec<Value> {
    vec![
        tool(
            "browser_open",
            "Open or navigate the Wework built-in browser to a URL.",
            &["url"],
            &["url"],
        ),
        tool(
            "browser_inspect",
            "Return a compact structured page tree with numbered elements. Reuse known targets and inspect again only after page changes, unknown/stale targets, or for a final-page summary.",
            &[
                "mode",
                "interactiveOnly",
                "includeTextBlocks",
                "includeHidden",
                "maxNodes",
                "maxTextChars",
                "maxNameChars",
                "maxValueChars",
                "viewportMargin",
                "timeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_navigate",
            "Alias of browser_open for opening pages in Wegent's Wework desktop app.",
            &["url"],
            &["url"],
        ),
        tool(
            "browser_open_and_inspect",
            "Open a URL, wait for page readiness, then return structured page inspection.",
            &[
                "url",
                "condition",
                "pollMs",
                "quietMs",
                "timeoutMs",
                "inspectOptions",
                "inspectTimeoutMs",
                "includeJson",
            ],
            &["url"],
        ),
        tool(
            "browser_reload",
            "Reload the current page in the Wework built-in browser and wait for the reload to finish. Use this instead of pressing Meta+r/F5 or reopening the same URL.",
            &["timeoutMs", "includeJson"],
            &[],
        ),
        tool(
            "browser_reload_and_inspect",
            "Reload the current page in the Wework built-in browser, wait for page stability, then return structured page inspection. Use this instead of pressing Meta+r/F5 or reopening the same URL.",
            &[
                "condition",
                "pollMs",
                "quietMs",
                "timeoutMs",
                "inspectOptions",
                "inspectTimeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_snapshot",
            "Deprecated text-only page read. Use browser_inspect for structured page inspection and browser_take_screenshot for screenshots.",
            &["includeJson"],
            &[],
        ),
        tool(
            "browser_click",
            "Click an element by inspect index/ref, semantic role/name, or a specific CSS selector. A requested click is complete only when this action succeeds.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "timeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_click_coordinates",
            "Click viewport coordinates. Prefer an inspected index/ref when available.",
            &["x", "y", "includeJson"],
            &["x", "y"],
        ),
        tool(
            "browser_type",
            "Append text to an editable element by inspect index/ref, semantic role/name, or CSS selector.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "text",
                "timeoutMs",
                "includeJson",
            ],
            &["text"],
        ),
        tool(
            "browser_fill",
            "Replace an editable element's value by inspect index/ref, semantic role/name, or CSS selector. Continue any separately requested click or submit action after filling.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "text",
                "timeoutMs",
                "includeJson",
            ],
            &["text"],
        ),
        combined_target_tool(
            "browser_click_and_inspect",
            "Click an element, wait for page stability, then return structured page inspection.",
            &[],
        ),
        combined_target_tool(
            "browser_fill_and_inspect",
            "Fill an editable element, wait for page stability, then return structured page inspection. Prefer browser_batch instead whenever filling is immediately followed by clicking Send/Submit or pressing Enter.",
            &["text"],
        ),
        combined_target_tool(
            "browser_type_and_inspect",
            "Type into an editable element, wait for page stability, then return structured page inspection.",
            &["text"],
        ),
        tool(
            "browser_press_key",
            "Press a keyboard key on the target or focused element.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "key",
                "timeoutMs",
                "includeJson",
            ],
            &["key"],
        ),
        target_tool("browser_hover", "Hover an element."),
        target_tool("browser_focus", "Focus an element."),
        tool(
            "browser_scroll",
            "Scroll the current page.",
            &[
                "x",
                "y",
                "direction",
                "amount",
                "mode",
                "timeoutMs",
                "includeJson",
            ],
            &[],
        ),
        target_tool(
            "browser_scroll_into_view",
            "Scroll an element into view.",
        ),
        tool(
            "browser_select_option",
            "Select option values.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "value",
                "values",
                "by",
                "timeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_set_checked",
            "Set checkbox or radio checked state.",
            &[
                "ref",
                "index",
                "inspectId",
                "selector",
                "role",
                "name",
                "exact",
                "checked",
                "timeoutMs",
                "includeJson",
            ],
            &["checked"],
        ),
        tool(
            "browser_batch",
            "Execute up to 10 sequential browser actions in a single round-trip (reusing one CDP session, bounded to a 40s execution budget) and optionally inspect the resulting page. Supports inspect index/ref, CSS selector, or visible semantic targets (`role` + `name`); steps targeting dynamic controls after a prior mutation automatically wait briefly for the target to appear, and `inspectAfter: true` auto-settles page stability before inspecting.",
            &[
                "steps",
                "inspectAfter",
                "inspectOptions",
                "autoSettle",
                "settleMs",
                "timeoutMs",
                "includeJson",
            ],
            &["steps"],
        ),
        tool(
            "browser_wait_for",
            "Wait for page state.",
            &[
                "text",
                "selector",
                "url",
                "urlIncludes",
                "urlMatches",
                "titleIncludes",
                "expression",
                "waitUntil",
                "condition",
                "pollMs",
                "quietMs",
                "timeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_wait_and_inspect",
            "Wait for page state, then return structured page inspection.",
            &[
                "text",
                "selector",
                "url",
                "urlIncludes",
                "urlMatches",
                "titleIncludes",
                "expression",
                "waitUntil",
                "condition",
                "pollMs",
                "quietMs",
                "timeoutMs",
                "inspectOptions",
                "inspectTimeoutMs",
                "includeJson",
            ],
            &[],
        ),
        tool(
            "browser_resize",
            "Set the embedded browser's CSS viewport to width and height in pixels, or use reset=true to follow the Wework panel. Returns the actual viewport dimensions.",
            &["width", "height", "reset", "includeJson"],
            &[],
        ),
        tool(
            "browser_take_screenshot",
            "Capture a screenshot only when the user explicitly requests one.",
            &[],
            &[],
        ),
        tool(
            "browser_capabilities",
            "Report current embedded WKWebView browser capabilities and limits.",
            &["includeJson"],
            &[],
        ),
        tool(
            "browser_native_input_probe",
            "Probe AppKit native input availability for the embedded browser.",
            &["x", "y", "key", "text", "kind", "screenshotId", "includeJson"],
            &[],
        ),
        tool(
            "browser_ax_probe",
            "Probe macOS accessibility-tree availability for the embedded browser.",
            &["mode", "maxNodes", "includeJson"],
            &[],
        ),
        tool(
            "browser_present_probe",
            "Report panel/popout WebView presentation and reparent capability.",
            &["includeJson"],
            &[],
        ),
        tool(
            "browser_evaluate",
            "Evaluate read-only JavaScript for diagnostics. Use dedicated tools for page actions.",
            &["expression", "includeJson"],
            &["expression"],
        ),
        tool(
            "browser_upload_file",
            "Upload a local file into a page file input (<input type=\"file\">). Provide the absolute local file path in `path`; target the input with a CSS selector, or omit the selector to use the first file input on the page.",
            &["path", "selector", "timeoutMs", "includeJson"],
            &["path"],
        ),
        tool(
            "browser_clear_data",
            "Clear embedded browser data. `kinds` accepts a subset of [\"cookies\", \"cache\", \"storage\", \"history\"]; omit it to clear cookies, cache, and storage but keep history. Clearing cookies signs the user out of websites, so only clear what the user asked for.",
            &["kinds", "includeJson"],
            &[],
        ),
    ]
}

fn target_tool(name: &str, description: &str) -> Value {
    tool(
        name,
        description,
        &[
            "ref",
            "index",
            "inspectId",
            "selector",
            "role",
            "name",
            "exact",
            "timeoutMs",
            "includeJson",
        ],
        &[],
    )
}

fn combined_target_tool(name: &str, description: &str, required: &[&str]) -> Value {
    tool(
        name,
        description,
        &[
            "ref",
            "index",
            "inspectId",
            "selector",
            "role",
            "name",
            "exact",
            "text",
            "condition",
            "pollMs",
            "quietMs",
            "timeoutMs",
            "inspectOptions",
            "inspectTimeoutMs",
            "includeJson",
        ],
        required,
    )
}

fn tool(name: &str, description: &str, properties: &[&str], required: &[&str]) -> Value {
    let properties = properties
        .iter()
        .map(|name| ((*name).to_owned(), property_schema(name)))
        .collect::<Map<String, Value>>();
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false
        },
        "annotations": tool_annotations(name)
    })
}

fn tool_annotations(name: &str) -> Value {
    let read_only = matches!(
        name,
        "browser_inspect"
            | "browser_snapshot"
            | "browser_capabilities"
            | "browser_native_input_probe"
            | "browser_ax_probe"
            | "browser_present_probe"
    );
    let destructive = name == "browser_clear_data";
    let open_world = !matches!(
        name,
        "browser_resize"
            | "browser_capabilities"
            | "browser_native_input_probe"
            | "browser_ax_probe"
            | "browser_present_probe"
    );
    json!({
        "readOnlyHint": read_only,
        "destructiveHint": destructive,
        "openWorldHint": open_world
    })
}

fn property_schema(name: &str) -> Value {
    match name {
        "ref" => json!({
            "type": "string",
            "description": "Opaque element ref from browser_inspect."
        }),
        "index" => json!({
            "type": "integer",
            "minimum": 0,
            "description": "Element index from the latest browser_inspect result."
        }),
        "selector" => json!({
            "type": "string",
            "description": "CSS selector when no fresh inspect ref/index is available; use it with the same action tool."
        }),
        "role" => json!({
            "type": "string",
            "description": "Optional WAI-ARIA role for semantic target matching (e.g. button, link, textbox, menuitem, menuitemcheckbox, option, tab, checkbox, switch)."
        }),
        "name" => json!({
            "type": "string",
            "description": "Visible accessible name, label, placeholder, or button text for semantic target matching (exact match preferred, case-insensitive substring fallback unless exact=true)."
        }),
        "text" => json!({ "type": "string" }),
        "value" => json!({ "type": "string" }),
        "values" => json!({ "type": "array", "items": { "type": "string" } }),
        "checked" | "exact" | "autoSettle" | "interactiveOnly" | "includeTextBlocks"
        | "includeHidden" | "includeJson" | "inspectAfter" | "reset" => {
            json!({ "type": "boolean" })
        }
        "steps" => batch_steps_schema(),
        "width" => json!({ "type": "integer", "minimum": 240, "maximum": 4096 }),
        "height" => json!({ "type": "integer", "minimum": 160, "maximum": 4096 }),
        "x" | "y" | "amount" | "maxNodes" | "maxTextChars" | "maxNameChars" | "maxValueChars"
        | "viewportMargin" | "pollMs" | "quietMs" | "settleMs" | "waitForTargetMs"
        | "timeoutMs" | "inspectTimeoutMs" => {
            json!({ "type": "number" })
        }
        "condition" => json!({
            "type": "object",
            "description": "Wait condition object. Supported keys: textVisible (or text), selectorVisible, selectorAttached (or selector), urlIncludes (or url), urlMatches, titleIncludes, expression, waitUntil ('pageStable' | 'domStable')."
        }),
        "inspectOptions" => json!({ "type": "object" }),
        "kinds" => json!({
            "type": "array",
            "items": { "type": "string", "enum": ["cookies", "cache", "storage", "history"] },
            "description": "Data kinds to clear; omit to clear cookies, cache, and storage."
        }),
        _ => json!({ "type": "string" }),
    }
}

fn batch_steps_schema() -> Value {
    let mut properties = Map::new();
    properties.insert(
        "action".to_owned(),
        json!({
            "type": "string",
            "enum": [
                "open",
                "reload",
                "click",
                "clickCoordinates",
                "fill",
                "type",
                "press",
                "hover",
                "focus",
                "select",
                "setChecked",
                "scroll",
                "scrollIntoView",
                "waitFor",
                "inspect"
            ]
        }),
    );
    for field in [
        "url",
        "ref",
        "index",
        "inspectId",
        "selector",
        "role",
        "name",
        "exact",
        "waitForTargetMs",
        "text",
        "key",
        "value",
        "values",
        "by",
        "checked",
        "x",
        "y",
        "direction",
        "amount",
        "mode",
        "interactiveOnly",
        "includeTextBlocks",
        "includeHidden",
        "includeJson",
        "maxNodes",
        "maxTextChars",
        "maxNameChars",
        "maxValueChars",
        "viewportMargin",
        "waitUntil",
        "fn",
        "expression",
        "urlIncludes",
        "urlMatches",
        "titleIncludes",
        "condition",
        "pollMs",
        "quietMs",
        "timeoutMs",
    ] {
        properties.insert(field.to_owned(), property_schema(field));
    }
    json!({
        "type": "array",
        "minItems": 1,
        "maxItems": 10,
        "description": "Ordered browser steps to run sequentially (max 10). Each step requires `action` (open, reload, click, clickCoordinates, fill, type, press, hover, focus, select, setChecked, scroll, scrollIntoView, waitFor, inspect) plus that action's fields (`clickCoordinates` requires both `x` and `y`).",
        "items": {
            "type": "object",
            "required": ["action"],
            "properties": Value::Object(properties),
            "additionalProperties": false
        }
    })
}
