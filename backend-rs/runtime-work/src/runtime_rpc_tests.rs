// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn personal_runtime_credentials_are_bound_to_remote_turns_and_the_collaboration_actor() {
    let private = |payload: Value| {
        can_issue_personal_runtime_token(
            DeviceType::Cloud,
            "runtime.stand_in.conversation",
            &payload,
            23,
        )
    };
    assert!(private(json!({"userId":23,"message":"hello"})));
    assert!(!private(json!({"userId":42})));
    assert!(!private(json!({"userId":23,"resolveOnly":true})));
    assert!(!private(
        json!({"userId":23,"options":{"conversationScope":{"teamId":"team"}}})
    ));
    let mut followup = json!({"taskId":"stand-in-chat-23-primary","executionRequest":{
        "origin":{"type":"stand_in_identity","userId":23,"standInId":"@primary"}}});
    let allows = |p: &Value, user| {
        can_issue_personal_runtime_token(DeviceType::Remote, "runtime.tasks.send", p, user)
    };
    assert!(allows(&followup, 23));
    assert!(!allows(&followup, 42));
    for mut alternative in [
        json!({"task_id":"stand-in-chat-23-primary"}),
        json!({"address":{"taskId":"stand-in-chat-23-primary"}}),
        json!({"address":{"task_id":"stand-in-chat-23-primary"}}),
    ] {
        alternative["executionRequest"] = followup["executionRequest"].clone();
        assert!(allows(&alternative, 23));
        assert!(!allows(&alternative, 42));
        alternative["taskId"] = json!("stand-in-chat-42-primary");
        assert!(!allows(&alternative, 23));
    }
    followup["executionRequest"]["origin"]["conversationScope"] = json!({"teamId":"team"});
    assert!(!allows(&followup, 23));
    let payload = json!({"executionRequest": {"user_id": 23}});
    for method in [
        "runtime.tasks.create",
        "runtime.tasks.send",
        "runtime.tasks.interrupt_and_send",
        "runtime.tasks.rollback",
    ] {
        assert!(can_issue_personal_runtime_token(
            DeviceType::Cloud,
            method,
            &payload,
            23
        ));
        assert!(can_issue_personal_runtime_token(
            DeviceType::Remote,
            method,
            &payload,
            23
        ));
        assert!(!can_issue_personal_runtime_token(
            DeviceType::App,
            method,
            &payload,
            23
        ));
    }
    assert!(!can_issue_personal_runtime_token(
        DeviceType::Cloud,
        "runtime.tasks.transcript",
        &payload,
        23
    ));
    let scoped = json!({"executionRequest": {"origin": {"type": "issue_dispatch"}}});
    assert!(!can_issue_personal_runtime_token(
        DeviceType::Cloud,
        "runtime.tasks.send",
        &scoped,
        23
    ));
    let group =
        json!({"executionRequest":{"user_id":23,"origin":{"dispatch_kind":"collaboration_group"}}});
    for actor in [23, 42] {
        assert_eq!(
            can_issue_personal_runtime_token(
                DeviceType::Remote,
                "runtime.tasks.send",
                &group,
                actor
            ),
            actor == 23
        );
    }
}

#[test]
fn runtime_binding_uses_the_same_address_precedence_as_the_executor() {
    let payload = json!({"taskId": " ", "task_id": 17, "address": {"taskId": "nested"}});
    assert_eq!(runtime_task_id(&payload).as_deref(), Some("17"));
    assert_eq!(
        runtime_task_id(&json!({"address": {"task_id": "followup"}})).as_deref(),
        Some("followup")
    );
    assert_eq!(runtime_task_id(&json!({"task_id": ""})), None);
}

