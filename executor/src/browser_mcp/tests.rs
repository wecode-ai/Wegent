use std::time::Instant;

use serde_json::{json, Value};

use super::payload::{
    batch_payload, evaluate_action_violation, normalize_wait_result, wait_payload,
};
use super::result_text::{action_text_result, text_result};
use super::tools::tools;
use super::{bridge_payload_is_read_only, execute_tool, BrowserMcpRequestContext};

#[test]
fn reserves_approval_time_for_site_reads_and_mutations_but_not_local_metadata() {
    for action in ["status", "tabs", "capabilities", "nativeInputProbe"] {
        assert_eq!(
            super::bridge_request_timeout(&json!({ "action": action })).as_secs(),
            45
        );
    }
    for action in [
        "inspect",
        "fill",
        "assets",
        "console",
        "locate",
        "history",
        "exportDocument",
        "exportSubtitles",
    ] {
        assert_eq!(
            super::bridge_request_timeout(&json!({ "action": action })).as_secs(),
            105
        );
    }
    for action in ["export", "exportDocument", "exportSubtitles"] {
        assert!(!super::bridge_payload_is_read_only(
            &json!({ "action": action })
        ));
    }
    assert_eq!(super::BROWSER_TOOL_TIMEOUT_SECONDS, 120);
}

#[test]
fn unverified_click_result_requires_follow_up_observation() {
    let text = action_text_result(&json!({
        "ok": true,
        "action": "click",
        "outcome": "dispatched_unverified",
        "effectObserved": false,
        "effect": {}
    }))
    .unwrap();

    assert!(text.contains("dispatched_unverified"));
    assert!(text.contains("browser_wait_and_inspect"));
    assert!(!text.contains("The click succeeded"));
}

#[test]
fn evaluate_rejects_page_action_expressions_but_allows_diagnostics() {
    assert_eq!(
        evaluate_action_violation("document.querySelector('#kw').value = '微博'"),
        Some("input value assignment")
    );
    assert_eq!(
        evaluate_action_violation("document.querySelector('#su').click()"),
        Some("click invocation")
    );
    assert_eq!(
        evaluate_action_violation("document.querySelector('form').requestSubmit()"),
        Some("form submission")
    );
    assert_eq!(
        evaluate_action_violation("({ title: document.title, url: location.href })"),
        None
    );
}

#[test]
fn bridge_reconnect_replays_only_observation_requests() {
    assert!(bridge_payload_is_read_only(&json!({ "action": "inspect" })));
    assert!(bridge_payload_is_read_only(&json!({ "action": "waitFor" })));
    assert!(!bridge_payload_is_read_only(&json!({ "action": "click" })));
    assert!(!bridge_payload_is_read_only(&json!({ "action": "fill" })));
    assert!(!bridge_payload_is_read_only(&json!({ "action": "open" })));
    assert!(!bridge_payload_is_read_only(&json!({ "action": "reload" })));
    assert!(super::bridge_value_is_error(
        "browser_reload",
        &json!({ "ok": false })
    ));
}

#[tokio::test]
async fn evaluate_tool_rejects_click_without_calling_bridge() {
    let result = execute_tool(
        &reqwest::Client::new(),
        "browser_evaluate",
        &json!({ "expression": "document.querySelector('#su').click()", "timeoutMs":5000 }),
        &BrowserMcpRequestContext::new(None, "browser-test-session".to_owned()),
        1,
        Instant::now(),
    )
    .await;

    assert_eq!(result["isError"], true);
    assert!(result
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap()
        .contains("Use browser_fill/browser_click"));
}

