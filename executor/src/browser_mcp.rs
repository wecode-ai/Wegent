use std::{
    env,
    fs::OpenOptions,
    io::Write,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        OnceLock,
    },
    time::{Duration, Instant},
};

use chrono::Local;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

mod bridge_identity;
pub(crate) mod http;
mod payload;
mod result_text;
mod tools;

use bridge_identity::{current_bridge_identity, BridgeIdentity};
use payload::{
    action_target_payload, batch_payload, clear_data_payload, collect_warnings,
    combined_action_payload, combined_inspect_payload, evaluate_action_violation,
    evaluate_expression, inspect_payload, normalize_wait_result, number_arg, optional_bool_arg,
    optional_number_arg, optional_string_arg, optional_u64_arg, string_arg, upload_file_payload,
    wait_options, wait_payload, WaitConditionOptions,
};
use result_text::{text_result, text_result_with_options};

const DEFAULT_BRIDGE_URL: &str = "http://127.0.0.1:9231";
const BRIDGE_URL_ENV: &str = "WEWORK_EMBEDDED_BROWSER_BRIDGE_URL";
const BRIDGE_TOKEN_ENV: &str = "WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN";
const BROWSER_LABEL_ENV: &str = "WEWORK_EMBEDDED_BROWSER_LABEL";
const BROWSER_SESSION_ID_ENV: &str = "WEWORK_EMBEDDED_BROWSER_SESSION_ID";
const BRIDGE_CONNECT_TIMEOUT_SECONDS: u64 = 5;
const BRIDGE_REQUEST_TIMEOUT_SECONDS: u64 = 45;
const BROWSER_APPROVAL_TIMEOUT_SECONDS: u64 = 60;
pub(crate) const BROWSER_TOOL_TIMEOUT_SECONDS: u64 =
    BRIDGE_REQUEST_TIMEOUT_SECONDS + BROWSER_APPROVAL_TIMEOUT_SECONDS + 15;
const BROWSER_MCP_LOG_FILE: &str = "wework-browser-mcp.log";
pub const WEWORK_BROWSER_MCP_SERVER_NAME: &str = "wework_browser";
static REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static LOG_WRITE_ERROR_REPORTED: AtomicBool = AtomicBool::new(false);
static BROWSER_SESSION_ID: OnceLock<String> = OnceLock::new();

#[derive(Clone)]
pub(crate) struct BrowserMcpRequestContext {
    label: Option<String>,
    browser_session_id: String,
}

impl BrowserMcpRequestContext {
    pub(crate) fn new(label: Option<String>, browser_session_id: String) -> Self {
        Self {
            label,
            browser_session_id,
        }
    }

    fn from_env() -> Self {
        Self::new(browser_label(), browser_session_id())
    }
}

pub fn is_browser_mcp_command() -> bool {
    env::args().nth(1).as_deref() == Some("browser-mcp-server")
}

pub(crate) fn bridge_is_available() -> bool {
    bridge_identity::bridge_is_available()
}

pub async fn run() -> Result<(), String> {
    let result = run_inner().await;
    if let Err(error) = &result {
        write_browser_log(&format!(
            "[wework-browser-mcp] lifecycle=fatal pid={} error={error}",
            std::process::id()
        ));
    }
    result
}