#[test]
fn personal_create_uses_the_authorized_owner_and_initial_message_for_recovery() {
    let mut payload = json!({
        "schemaVersion": 2,
        "taskId": "personal-task",
        "runtime": "codex",
        "clientUserMessageId": "initial-message",
        "executionRequest": {"user_id": 0},
    });
    bind_personal_create_command(&mut payload, 23);
    let envelope = runtime_request_envelope(RUNTIME_TASK_CREATE_METHOD, payload, 23, "runner")
        .expect("an authorized personal create");
    assert_eq!(envelope["payload"]["commandId"], "initial-message");
    assert_eq!(envelope["payload"]["executionRequest"]["user_id"], 23);
}

#[test]
fn personal_create_preserves_legacy_automated_and_explicit_commands() {
    let ordinary = json!({
        "schemaVersion": 2,
        "taskId": "personal-task",
        "runtime": "codex",
        "clientUserMessageId": "initial-message",
        "executionRequest": {"user_id": 0},
    });
    let mut legacy = ordinary.clone();
    legacy.as_object_mut().unwrap().remove("schemaVersion");
    let mut automated = ordinary.clone();
    automated["executionRequest"]["automation_info"] = json!({"runId": "automation-run"});
    let mut explicit = ordinary;
    explicit["commandId"] = json!("explicit-command");
    for mut payload in [legacy, automated, explicit] {
        let expected = payload.clone();
        bind_personal_create_command(&mut payload, 23);
        assert_eq!(payload, expected);
    }
}

#[test]
fn submitted_interface_is_bound_to_the_authenticated_runtime_command() {
    let config = json!({"wework_model_kind":"model-interface","model_id":"local-model:test","model_provider":"test"});
    let payload = json!({"executionRequest":{"user_id":23,"model_config":config},
        "address":{"taskId":"existing-task"},"commandId":"existing-command"});
    let envelope = runtime_request_envelope("runtime.tasks.send", payload.clone(), 23, "runner")
        .expect("a valid task command");
    assert_eq!(envelope["payload"], payload);
    assert_eq!(
        envelope["modelBinding"],
        json!({
            "kind":"submitted_interface", "actorUserId":23, "deviceId":"runner",
            "taskId":"existing-task", "commandId":"existing-command", "modelConfig":config,
            "generatedCommandId":false,
        })
    );
    let pending = json!({"executionRequest":{"user_id":23,"model_config":config},
        "address":{"taskId":"existing-task"},"clientUserMessageId":"owner-input"});
    let envelope = runtime_request_envelope("runtime.tasks.send", pending.clone(), 23, "runner")
        .expect("the executor assigns the send command");
    assert_eq!(envelope["modelBinding"]["generatedCommandId"], true);
    assert_eq!(
        envelope["modelBinding"]["commandId"],
        envelope["payload"]["commandId"]
    );
    assert_eq!(
        envelope["payload"]["clientUserMessageId"],
        pending["clientUserMessageId"]
    );
    let create = runtime_request_envelope(
        "runtime.tasks.create",
        json!({"executionRequest":{"user_id":23,"model_config":config}}),
        23,
        "runner",
    )
    .expect("task and command IDs are generated for creation");
    assert_eq!(create["modelBinding"]["generatedCommandId"], true);
    assert!(
        create["payload"]["taskId"]
            .as_str()
            .unwrap()
            .starts_with("remote-task-")
    );
    assert_eq!(
        create["modelBinding"]["taskId"],
        create["payload"]["taskId"]
    );
    assert_eq!(
        create["modelBinding"]["commandId"],
        create["payload"]["commandId"]
    );
}
use serde_json::json;

#[test]
fn specialist_relay_requires_the_authenticated_owner_and_a_source_route_for_start() {
    let intent = json!({"userId":23,"intent":{"sourceRoute":"source-device"}});
    assert_eq!(
        role_task_source(STAND_IN_ROLE_START_METHOD, 23, &intent).unwrap(),
        Some("source-device")
    );
    for (payload, message) in [
        (
            json!({"userId":24,"intent":{"sourceRoute":"source-device"}}),
            "The role task owner must match the connected account",
        ),
        (
            json!({"userId":23,"intent":{"sourceRoute":"  "}}),
            "A current owned source device is required",
        ),
        (
            json!({"userId":23}),
            "A current owned source device is required",
        ),
    ] {
        assert_eq!(
            role_task_source(STAND_IN_ROLE_START_METHOD, 23, &payload),
            Err(message)
        );
    }
    let branches = json!({"userId":23,"taskId":"original"});
    assert_eq!(
        role_task_source("runtime.stand_in.role_task.branches", 23, &branches).unwrap(),
        None
    );
    assert_eq!(
        role_task_source("runtime.stand_in.role_task.branches", 24, &branches),
        Err("The role task owner must match the connected account")
    );
}