#[test]
fn open_and_inspect_waits_for_page_stability_across_redirects() {
    let payload = wait_payload(
        "browser_open_and_inspect",
        &json!({
            "url": "http://example.com/start"
        }),
    );

    assert!(payload.get("url").is_none());
    assert_eq!(payload["options"]["condition"]["waitUntil"], "pageStable");
    assert!(payload.get("expression").is_some());

    let explicit = wait_payload(
        "browser_open_and_inspect",
        &json!({
            "url": "http://example.com/start",
            "condition": { "urlIncludes": "/dashboard" }
        }),
    );
    assert_eq!(explicit["url"], "/dashboard");

    // Shorthand condition.text / selector / url aliases must map to canonical wait checks.
    let reload_text = wait_payload(
        "browser_reload_and_inspect",
        &json!({
            "condition": { "text": "图片已生成" }
        }),
    );
    assert_eq!(reload_text["text"], "图片已生成");
    assert_eq!(
        reload_text["options"]["condition"]["textVisible"],
        "图片已生成"
    );
    assert!(reload_text["options"]["condition"].get("text").is_none());
    assert!(reload_text.get("expression").is_none());
    let wait_summary = normalize_wait_result(
        "browser_reload_and_inspect",
        &json!({ "condition": { "text": "图片已生成" } }),
        &json!({ "ok": true, "elapsedMs": 120 }),
    );
    assert_eq!(wait_summary["reason"], "text_visible");

    let wait_selector = wait_payload(
        "browser_wait_and_inspect",
        &json!({
            "condition": { "selector": "#done", "url": "/result" }
        }),
    );
    assert_eq!(wait_selector["selector"], "#done");
    assert_eq!(wait_selector["url"], "/result");
    assert_eq!(
        wait_selector["options"]["condition"]["selectorAttached"],
        "#done"
    );
    assert_eq!(
        wait_selector["options"]["condition"]["urlIncludes"],
        "/result"
    );

    let wait = json!({"condition":{
        "selector":"#loading", "fn":"document.readyState === 'complete'",
        "revisionChanged":{"viewport":true}, "domStable":{"quietMs":200},
        "inputValueChanged":{"ref":"r1"}, "elementGone":{"selector":".spinner"}
    }});
    let mut step = wait.clone();
    step["action"] = json!("waitFor");
    let batch = batch_payload(&json!({"steps":[step]})).unwrap();
    assert_eq!(batch["steps"][0], wait_payload("browser_wait_for", &wait));
    assert_eq!(
        batch["steps"][0],
        wait_payload("browser_wait_and_inspect", &wait)
    );
    assert_eq!(
        batch["steps"][0]["options"]["condition"]["elementGone"]["selector"],
        ".spinner"
    );

    for (arguments, field) in [
        (
            json!({"condition":{"selectorVisble":"#done"}}),
            "selectorVisble",
        ),
        (json!({"waitUntil":"networkidle"}), "pageStable"),
        (
            json!({"inspectOptions":{"maxNodes":"100"}}),
            "inspectOptions.maxNodes",
        ),
    ] {
        let error = super::tools::validate("browser_click_and_inspect", &arguments)
            .expect_err("invalid observations must not dispatch the preceding click");
        assert!(error.contains(field), "{error}");
    }
}

#[test]
fn browser_tools_declare_conservative_read_only_and_destructive_annotations() {
    let tools = super::tools::tools();
    assert!(!tools.is_empty());
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        let annotations = tool["annotations"].as_object().expect(name);
        let expected_read_only = matches!(
            name,
            "browser_inspect"
                | "browser_snapshot"
                | "browser_tabs"
                | "browser_history"
                | "browser_assets"
                | "browser_web_tools"
                | "browser_locate"
                | "browser_tab"
                | "browser_console"
                | "browser_capabilities"
                | "browser_native_input_probe"
                | "browser_ax_probe"
                | "browser_present_probe"
        );
        assert_eq!(annotations["readOnlyHint"], expected_read_only, "{name}");
        assert_eq!(
            annotations["destructiveHint"],
            matches!(
                name,
                "browser_clear_data" | "browser_close_tab" | "browser_finish_tabs"
            ),
            "{name}"
        );
        assert!(annotations["openWorldHint"].is_boolean(), "{name}");
    }
}