async fn run_inner() -> Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(BRIDGE_CONNECT_TIMEOUT_SECONDS))
        .timeout(Duration::from_secs(BRIDGE_REQUEST_TIMEOUT_SECONDS))
        .no_proxy()
        .build()
        .map_err(|error| format!("Failed to build embedded browser bridge client: {error}"))?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    let context = BrowserMcpRequestContext::from_env();
    write_browser_log(&format!(
        "[wework-browser-mcp] lifecycle=start pid={} bridge_url={} label={} request_timeout_seconds={BRIDGE_REQUEST_TIMEOUT_SECONDS} log_path={}",
        std::process::id(),
        bridge_url(),
        browser_label().unwrap_or_else(|| "<default>".to_owned()),
        browser_log_path().display()
    ));

    while let Some(line) = lines.next_line().await.map_err(|error| error.to_string())? {
        if line.trim().is_empty() {
            continue;
        }
        let sequence = REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let started = Instant::now();
        log_request(
            sequence,
            "stdin_line_received",
            "<unparsed>",
            None,
            started,
            Some(&format!("bytes={}", line.len())),
        );
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(request) => {
                let method = request_method(&request);
                let tool = request_tool(&request);
                log_request(sequence, "received", method, tool, started, None);
                handle_request_with_context(&client, &request, &context, sequence, started).await
            }
            Err(error) => {
                log_request(
                    sequence,
                    "parse_error",
                    "<invalid>",
                    None,
                    started,
                    Some(&error.to_string()),
                );
                Some(error_response(Value::Null, -32700, error.to_string()))
            }
        };
        if let Some(response) = response {
            let mut encoded = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
            encoded.push(b'\n');
            log_request(
                sequence,
                "response_write_start",
                "<response>",
                None,
                started,
                None,
            );
            stdout
                .write_all(&encoded)
                .await
                .map_err(|error| error.to_string())?;
            stdout.flush().await.map_err(|error| error.to_string())?;
            log_request(
                sequence,
                "response_flushed",
                "<response>",
                None,
                started,
                None,
            );
        } else {
            log_request(
                sequence,
                "notification_complete",
                "<notification>",
                None,
                started,
                None,
            );
        }
    }
    write_browser_log(&format!(
        "[wework-browser-mcp] lifecycle=stdin_eof pid={}",
        std::process::id()
    ));
    Ok(())
}

pub(crate) async fn handle_request_with_context(
    client: &reqwest::Client,
    request: &Value,
    context: &BrowserMcpRequestContext,
    sequence: u64,
    started: Instant,
) -> Option<Value> {
    let id = request.get("id").cloned();
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match method {
        "notifications/initialized" => None,
        "initialize" => id.map(|id| {
            result_response(
                id,
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "wegent-embedded-browser", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "Wework built-in browser automation (`browser_open_and_inspect`, `browser_inspect`, `browser_batch`, `browser_click`, `browser_fill`, `browser_reload_and_inspect`, `browser_wait_and_inspect`). Discover `wework_browser__*` tools before claiming browser tools are unavailable, and use them to open, interact with, test, verify, or QA-check web URLs (including intranet/CI pages) in Wework."
                }),
            )
        }),
        "tools/list" => id.map(|id| result_response(id, json!({ "tools": tools::tools() }))),
        "ping" => id.map(|id| result_response(id, json!({}))),
        "tools/call" => {
            let id = id?;
            let Some(name) = request.pointer("/params/name").and_then(Value::as_str) else {
                return Some(error_response(id, -32602, "tools/call requires params.name"));
            };
            let arguments = request.pointer("/params/arguments").cloned().unwrap_or_else(|| json!({}));
            Some(result_response(
                id,
                execute_tool(client, name, &arguments, context, sequence, started).await,
            ))
        }
        _ => id.map(|id| error_response(id, -32601, format!("Unknown method: {method}"))),
    }
}

