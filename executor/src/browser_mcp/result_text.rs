use serde_json::{json, Value};

pub(crate) fn text_result(data: impl Into<Value>, is_error: bool) -> Value {
    text_result_with_options(data, is_error, false)
}

pub(crate) fn text_result_with_options(
    data: impl Into<Value>,
    is_error: bool,
    include_json: bool,
) -> Value {
    let data = data.into();
    let text = batch_text_result_with_options(&data, include_json)
        .or_else(|| combined_text_result_with_options(&data, include_json))
        .or_else(|| inspect_text_result_with_options(&data, include_json))
        .or_else(|| action_text_result_with_options(&data, include_json))
        .unwrap_or_else(|| {
            data.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| serde_json::to_string_pretty(&data).unwrap_or_default())
        });
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

fn batch_text_result_with_options(data: &Value, include_json: bool) -> Option<String> {
    if data.get("kind").and_then(Value::as_str) != Some("browser.batch") {
        return None;
    }
    let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let completed = data
        .get("completedSteps")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = data.get("totalSteps").and_then(Value::as_u64).unwrap_or(0);
    let mut sections = vec![format!("Batch: ok={ok} completed={completed}/{total}")];
    if let Some(steps) = data.get("steps").and_then(Value::as_array) {
        let summary_lines = steps
            .iter()
            .map(|step| {
                let index = step.get("index").and_then(Value::as_u64).unwrap_or(0);
                let action = step
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let step_ok = step.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let outcome = step
                    .pointer("/result/outcome")
                    .and_then(Value::as_str)
                    .map(|value| format!(" outcome={value}"))
                    .unwrap_or_default();
                format!("Step {index}: {action} ok={step_ok}{outcome}")
            })
            .collect::<Vec<_>>();
        if !summary_lines.is_empty() {
            sections.push(summary_lines.join("\n"));
        }
    }
    let control_guidance = control_guidance(data.pointer("/error/code").and_then(Value::as_str));
    if let Some(error) = data.get("error") {
        sections.push(format!(
            "Error: {}",
            serde_json::to_string(error).unwrap_or_default()
        ));
        if let Some(guidance) = control_guidance {
            sections.push(guidance.to_owned());
        }
    }
    let inspect_text = data
        .pointer("/inspect/inspectText")
        .and_then(Value::as_str)
        .or_else(|| {
            data.get("steps")
                .and_then(Value::as_array)
                .and_then(|steps| steps.last())
                .filter(|step| {
                    step.get("action").and_then(Value::as_str) == Some("inspect")
                        && step.get("ok").and_then(Value::as_bool) == Some(true)
                })
                .and_then(|step| {
                    step.pointer("/result/inspectText")
                        .and_then(Value::as_str)
                        .filter(|text| !text.trim().is_empty())
                })
        });
    if let Some(inspect_text) = inspect_text.filter(|text| !text.trim().is_empty()) {
        let mut section = format!("Inspect:\n{inspect_text}");
        if control_guidance.is_none() {
            section.push_str("\n\n");
            section.push_str(login_wall_hint(inspect_text).unwrap_or_else(action_guidance_text));
        }
        sections.push(section);
    }
    if include_json {
        sections.push(format!(
            "JSON:\n{}",
            serde_json::to_string_pretty(data).unwrap_or_default()
        ));
    } else {
        sections.push(format!(
            "Metadata: {}",
            serde_json::to_string(&json!({
                "kind": "browser.batch",
                "ok": ok,
                "completedSteps": completed,
                "totalSteps": total,
                "elapsedMs": data.get("elapsedMs"),
            }))
            .unwrap_or_default()
        ));
    }
    Some(sections.join("\n\n"))
}

pub(super) fn combined_result(mut data: Value, include_json: bool) -> Value {
    // A normal inspect snapshot has no ok field. Preserve the action receipt
    // even when a later observation fails or the tab changes.
    let failed = ["action", "wait", "inspect"].into_iter().find(|stage| {
        data[*stage]["ok"] == false || (*stage != "action" && data.get(*stage).is_none())
    });
    if let Some(stage) = failed {
        data["failedStage"] = json!(stage);
        data["error"] = data[stage]
            .get("error")
            .filter(|error| !error.is_null())
            .cloned()
            .unwrap_or_else(|| json!({"code":format!("{stage}_failed")}));
    }
    data["ok"] = json!(failed.is_none());
    text_result_with_options(data, failed.is_some(), include_json)
}