#[test]
fn timeouts_clamp_to_the_source_default_and_cap() {
    assert_eq!(normalize_timeout(0), 30);
    assert_eq!(normalize_timeout(-1), 30);
    assert_eq!(normalize_timeout(75), 75);
    assert_eq!(normalize_timeout(900), 600);
}

#[test]
fn schema_version_one_drops_the_version_keys() {
    let negotiated = payload::negotiate_runtime_task_create_payload(
        json!({"schemaVersion": 1, "schema_version": 1, "taskId": "t"}),
        None,
    )
    .unwrap();
    assert_eq!(negotiated, json!({"taskId": "t"}));
}

#[test]
fn v2_payloads_require_an_advertising_runtime() {
    let payload = json!({"schemaVersion": 2, "attachments": [{"name": "a"}]});
    // Only an explicit `false` advertisement blocks the feature; a runtime
    // that omits it keeps the requested payload.
    let declined =
        json!({"runtimeTaskCreate": {"schemaVersions": [2], "features": {"attachments": false}}});
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(payload.clone(), Some(&declined))
            .unwrap_err(),
        vec!["attachments".to_string()]
    );
    let silent = json!({"runtimeTaskCreate": {"schemaVersions": [2], "features": {}}});
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(payload.clone(), Some(&silent)).unwrap(),
        payload
    );
    let advertised =
        json!({"runtimeTaskCreate": {"schemaVersions": [2], "features": {"attachments": true}}});
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(payload.clone(), Some(&advertised)).unwrap(),
        payload
    );
}

#[test]
fn v1_runtimes_downgrade_a_feature_free_v2_payload() {
    let payload = json!({"schemaVersion": 2, "taskId": "t"});
    let v1 = json!({"runtimeTaskCreate": {"schemaVersions": [1]}});
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(payload, Some(&v1)).unwrap(),
        json!({"taskId": "t"})
    );
    let v3 = json!({"runtimeTaskCreate": {"schemaVersions": [3]}});
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(json!({"schemaVersion": 2}), Some(&v3))
            .unwrap_err(),
        vec!["schemaVersion:2".to_string()]
    );
}

#[test]
fn nested_skill_and_worktree_uses_require_features() {
    let payload = json!({
        "schemaVersion": 2,
        "executionRequest": {"preload_skills": ["a"]},
        "execution": {"workspace": {"source": "git_worktree"}},
    });
    assert_eq!(
        payload::negotiate_runtime_task_create_payload(payload, None).unwrap_err(),
        vec!["skills".to_string(), "worktree".to_string()]
    );
}

#[test]
fn small_responses_are_returned_unencoded() {
    let response = json!({"success": true, "workspaces": []});
    assert_eq!(encode_response(response.clone(), "m").unwrap(), response);
}

#[test]
fn large_responses_use_the_gzip_envelope() {
    let response = json!({"success": true, "payload": "x".repeat(COMPRESSION_THRESHOLD_BYTES)});
    let encoded = encode_response(response.clone(), "m").unwrap();
    assert_eq!(
        encoded
            .get(RUNTIME_RPC_ENCODING_KEY)
            .and_then(Value::as_str),
        Some(RUNTIME_RPC_COMPRESSED_ENCODING)
    );
    assert!(encoded.get("rawBytes").and_then(Value::as_u64).unwrap() > 0);
    assert_eq!(decode_response(encoded).unwrap(), response);
}