async fn execute_tool(
    client: &reqwest::Client,
    name: &str,
    arguments: &Value,
    context: &BrowserMcpRequestContext,
    sequence: u64,
    started: Instant,
) -> Value {
    if name == "browser_click"
        && arguments["expect"] == "dialog"
        && arguments["accept"] == true
        && arguments["dialogText"].as_str().is_none_or(str::is_empty)
    {
        return text_result(
            "Accepting a dialog requires the exact expected dialogText.",
            true,
        );
    }
    if name == "browser_upload_file"
        && (arguments.get("path").is_some() == arguments.get("paths").is_some()
            || arguments.get("chooserId").is_some() && arguments.get("selector").is_some())
    {
        return text_result(
            "Specify exactly one of path or paths, and at most one of selector or chooserId.",
            true,
        );
    }
    let bridge_payload = match name {
        "browser_history" => json!({"action":"history","options":arguments}),
        "browser_assets" => json!({"action":"assets","options":arguments}),
        "browser_save_assets" => json!({"action":"saveAssets","options":arguments}),
        "browser_export_pdf" => json!({"action":"export","options":arguments}),
        "browser_export_document" => json!({"action":"exportDocument","options":arguments}),
        "browser_export_subtitles" => json!({"action":"exportSubtitles","options":arguments}),
        "browser_clipboard" => json!({"action":"clipboard","options":arguments}),
        "browser_web_tools" => json!({"action":"webTools","options":arguments}),
        "browser_call_web_tool" => json!({"action":"callWebTool","options":arguments}),
        "browser_locate" => json!({"action":"locate","options":arguments}),
        "browser_tabs" => json!({"action":"tabs"}),
        "browser_tab" => json!({"action":"tab"}),
        "browser_new_tab" => {
            json!({"action":"newTab","url":arguments["url"],"options":arguments,"timeoutMs":optional_u64_arg(arguments,"timeoutMs")})
        }
        "browser_select_tab" => json!({"action":"selectTab"}),
        "browser_hide_panel" => json!({"action":"hidePanel"}),
        "browser_handoff" => json!({"action":"handoff"}),
        "browser_close_tab" => json!({"action":"closeTab"}),
        "browser_back" => {
            json!({"action":"back","timeoutMs":optional_u64_arg(arguments,"timeoutMs")})
        }
        "browser_forward" => {
            json!({"action":"forward","timeoutMs":optional_u64_arg(arguments,"timeoutMs")})
        }
        "browser_finish_tabs" => json!({"action":"finishTabs","options":arguments}),
        "browser_console" => json!({"action":"console","options":arguments}),
        "browser_open" | "browser_navigate" => {
            json!({ "action": "open", "url": string_arg(arguments, "url") })
        }
        "browser_reload" => json!({
            "action": "reload",
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs")
        }),
        "browser_inspect" => inspect_payload(arguments),
        "browser_snapshot" => json!({
            "action": "evaluate",
            "expression": "({ title: document.title, url: location.href, text: document.body?.innerText?.slice(0, 12000) || '' })"
        }),
        "browser_evaluate" => {
            let expression = evaluate_expression(arguments);
            if let Some(reason) = evaluate_action_violation(&expression) {
                return text_result(
                    format!(
                        "browser_evaluate only supports read-only diagnostics during normal browser tasks ({reason}). Use browser_fill/browser_click/browser_press_key/browser_open for page actions."
                    ),
                    true,
                );
            }
            json!({
                "action": "evaluate",
                "expression": expression
            })
        }
        "browser_take_screenshot" => json!({ "action": "screenshot", "options":arguments }),
        "browser_capabilities" => json!({ "action": "capabilities" }),
        "browser_native_input_probe" => json!({
            "action": "nativeInputProbe",
            "x": optional_number_arg(arguments, "x"),
            "y": optional_number_arg(arguments, "y"),
            "key": optional_string_arg(arguments, "key"),
            "text": optional_string_arg(arguments, "text"),
            "options": {
                "kind": optional_string_arg(arguments, "kind").unwrap_or_else(|| "unknown".to_owned()),
                "screenshotId": optional_string_arg(arguments, "screenshotId")
            }
        }),
        "browser_ax_probe" => json!({
            "action": "axProbe",
            "options": {
                "mode": optional_string_arg(arguments, "mode").unwrap_or_else(|| "tree".to_owned()),
                "maxNodes": optional_number_arg(arguments, "maxNodes").unwrap_or(1000.0)
            }
        }),
        "browser_present_probe" => json!({ "action": "present" }),
        "browser_click" => action_target_payload("click", arguments),
        "browser_pointer" => {
            json!({"action":"pointer","options":arguments,"timeoutMs":optional_u64_arg(arguments,"timeoutMs")})
        }
        "browser_click_coordinates" => json!({
            "action": "click",
            "x": number_arg(arguments, "x"),
            "y": number_arg(arguments, "y")
        }),
        "browser_type" => action_target_payload("typeText", arguments),
        "browser_fill" => action_target_payload("fill", arguments),
        "browser_open_and_inspect"
        | "browser_reload_and_inspect"
        | "browser_click_and_inspect"
        | "browser_fill_and_inspect"
        | "browser_type_and_inspect"
        | "browser_wait_and_inspect" => {
            return execute_combined_tool(client, name, arguments, context, sequence, started).await
        }
        "browser_batch" => match batch_payload(arguments) {
            Ok(payload) => payload,
            Err(message) => return text_result(message, true),
        },
        "browser_press_key" => action_target_payload("press", arguments),
        "browser_wait_for" => json!({
            "action": "waitFor",
            "text": optional_string_arg(arguments, "text"),
            "selector": optional_string_arg(arguments, "selector"),
            "url": optional_string_arg(arguments, "url"),
            "expression": optional_string_arg(arguments, "fn")
                .or_else(|| optional_string_arg(arguments, "expression"))
                .or_else(|| optional_string_arg(arguments, "function")),
            "timeoutMs": optional_u64_arg(arguments, "timeoutMs"),
            "options": wait_options(arguments, WaitConditionOptions {
                allow_flat_text: true,
                allow_flat_selector: true,
                allow_flat_url: true,
            })
        }),
        "browser_resize" => json!({ "action": "resize", "options": arguments }),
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
        "browser_upload_file" => upload_file_payload(arguments),
        "browser_clear_data" => clear_data_payload(arguments),
        _ => return text_result(format!("Unknown tool: {name}"), true),
    };

    log_request(
        sequence,
        "bridge_call_start",
        "tools/call",
        Some(name),
        started,
        None,
    );
    let bridge_payload = scoped_payload(bridge_payload, arguments, true);
    let result = match call_bridge(client, bridge_payload, context, sequence, name, started).await {
        Ok(value) => {
            let is_error = bridge_value_is_error(name, &value);
            text_result_with_options(
                value,
                is_error,
                optional_bool_arg(arguments, "includeJson").unwrap_or(false),
            )
        }
        Err(error) => {
            log_request(
                sequence,
                "bridge_call_error",
                "tools/call",
                Some(name),
                started,
                Some(&error),
            );
            return text_result(error, true);
        }
    };
    log_request(
        sequence,
        "bridge_call_complete",
        "tools/call",
        Some(name),
        started,
        None,
    );
    result
}