fn combined_text_result_with_options(data: &Value, include_json: bool) -> Option<String> {
    if data.get("kind").and_then(Value::as_str) != Some("browser.combined") {
        return None;
    }
    let tool = data
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("combined");
    let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let mut sections = vec![format!("Combined: {tool} ok={ok}")];
    if let Some(action) = data.get("action") {
        let action_name = action
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("action");
        let action_ok = action["ok"] != false;
        sections.push(format!("Action: {action_name} ok={action_ok}"));
        if action_ok && !ok {
            sections.push(
                "The action was dispatched. Do not repeat it because a later observation failed."
                    .to_owned(),
            );
        }
        if let Some(outcome) = action.get("outcome").and_then(Value::as_str) {
            sections.push(format!("Action outcome: {outcome}"));
        }
        if let Some(effect) = action.get("effect") {
            sections.push(format!(
                "Effect: {}",
                serde_json::to_string(effect).unwrap_or_default()
            ));
        }
    }
    if let Some(wait) = data.get("wait") {
        let reason = wait
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let wait_ok = wait.get("ok").and_then(Value::as_bool).unwrap_or(false);
        sections.push(format!("Wait: {reason} ok={wait_ok}"));
    }
    if let Some(stage) = data["failedStage"].as_str() {
        sections.push(format!("Failed stage: {stage}"));
    }
    let control_guidance = ["inspect", "wait", "action"]
        .into_iter()
        .find_map(|stage| {
            control_guidance(data[stage].pointer("/error/code").and_then(Value::as_str))
        })
        .or_else(|| control_guidance(data.pointer("/error/code").and_then(Value::as_str)));
    if let Some(error) = data.get("error") {
        sections.push(format!(
            "Error: {}",
            serde_json::to_string(error).unwrap_or_default()
        ));
    }
    if let Some(guidance) = control_guidance {
        sections.push(guidance.to_owned());
    }
    if let Some(inspect_text) = data
        .pointer("/inspect/inspectText")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        let mut section = format!("Inspect:\n{inspect_text}");
        if control_guidance.is_none() {
            section.push_str("\n\n");
            section.push_str(login_wall_hint(inspect_text).unwrap_or_else(action_guidance_text));
        }
        sections.push(section);
    }
    if include_json {
        sections.push(format!(
            "JSON:\n{}",
            serde_json::to_string_pretty(data).unwrap_or_default()
        ));
    } else {
        sections.push(format!(
            "Metadata: {}",
            serde_json::to_string(&json!({
                "kind": "browser.combined",
                "ok": ok,
                "tool": tool,
                "elapsedMs": data.get("elapsedMs"),
                "warningCount": data
                    .get("warnings")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0),
            }))
            .unwrap_or_default()
        ));
    }
    Some(sections.join("\n\n"))
}

pub(crate) fn inspect_text_result_with_options(data: &Value, include_json: bool) -> Option<String> {
    if data.get("kind").and_then(Value::as_str) != Some("browser.inspect") {
        return None;
    }
    let inspect_text = data.get("inspectText").and_then(Value::as_str)?;
    let suffix = if include_json {
        format!(
            "JSON:\n{}",
            serde_json::to_string_pretty(data).unwrap_or_default()
        )
    } else {
        format!(
            "Metadata: {}",
            serde_json::to_string(&json!({
                "kind": "browser.inspect",
                "inspectId": data.get("inspectId"),
                "partial": data.get("partial"),
                "truncated": data.get("truncated"),
                "stats": data.get("stats"),
            }))
            .unwrap_or_default()
        )
    };
    let mut sections = vec![inspect_text.to_owned()];
    sections.push(
        login_wall_hint(inspect_text)
            .unwrap_or_else(action_guidance_text)
            .to_owned(),
    );
    sections.push(suffix);
    Some(sections.join("\n\n"))
}

#[cfg(test)]
pub(crate) fn action_text_result(data: &Value) -> Option<String> {
    action_text_result_with_options(data, false)
}