#[test]
fn unreadable_envelopes_report_the_source_codes() {
    let error = decode_response(json!({RUNTIME_RPC_ENCODING_KEY: RUNTIME_RPC_COMPRESSED_ENCODING}))
        .unwrap_err();
    assert_eq!(error.code, "runtime_rpc_invalid_response");
    assert_eq!(
        error.message,
        "Runtime RPC returned an invalid compressed payload"
    );
    let error = decode_response(json!({
        RUNTIME_RPC_ENCODING_KEY: RUNTIME_RPC_COMPRESSED_ENCODING,
        "payload": "not-base64",
    }))
    .unwrap_err();
    assert_eq!(error.message, "Runtime RPC returned an unreadable payload");
}

#[test]
fn device_identities_project_onto_the_logical_id() {
    let result = json!({"deviceId": "runtime-1", "device_id": "runtime-1", "items": [{"deviceId": "runtime-1"}]});
    let projected = project_response_device_ids(
        result.as_object().unwrap(),
        "runtime.tasks.list",
        "runtime-1",
        "logical-1",
    );
    assert_eq!(projected["deviceId"], json!("logical-1"));
    assert_eq!(projected["items"][0]["deviceId"], json!("runtime-1"));
}

#[test]
fn assistant_profile_round_trips_the_target_device_alias() {
    let settings = json!({
        "executionDeviceId": "runtime-1",
        "roles": [{"executionDeviceId": "runtime-1"}, {"executionDeviceId": "peer"}]
    });
    let mut projected = project_response_device_ids(
        settings.as_object().unwrap(),
        "runtime.stand_in.personal.get",
        "runtime-1",
        "logical-1",
    );
    assert_eq!(projected["executionDeviceId"], "logical-1");
    assert_eq!(projected["roles"][0]["executionDeviceId"], "logical-1");
    assert_eq!(projected["roles"][1]["executionDeviceId"], "peer");
    route_stand_in_settings_device(&mut projected, "logical-1", "runtime-1");
    assert_eq!(&projected, settings.as_object().unwrap());
}

#[test]
fn assistant_owner_payload_rejects_cross_account_settings_and_generic_login() {
    assert!(stand_in_owner_payload(
        "runtime.stand_in.personal.save",
        7,
        &json!({"userId":7})
    ));
    assert!(!stand_in_owner_payload(
        "runtime.stand_in.personal.save",
        7,
        &json!({"userId":8})
    ));
    assert!(stand_in_owner_payload(
        "runtime.connections.catalog",
        7,
        &json!({})
    ));
    assert!(!stand_in_owner_payload(
        "runtime.connections.catalog",
        7,
        &json!({"userId":8})
    ));
    assert!(!stand_in_owner_payload(
        "runtime.local_connector_auth.start",
        7,
        &json!({"pluginKey":"other"})
    ));
}

#[test]
fn worktree_responses_project_nested_device_identities() {
    let result =
        json!({"worktrees": [{"deviceId": "runtime-1", "meta": {"device_id": "runtime-1"}}]});
    let projected = project_response_device_ids(
        result.as_object().unwrap(),
        "runtime.worktrees.list",
        "runtime-1",
        "logical-1",
    );
    assert_eq!(projected["worktrees"][0]["deviceId"], json!("logical-1"));
    assert_eq!(
        projected["worktrees"][0]["meta"]["device_id"],
        json!("logical-1")
    );
}

#[test]
fn app_worktree_response_uses_the_verified_installation_identity() {
    let route = Route {
        logical_device_id: "app-record-11".into(),
        runtime_device_id: "app-record-11".into(),
        app_device_id: Some("electron-shared-host".into()),
        device_type: DeviceType::App,
        socket_id: "installation-socket".into(),
        online: Map::new(),
    };
    let result = json!({"deviceId":"electron-shared-host", "worktrees":[
        {"deviceId":"electron-shared-host"}, {"deviceId":"other-host"}
    ]});
    let projected = project_response_device_ids(
        result.as_object().unwrap(),
        "runtime.worktrees.preflight",
        route.response_device_id(),
        &route.logical_device_id,
    );
    assert_eq!(projected["deviceId"], "app-record-11");
    assert_eq!(projected["worktrees"][0]["deviceId"], "app-record-11");
    assert_eq!(projected["worktrees"][1]["deviceId"], "other-host");
}