fn scoped_payload(mut payload: Value, arguments: &Value, guard_document: bool) -> Value {
    if let Some(tab_id) = arguments.get("tabId") {
        payload["tabId"] = tab_id.clone();
    }
    if guard_document {
        if let Some(document_id) = arguments.get("documentId") {
            payload["documentId"] = document_id.clone();
        }
    }
    payload
}

async fn execute_combined_tool(
    client: &reqwest::Client,
    name: &str,
    arguments: &Value,
    context: &BrowserMcpRequestContext,
    sequence: u64,
    started: Instant,
) -> Value {
    let combined_started = Instant::now();
    let tool = name.strip_prefix("browser_").unwrap_or(name);
    let mut action = None;
    let mut warnings = Vec::new();
    let mut error = None;

    if let Some(payload) = combined_action_payload(name, arguments) {
        let result = call_bridge(
            client,
            scoped_payload(payload, arguments, true),
            context,
            sequence,
            name,
            started,
        )
        .await;
        match result {
            Ok(value) => {
                collect_warnings(&mut warnings, value.get("warnings"));
                if value.get("ok").and_then(Value::as_bool) == Some(false) {
                    error = value.get("error").cloned();
                }
                action = Some(value);
            }
            Err(message) => {
                log_request(
                    sequence,
                    "bridge_action_error",
                    "tools/call",
                    Some(name),
                    started,
                    Some(&message),
                );
                error = Some(json!({ "code": "bridge_action_failed", "message": message }));
            }
        }
    }

    let is_terminal_stop = |err: Option<&Value>| {
        err.and_then(|value| value.get("code"))
            .and_then(Value::as_str)
            .is_some_and(|code| {
                result_text::approval_error_guidance(Some(code)).is_some()
                    || matches!(code, "stale_tab" | "site_denied" | "user_control")
            })
    };
    let stopped = is_terminal_stop(error.as_ref());
    let (wait, inspect) = if stopped {
        (None, None)
    } else {
        let wait = match call_bridge(
            client,
            scoped_payload(
                wait_payload(name, arguments),
                arguments,
                name == "browser_wait_and_inspect",
            ),
            context,
            sequence,
            name,
            started,
        )
        .await
        {
            Ok(value) => normalize_wait_result(
                arguments,
                &value,
                WaitConditionOptions {
                    allow_flat_text: name == "browser_wait_and_inspect",
                    allow_flat_selector: name == "browser_wait_and_inspect",
                    allow_flat_url: name == "browser_wait_and_inspect",
                },
            ),
            Err(message) => json!({
                "ok": false,
                "reason": "operation_failed",
                "elapsedMs": 0,
                "observed": {},
                "warnings": [],
                "error": { "code": "bridge_wait_failed", "message": message }
            }),
        };
        collect_warnings(&mut warnings, wait.get("warnings"));
        if wait.get("ok").and_then(Value::as_bool) == Some(false) && error.is_none() {
            error = wait.get("error").cloned();
        }

        let inspect = if is_terminal_stop(wait.get("error")) {
            None
        } else {
            match call_bridge(
                client,
                scoped_payload(
                    combined_inspect_payload(arguments),
                    arguments,
                    name == "browser_wait_and_inspect",
                ),
                context,
                sequence,
                name,
                started,
            )
            .await
            {
                Ok(value) => {
                    collect_warnings(&mut warnings, value.get("warnings"));
                    Some(value)
                }
                Err(message) => {
                    if error.is_none() {
                        error =
                            Some(json!({ "code": "bridge_inspect_failed", "message": message }));
                    }
                    None
                }
            }
        };

        (Some(wait), inspect)
    };

    let action_ok = action
        .as_ref()
        .and_then(|value| value.get("ok"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let wait_ok = wait
        .as_ref()
        .and_then(|value| value.get("ok"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ok = action_ok && wait_ok && inspect.is_some() && error.is_none();

    let mut result = Map::new();
    result.insert(
        "kind".to_owned(),
        Value::String("browser.combined".to_owned()),
    );
    result.insert("ok".to_owned(), Value::Bool(ok));
    result.insert("tool".to_owned(), Value::String(tool.to_owned()));
    if let Some(action) = action {
        result.insert("action".to_owned(), action);
    }
    if let Some(wait) = wait {
        result.insert("wait".to_owned(), wait);
    }
    if let Some(inspect) = inspect {
        result.insert("inspect".to_owned(), inspect);
    }
    result.insert(
        "elapsedMs".to_owned(),
        json!(combined_started.elapsed().as_millis()),
    );
    result.insert("warnings".to_owned(), Value::Array(warnings));
    if let Some(error) = error {
        result.insert("error".to_owned(), error);
    }
    text_result_with_options(
        Value::Object(result),
        !ok,
        optional_bool_arg(arguments, "includeJson").unwrap_or(false),
    )
}

async fn call_bridge(
    client: &reqwest::Client,
    mut payload: Value,
    context: &BrowserMcpRequestContext,
    sequence: u64,
    tool: &str,
    started: Instant,
) -> Result<Value, String> {
    if let (Some(label), Some(object)) = (context.label.as_ref(), payload.as_object_mut()) {
        if !label.trim().is_empty() {
            object.insert("label".to_owned(), Value::String(label.clone()));
        }
    }
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            "browserSessionId".to_owned(),
            Value::String(context.browser_session_id.clone()),
        );
    }
    let identity = current_bridge_identity();
    log_request(
        sequence,
        "bridge_http_send_start",
        "tools/call",
        Some(tool),
        started,
        None,
    );
    let first = send_bridge_request(client, &identity, &payload).await;
    let response = match first {
        Ok(response) => response,
        Err(error) if error.refresh_identity => {
            let refreshed = current_bridge_identity();
            if refreshed == identity {
                if error.retry_same_identity {
                    log_request(
                        sequence,
                        "bridge_connect_retry",
                        "tools/call",
                        Some(tool),
                        started,
                        None,
                    );
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    send_bridge_request(client, &identity, &payload)
                        .await
                        .map_err(|retry_error| retry_error.message)?
                } else {
                    return Err(error.message);
                }
            } else if !bridge_payload_is_read_only(&payload) {
                return Err(format!(
                    "{} The browser bridge changed during this action, so it was not replayed automatically; inspect the current page before retrying.",
                    error.message
                ));
            } else {
                log_request(
                    sequence,
                    "bridge_identity_refreshed",
                    "tools/call",
                    Some(tool),
                    started,
                    None,
                );
                send_bridge_request(client, &refreshed, &payload)
                    .await
                    .map_err(|retry_error| retry_error.message)?
            }
        }
        Err(error) => return Err(error.message),
    };
    log_request(
        sequence,
        "bridge_http_headers_received",
        "tools/call",
        Some(tool),
        started,
        Some(&format!("status={}", response.status())),
    );
    if !response.status().is_success() {
        return Err(format!(
            "Embedded browser bridge returned HTTP {}",
            response.status()
        ));
    }
    let body: Value = response.json().await.map_err(|error| error.to_string())?;
    log_request(
        sequence,
        "bridge_http_body_decoded",
        "tools/call",
        Some(tool),
        started,
        None,
    );
    if body.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Embedded browser tool failed")
            .to_owned());
    }
    Ok(body
        .get("data")
        .cloned()
        .unwrap_or_else(|| json!({ "ok": true })))
}