fn action_text_result_with_options(data: &Value, include_json: bool) -> Option<String> {
    let action = data.get("action").and_then(Value::as_str)?;
    let ok = data.get("ok").and_then(Value::as_bool)?;
    let outcome = data.get("outcome").and_then(Value::as_str);
    let mut summary = json!({
        "success": ok,
        "action": action,
    });
    if let (Some(outcome), Some(summary)) = (outcome, summary.as_object_mut()) {
        summary.insert("outcome".to_owned(), Value::String(outcome.to_owned()));
    }
    let mut sections = vec![serde_json::to_string(&summary).unwrap_or_default()];
    if let Some(error) = data.get("error") {
        sections.push(format!(
            "Error: {}",
            serde_json::to_string(error).unwrap_or_default()
        ));
    }
    let error_code = data.pointer("/error/code").and_then(Value::as_str);
    let next = if ok && matches!(action, "fill" | "type" | "typeText") {
        "Next: Continue any remaining requested action and reuse known targets without another inspect."
    } else if ok && action == "click" && outcome == Some("dispatched_unverified") {
        "Next: The click event was dispatched, but no immediate effect was observed. Call browser_wait_and_inspect for an expected condition or inspect once before treating the click as complete."
    } else if ok && action == "click" {
        "Next: The click succeeded. Continue any remaining user-requested actions. If none remain and the task needs final-page understanding, call browser_inspect once, summarize that page, and stop."
    } else if !ok {
        control_guidance(error_code).unwrap_or(
            "Recovery: Call browser_inspect and retry this same direct action once with a fresh index/ref/selector. Do not reopen an already available page.",
        )
    } else {
        "Next action: Continue any remaining requested browser actions."
    };
    sections.push(next.to_owned());
    if include_json {
        sections.push(format!(
            "JSON:\n{}",
            serde_json::to_string_pretty(data).unwrap_or_default()
        ));
    }
    Some(sections.join("\n\n"))
}

pub(super) fn control_guidance(error_code: Option<&str>) -> Option<&'static str> {
    match error_code {
        Some("stale_tab") => Some(
            "Call browser_tabs to confirm the intended tab and its current documentId before inspecting again. Never substitute another tab.",
        ),
        Some("site_denied") => Some(
            "The site is blocked. Stop browser actions and report the access restriction.",
        ),
        Some("approval_expired") => Some(
            "Next: This sensitive browser action timed out waiting for per-action user confirmation. Report that the action was not executed. Do not retry automatically; wait for the user to request a new attempt and follow the native approval flow.",
        ),
        Some("approval_rejected" | "approval_cancelled") => Some(
            "Next: Approval was rejected or cancelled. Report that the action was not approved and wait for the user's instruction. Do not retry automatically.",
        ),
        Some("approval_required") => Some(
            "Next: This action requires native user confirmation. Wait for the approval result before continuing.",
        ),
        Some("approval_target_changed") => Some(
            "Next: The approved browser document or target changed. The action was stopped. Report the failure and inspect the current target before any newly authorized attempt.",
        ),
        Some("user_control") => Some(
            "Next: The user is currently controlling the built-in browser. Pause browser actions and wait for the user to return control.",
        ),
        _ => None,
    }
}

fn action_guidance_text() -> &'static str {
    "Action guidance: Continue the user's requested actions, reuse known targets, and avoid redundant inspections. Inspect again only after a page change, an unknown/stale target, or when a final-page summary is needed."
}

const LOGIN_WALL_URL_MARKERS: &[&str] = &["login", "signin", "sign-in", "passport.", "/sso/"];

fn inspect_page_url(inspect_text: &str) -> Option<&str> {
    inspect_text
        .lines()
        .find_map(|line| line.trim().strip_prefix("URL: "))
        .map(str::trim)
        .filter(|url| !url.is_empty())
}

fn login_wall_hint(inspect_text: &str) -> Option<&'static str> {
    let url = inspect_page_url(inspect_text)?.to_ascii_lowercase();
    if LOGIN_WALL_URL_MARKERS
        .iter()
        .any(|marker| url.contains(marker))
    {
        return Some(
            "Auth warning: the current page looks like a login or sign-in page. Read the current \
             Wework browser skill's sign-in rules before taking further actions, and follow existing \
             browser permissions and sensitive-action approvals. When those rules require user \
             verification, ask the user to complete sign-in in the Wework built-in browser panel \
             and wait for their confirmation. Continue authenticated work only after sign-in succeeds.",
        );
    }
    None
}