#[test]
fn login_page_results_follow_the_browser_skill_sign_in_rules() {
    let inspect_text = "Page: Sign in\nURL: https://example.test/login";
    for data in [
        json!({ "kind": "browser.inspect", "inspectText": inspect_text }),
        json!({ "kind": "browser.combined", "ok": true, "inspect": { "inspectText": inspect_text } }),
        json!({ "kind": "browser.batch", "ok": true, "inspect": { "inspectText": inspect_text } }),
    ] {
        let result = text_result(data, false);
        let text = result
            .pointer("/content/0/text")
            .and_then(Value::as_str)
            .unwrap();
        assert!(text.contains("Auth warning:"));
        assert!(text.contains("Wework browser skill's sign-in rules"));
        assert!(text.contains("browser permissions and sensitive-action approvals"));
        assert!(text.contains("wait for their confirmation"));
        assert!(text.contains("Continue authenticated work only after sign-in succeeds"));
        assert!(!text.contains("Action guidance: Continue"));
    }

    let result = text_result(
        json!({ "kind": "browser.inspect", "inspectText": "Page: Dashboard\nURL: https://example.test/dashboard" }),
        false,
    );
    let text = result
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(!text.contains("Auth warning:"));
    assert!(text.contains("Action guidance: Continue"));
}

#[test]
fn approval_error_results_do_not_advise_blind_retries() {
    let expired = text_result(
        json!({
            "action": "fill",
            "ok": false,
            "error": { "code": "approval_expired", "message": "Browser action approval was expired." }
        }),
        false,
    );
    let expired_text = expired
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(expired_text.contains("timed out waiting for per-action user confirmation"));
    assert!(expired_text.contains("follow the native approval flow"));
    assert!(expired_text.contains("Do not retry automatically"));
    assert!(!expired_text.contains("Recovery: Call browser_inspect"));

    let rejected_batch = text_result(
        json!({
            "kind": "browser.batch",
            "ok": false,
            "completedSteps": 1,
            "totalSteps": 2,
            "steps": [],
            "error": { "code": "approval_rejected", "message": "Browser action approval was rejected." }
        }),
        false,
    );
    let rejected_text = rejected_batch
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(rejected_text.contains("Approval was rejected or cancelled"));
    assert!(rejected_text.contains("Do not retry automatically"));
}

#[test]
fn combined_failure_retains_dispatched_action_and_identifies_failed_observation() {
    let mut data = json!({
        "kind":"browser.combined", "tool":"click_and_inspect",
        "action":{"action":"click", "ok":true, "outcome":"dispatched_unverified"},
        "wait":{"ok":true},
        "inspect":{"ok":false, "error":{"code":"stale_tab"}}
    });
    let failure = super::result_text::combined_result(data.clone(), false);
    assert_eq!(failure["isError"], true);
    let text = failure["content"][0]["text"].as_str().unwrap();
    for detail in [
        "dispatched_unverified",
        "Do not repeat",
        "Failed stage: inspect",
        "stale_tab",
        "browser_tabs",
    ] {
        assert!(text.contains(detail), "{text}");
    }
    data["inspect"] = json!({"kind":"browser.inspect","inspectText":"Page: Done"});
    assert_eq!(
        super::result_text::combined_result(data, false)["isError"],
        false
    );
}