struct BridgeRequestError {
    message: String,
    refresh_identity: bool,
    /// True when the request never reached the bridge (connect error), so
    /// replaying it against the same bridge identity cannot double-apply an
    /// action.
    retry_same_identity: bool,
}

async fn send_bridge_request(
    client: &reqwest::Client,
    identity: &BridgeIdentity,
    payload: &Value,
) -> Result<reqwest::Response, BridgeRequestError> {
    let mut request = client
        .post(format!(
            "{}/browser",
            identity.base_url.trim_end_matches('/')
        ))
        .json(payload)
        .timeout(bridge_request_timeout(payload));
    if let Some(token) = identity.token.as_deref() {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|error| {
        let message = format!(
            "Embedded browser bridge is unavailable at {}: {error:#}. The Wework built-in browser panel may be closed or restarting; ask the user to open the browser panel, then retry.",
            identity.base_url
        );
        let retry_same_identity = error.is_connect();
        // Reqwest's Display omits the transport cause. Drop the request URL
        // before recording Debug; never include authorization headers or body.
        write_browser_log(&format!(
            "[wework-browser-mcp] transport=request_failed connect={} timeout={} error={:?}",
            retry_same_identity,
            error.is_timeout(),
            error.without_url(),
        ));
        BridgeRequestError {
            message,
            refresh_identity: true,
            retry_same_identity,
        }
    })?;
    if !response.status().is_success() {
        let status = response.status();
        return Err(BridgeRequestError {
            message: format!("Embedded browser bridge returned HTTP {status}"),
            refresh_identity: status == reqwest::StatusCode::UNAUTHORIZED
                || status == reqwest::StatusCode::FORBIDDEN,
            retry_same_identity: false,
        });
    }
    Ok(response)
}