#[test]
fn compact_resolves_account_proxy_only_for_remote_model_payloads() {
    let method = "runtime.tasks.compact";
    let payload = json!({"taskId": "task", "modelConfig": {"base_url": "http://provider"}});
    for device_type in [DeviceType::Cloud, DeviceType::Remote] {
        assert!(needs_account_runtime_proxy(device_type, method, &payload));
    }
    assert!(!needs_account_runtime_proxy(
        DeviceType::App,
        method,
        &payload
    ));
    assert!(!needs_account_runtime_proxy(
        DeviceType::Cloud,
        method,
        &json!({"taskId": "task"}),
    ));
}

#[test]
fn model_configs_nested_in_the_payload_receive_the_account_proxy() {
    let mut payload = json!({
        "modelConfig": {"base_url": "http://provider"},
        "nested": {"model_config": {"base_url": "http://provider"}, "other": 1},
    });
    apply_runtime_proxy(
        RUNTIME_TASK_CREATE_METHOD,
        &mut payload,
        "http://proxy:8080",
    );
    assert_eq!(
        payload["modelConfig"]["proxy"],
        json!({"url": "http://proxy:8080"})
    );
    assert_eq!(
        payload["modelConfig"]["runtime_config"]["codex"]["use_proxy"],
        json!(true)
    );
    assert_eq!(
        payload["nested"]["model_config"]["proxy"],
        json!({"url": "http://proxy:8080"})
    );
}

#[test]
fn backend_model_gateway_configurations_keep_the_device_off_the_proxy() {
    let mut model_config = json!({
        "base_url": "http://backend/api/runtime-work/llm-responses-proxy/",
        "default_headers": {"X-Wegent-Model-Type": "public"},
    });
    let Value::Object(ref mut object) = model_config else {
        unreachable!()
    };
    set_runtime_proxy(object, "http://proxy:8080");
    assert!(model_config.get("proxy").is_none());
    assert_eq!(
        model_config["runtime_config"]["codex"]["use_proxy"],
        json!(false)
    );
}

#[test]
fn url_path_trims_the_gateway_suffix() {
    assert_eq!(
        url_path("https://wegent.example/api/runtime-work/llm-responses-proxy/"),
        "/api/runtime-work/llm-responses-proxy"
    );
    assert_eq!(url_path("https://host"), "");
    assert_eq!(
        url_path("https://provider.example?next=/api/runtime-work/llm-responses-proxy"),
        ""
    );
}

#[test]
fn archived_items_keep_the_selected_installation_route() {
    let result = json!({"items":[{"deviceId":"shared-host", "runtimeHandle":{"device_id":"shared-host"}}, {"deviceId":"another-host"}]});
    let projected = project_response_device_ids(
        result.as_object().unwrap(),
        "runtime.archived_conversations.list",
        "shared-host",
        "app-record-11",
    );
    assert_eq!(projected["items"][0]["deviceId"], "app-record-11");
    assert_eq!(
        projected["items"][0]["runtimeHandle"]["device_id"],
        "app-record-11"
    );
    assert_eq!(projected["items"][1]["deviceId"], "another-host");
}