#[test]
fn batch_payload_maps_steps_and_formats_summary_with_inspect() {
    let payload = batch_payload(&json!({
        "steps": [
            { "action": "fill", "index": 2, "text": "Wegent" },
            { "action": "click", "index": 3 },
            { "action": "waitFor", "text": "Done" }
        ],
        "inspectAfter": true
    }))
    .unwrap();

    assert_eq!(payload["action"], "batch");
    assert_eq!(payload["inspectAfter"], true);
    assert_eq!(payload["steps"].as_array().unwrap().len(), 3);
    assert_eq!(payload["steps"][0]["action"], "fill");
    assert_eq!(payload["steps"][1]["action"], "click");
    assert_eq!(payload["steps"][2]["action"], "waitFor");
    assert_eq!(payload["timeoutMs"], 30_000);
    assert!(!bridge_payload_is_read_only(&payload));

    let clamped = batch_payload(&json!({
        "steps": [
            { "action": "press", "key": "Enter" },
            { "action": "waitFor", "fn": "document.title === 'Done'", "timeoutMs": 2000 }
        ],
        "inspectAfter": true,
        "inspectOptions": { "interactiveOnly": true, "maxNodes": 50 },
        "includeJson": true,
        "timeoutMs": 999_999
    }))
    .unwrap();
    assert_eq!(clamped["timeoutMs"], 40_000);
    assert_eq!(clamped["steps"][1]["action"], "waitFor");
    assert_eq!(
        clamped["steps"][1]["expression"],
        "document.title === 'Done'"
    );
    assert_eq!(clamped["inspectOptions"]["includeTextPreview"], true);

    assert!(batch_payload(&json!({ "steps": [] })).is_err());
    assert!(batch_payload(&json!({
        "steps": vec![json!({ "action": "press", "key": "Tab" }); 11]
    }))
    .is_err());

    let rendered = text_result(
        json!({
            "kind": "browser.batch",
            "ok": true,
            "completedSteps": 2,
            "totalSteps": 2,
            "elapsedMs": 85,
            "steps": [
                { "index": 0, "action": "fill", "ok": true, "result": { "outcome": "effect_observed" } },
                { "index": 1, "action": "click", "ok": true, "result": { "outcome": "effect_observed" } }
            ],
            "inspect": { "inspectText": "Page: Result\nURL: https://example.test/done" }
        }),
        false,
    );
    let text = rendered
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(text.contains("Batch: ok=true completed=2/2"));
    assert!(text.contains("Step 0: fill ok=true outcome=effect_observed"));
    assert!(text.contains("Page: Result"));

    // Do not surface a stale inspect snapshot when later actions mutated the page.
    let stale_rendered = text_result(
        json!({
            "ok": true,
            "kind": "browser.batch",
            "completedSteps": 2,
            "totalSteps": 2,
            "steps": [
                {
                    "index": 0,
                    "action": "inspect",
                    "ok": true,
                    "result": { "inspectText": "Page: Before Click" }
                },
                {
                    "index": 1,
                    "action": "click",
                    "ok": true,
                    "result": { "outcome": "effect_observed" }
                }
            ]
        }),
        false,
    );
    let stale_text = stale_rendered
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(!stale_text.contains("Inspect:\n"));
    assert!(!stale_text.contains("Page: Before Click"));

    // Surface inspect text when the final completed step itself is a successful inspect.
    let final_inspect_rendered = text_result(
        json!({
            "ok": true,
            "kind": "browser.batch",
            "completedSteps": 2,
            "totalSteps": 2,
            "steps": [
                {
                    "index": 0,
                    "action": "click",
                    "ok": true,
                    "result": { "outcome": "effect_observed" }
                },
                {
                    "index": 1,
                    "action": "inspect",
                    "ok": true,
                    "result": { "inspectText": "Page: After Click" }
                }
            ]
        }),
        false,
    );
    let final_inspect_text = final_inspect_rendered
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap();
    assert!(final_inspect_text.contains("Inspect:\nPage: After Click"));
}