fn bridge_request_timeout(payload: &Value) -> Duration {
    // Reading a document can require origin approval, independently of replay safety.
    let approval_seconds = if matches!(
        payload.get("action").and_then(Value::as_str),
        Some("status" | "tabs" | "capabilities" | "nativeInputProbe" | "hidePanel" | "finishTabs")
    ) {
        0
    } else {
        BROWSER_APPROVAL_TIMEOUT_SECONDS
    };
    Duration::from_secs(BRIDGE_REQUEST_TIMEOUT_SECONDS + approval_seconds)
}

fn bridge_payload_is_read_only(payload: &Value) -> bool {
    matches!(
        payload.get("action").and_then(Value::as_str),
        Some(
            "status"
                | "locate"
                | "assets"
                | "tabs"
                | "tab"
                | "console"
                | "pageState"
                | "capabilities"
                | "inspect"
                | "resolveRef"
                | "evaluate"
                | "waitFor"
                | "screenshot"
                | "nativeInputProbe"
                | "axProbe"
                | "present"
        )
    )
}

fn bridge_url() -> String {
    current_bridge_identity().base_url
}

fn browser_label() -> Option<String> {
    env::var(BROWSER_LABEL_ENV)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn browser_session_id() -> String {
    BROWSER_SESSION_ID
        .get_or_init(|| {
            env::var(BROWSER_SESSION_ID_ENV)
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| format!("browser-session-{}", std::process::id()))
        })
        .clone()
}