#[test]
fn optional_reads_can_return_null_without_accepting_invalid_runtime_responses() {
    let proposal = "runtime.stand_in.proposal.get";
    let mcp = mcp_app_ownership::METHOD;
    let discover = json!({"method":"discover"});
    let no_params = json!({});
    let project = |result, method, params: &Value| {
        project_runtime_result(
            result,
            method,
            "runtime",
            "device",
            accepts_null_result(method, params),
        )
    };
    for (method, params) in [
        (proposal, &no_params),
        (mcp, &discover),
        (mcp, &no_params),
        (mcp, &json!({"method":null})),
    ] {
        assert_eq!(project(Value::Null, method, params).unwrap(), Value::Null);
        assert_eq!(
            project(json!([]), method, params).unwrap_err().code,
            "runtime_rpc_invalid_response"
        );
    }
    for (method, params) in [
        ("runtime.tasks.get", &no_params),
        (mcp, &json!({"method":"initialize"})),
        (mcp, &json!({"method":"tools/call"})),
    ] {
        assert_eq!(
            project(Value::Null, method, params).unwrap_err().code,
            "runtime_rpc_invalid_response"
        );
    }
}

#[test]
fn intent_requires_v2_and_explicit_device_support() {
    let features =
        json!({"runtimeTaskCreate":{"schemaVersions":[2],"features":{"intentCompilation":true}}});
    let payload = json!({"schemaVersion":2});
    assert_eq!(
        payload::negotiate_create(CREATE_FROM_INTENT, payload.clone(), Some(&features)).unwrap(),
        payload
    );
    for (body, device) in [(json!({}), Some(&features)), (payload, None)] {
        assert_eq!(
            payload::negotiate_create(CREATE_FROM_INTENT, body, device).unwrap_err(),
            ["intentCompilation"]
        );
    }
}

#[test]
fn intent_compiler_receives_account_policy_even_when_proxy_is_unset() {
    for url in ["", "http://proxy:8080"] {
        let mut body =
            json!({"executionRequest":{"model_config":{}},"creationProxyPolicy":{"url":"stale"}});
        assert!(needs_account_runtime_proxy(
            DeviceType::Remote,
            CREATE_FROM_INTENT,
            &body
        ));
        assert!(!needs_account_runtime_proxy(
            DeviceType::App,
            CREATE_FROM_INTENT,
            &body
        ));
        apply_runtime_proxy(CREATE_FROM_INTENT, &mut body, url);
        assert_eq!(
            body["creationProxyPolicy"],
            json!({"url":if url.is_empty(){Value::Null}else{json!(url)}})
        );
    }
}

#[test]
fn remote_proxy_policy_follows_each_fixed_coordinate_member() {
    let saved = json!({"proxy_url": "http://saved", "proxyUrl": "http://legacy"});
    let mut payload = json!({"request": {
        "collaboration_model": "coordinate",
        "model_config": {
            "base_url": "http://backend/api/runtime-work/llm-responses-proxy",
            "default_headers": {"X-Wegent-Model-Type": "public"}
        },
        "bot": [
            {"agent_config": {"env": saved}},
            {"fixed_cloud_model": true, "agent_config": {"env": saved}},
            {"agent_config": {"env": saved}}
        ]
    }});
    apply_runtime_proxy(RUNTIME_TASK_CREATE_METHOD, &mut payload, "http://account");
    let request = &mut payload["request"];
    assert!(request["model_config"].get("proxy").is_none());
    let members = &request["bot"];
    let env = &members[1]["agent_config"]["env"];
    assert_eq!(env["proxy"], json!({"url":"http://account"}));
    assert!(env.get("proxy_url").is_none() && env.get("proxyUrl").is_none());
    assert_eq!(members[0]["agent_config"]["env"], saved);
    assert_eq!(members[2]["agent_config"]["env"], saved);

    request.as_object_mut().unwrap().remove("model_config");
    let method = "runtime.tasks.send";
    assert!(needs_account_runtime_proxy(
        DeviceType::Cloud,
        method,
        &payload
    ));
    assert!(!needs_account_runtime_proxy(
        DeviceType::App,
        method,
        &payload
    ));
    apply_runtime_proxy(method, &mut payload, "");
    assert!(
        payload["request"]["bot"][1]["agent_config"]["env"]
            .get("proxy")
            .is_none()
    );
}