#[test]
fn semantic_targets_and_batch_settle_options_are_mapped_and_exposed() {
    let payload = batch_payload(&json!({
        "autoSettle": false,
        "settleMs": 600,
        "inspectAfter": true,
        "steps": [
            {
                "action": "click",
                "role": "menuitemcheckbox",
                "name": "English",
                "exact": true,
                "waitForTargetMs": 900
            },
            {
                "action": "fill",
                "role": "textbox",
                "name": "Search",
                "text": "hello"
            },
            {
                "action": "reload",
                "timeoutMs": 4000
            }
        ]
    }))
    .expect("semantic batch payload should build");
    assert_eq!(payload["autoSettle"], false);
    assert_eq!(payload["settleMs"], 600);
    assert_eq!(payload["steps"][0]["role"], "menuitemcheckbox");
    assert_eq!(payload["steps"][0]["name"], "English");
    assert_eq!(payload["steps"][0]["exact"], true);
    assert_eq!(payload["steps"][0]["waitForTargetMs"], 900);
    assert_eq!(payload["steps"][1]["role"], "textbox");
    assert_eq!(payload["steps"][1]["name"], "Search");
    assert_eq!(payload["steps"][1]["text"], "hello");
    assert_eq!(payload["steps"][2]["action"], "reload");
    assert_eq!(payload["steps"][2]["timeoutMs"], 4000);

    let all_tools = tools();
    assert!(all_tools
        .iter()
        .any(|entry| entry["name"] == "browser_reload"));
    assert!(all_tools
        .iter()
        .any(|entry| entry["name"] == "browser_reload_and_inspect"));
    let click_tool = all_tools
        .iter()
        .find(|entry| entry["name"] == "browser_click")
        .expect("browser_click schema");
    assert!(click_tool.pointer("/inputSchema/properties/role").is_some());
    assert!(click_tool.pointer("/inputSchema/properties/name").is_some());
    assert!(click_tool
        .pointer("/inputSchema/properties/exact")
        .is_some());

    let batch_tool = all_tools
        .iter()
        .find(|entry| entry["name"] == "browser_batch")
        .expect("browser_batch schema");
    assert!(batch_tool
        .pointer("/inputSchema/properties/autoSettle")
        .is_some());
    assert!(batch_tool
        .pointer("/inputSchema/properties/settleMs")
        .is_some());
    assert!(batch_tool
        .pointer("/inputSchema/properties/steps/items/properties/role")
        .is_some());
    assert!(batch_tool
        .pointer("/inputSchema/properties/steps/items/properties/name")
        .is_some());
    assert!(batch_tool
        .pointer("/inputSchema/properties/steps/items/properties/waitForTargetMs")
        .is_some());

    let missing_y = batch_payload(&json!({
        "steps": [
            { "action": "clickCoordinates", "x": 120 }
        ]
    }))
    .expect_err("clickCoordinates without y must be rejected");
    assert!(missing_y.contains("clickCoordinates"));

    for (step, field) in [
        (
            json!({"action":"setChecked", "selector":"#consent"}),
            "checked",
        ),
        (json!({"action":"setChecked","checked":"false"}), "checked"),
        (json!({"action":"fill","index":0}), "text"),
        (json!({"action":"waitFor","ref":"r1"}), "ref"),
        (
            json!({"action":"waitFor","condition":{"waitUntil":"networkidle"}}),
            "condition.waitUntil",
        ),
    ] {
        let error = batch_payload(&json!({"steps":[{"action":"click","index":1}, step]}))
            .expect_err("invalid later steps must prevent dispatch of the whole batch");
        assert!(error.contains(&format!("steps[1].{field}")), "{error}");
    }
    let explicit = batch_payload(&json!({"steps":[
        {"action":"setChecked","checked":false},
        {"action":"fill","text":""},
        {"action":"typeText","value":"example"}
    ]}))
    .unwrap();
    assert_eq!(explicit["steps"][0]["options"]["checked"], false);
    assert_eq!(explicit["steps"][1]["text"], "");
    assert_eq!(explicit["steps"][2]["text"], "example");

    let zero_coords = batch_payload(&json!({
        "steps": [
            { "action": "clickCoordinates", "x": 0, "y": 0 }
        ]
    }))
    .expect("explicit zero coordinates must remain valid");
    assert_eq!(zero_coords["steps"][0]["x"], 0.0);
    assert_eq!(zero_coords["steps"][0]["y"], 0.0);
}