fn request_method(request: &Value) -> &str {
    request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("<missing>")
}

fn request_tool(request: &Value) -> Option<&str> {
    request.pointer("/params/name").and_then(Value::as_str)
}

fn log_request(
    sequence: u64,
    stage: &str,
    method: &str,
    tool: Option<&str>,
    started: Instant,
    error: Option<&str>,
) {
    let tool = tool.unwrap_or("-");
    let elapsed_ms = started.elapsed().as_millis();
    if let Some(error) = error {
        write_browser_log(&format!(
            "[wework-browser-mcp] pid={} request={sequence} stage={stage} method={method} tool={tool} elapsed_ms={elapsed_ms} error={error}",
            std::process::id()
        ));
    } else {
        write_browser_log(&format!(
            "[wework-browser-mcp] pid={} request={sequence} stage={stage} method={method} tool={tool} elapsed_ms={elapsed_ms}",
            std::process::id()
        ));
    }
}

fn write_browser_log(message: &str) {
    eprintln!("{message}");
    let path = browser_log_path();
    let result = (|| -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        writeln!(file, "{timestamp} {message}")?;
        file.flush()
    })();
    if let Err(error) = result {
        if !LOG_WRITE_ERROR_REPORTED.swap(true, Ordering::Relaxed) {
            eprintln!(
                "[wework-browser-mcp] lifecycle=file_log_error pid={} path={} error={error}",
                std::process::id(),
                path.display()
            );
        }
    }
}

fn browser_log_path() -> PathBuf {
    non_empty_env("WEGENT_EXECUTOR_LOG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::config::paths::executor_home().join("logs"))
        .join(BROWSER_MCP_LOG_FILE)
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn result_response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error_response(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn bridge_value_is_error(tool: &str, value: &Value) -> bool {
    if tool == "browser_native_input_probe"
        && value.pointer("/error/code").and_then(Value::as_str) == Some("requires_trusted_input")
    {
        return false;
    }
    if value
        .pointer("/error/code")
        .and_then(Value::as_str)
        .is_some()
    {
        return value["ok"] == false;
    }
    // A diagnostic expression can legitimately evaluate to an object containing ok:false.
    tool != "browser_evaluate" && value["ok"] == false
}

#[cfg(test)]
mod tests;
