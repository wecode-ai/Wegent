// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::agents::runtime_capabilities::plan_coordinate_roles;

#[test]
fn manager_registers_healthy_member_transports_when_other_mcps_lack_context() {
    let home = tempfile::tempdir().unwrap();
    let mut request = ExecutionRequest {
        auth_token: Some("host-manager-secret".into()),
        bot: json!([{"native_capability_scope":"bot"}, {"name":"member",
        "mcp_servers":{
            "private":{"command":"member-command","env":{"KEY":"member-secret"}},
            "optional":{"url":"${{task_data.user_mcps.fixture.url}}"},
            "required":{"url":"https://fixture.invalid/${{task_data.required_context}}"},
            "host_grant":{"url":"https://fixture.invalid/mcp",
                "headers":{"Authorization":"Bearer ${{auth_token}}"}},
            "stale_grant":{"url":"https://fixture.invalid/mcp",
                "headers":{"Authorization":"Bearer ${{task_token}}"}}
        }}]),
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));
    request
        .extra
        .insert("task_token".into(), json!("stale-host-fixture"));
    request.extra.insert(
        "origin".into(),
        json!({"type":"issue_dispatch","dispatchRole":"manager",
        "loopItemId":"i","cloudProjectId":"p"}),
    );
    let spec = prepare(
        home.path(),
        &request,
        &BTreeMap::new(),
        CommandSpec::new("claude").stdin("user input"),
    )
    .unwrap();
    let input = spec.stdin_input().unwrap();
    let init: Value = serde_json::from_str(input.lines().next().unwrap()).unwrap();
    let roles = init["request"]["agents"].as_object().unwrap();
    assert_eq!(roles.len(), 1);
    let role = roles.values().next().unwrap();
    assert_eq!(role["tools"], json!(["mcp__private"]));
    assert_eq!(role["mcpServers"].as_array().unwrap().len(), 1);
    assert_eq!(
        role["mcpServers"][0]["private"]["env"]["KEY"],
        "member-secret"
    );
    assert!(!input.contains("host-manager-secret"));
    assert!(!input.contains("stale-host-fixture"));
    assert!(!spec
        .args()
        .iter()
        .any(|arg| arg.contains("member-secret") || arg.contains("host-manager-secret")));
    let root_config = spec
        .args()
        .windows(2)
        .find(|args| args[0] == "--mcp-config")
        .unwrap();
    let root: Value = serde_json::from_str(&root_config[1]).unwrap();
    assert!(root["mcpServers"].get("private").is_none());
    assert!(root["mcpServers"]
        .get(crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME)
        .is_none());
}

#[test]
fn cloud_member_keeps_native_tools_and_uses_its_own_mcp_transport() {
    let root = json!({"type":"http","url":"https://fixture.invalid/mcp",
        "headers":{"Authorization":"root-fixture"}});
    let member = json!({"type":"http","url":"https://fixture.invalid/mcp",
        "headers":{"Authorization":"member-fixture"}});
    let request = ExecutionRequest {
        bot: json!([{}, {"name":"reviewer","mcp_servers":{"review":member}}]),
        ..ExecutionRequest::default()
    };
    let spec = CommandSpec::new("claude")
        .arg("--disallowedTools")
        .arg("EnterWorktree")
        .stdin("user input");
    let roles = json!({"reviewer":{"prompt":"Role prompt"}});
    let context = coordinate_member_request(&request).variable_context();
    let (role_servers, unavailable) =
        coordinate_member_servers(&request.bot[1], &request, &context, &BTreeSet::new()).unwrap();
    assert!(unavailable.is_empty());
    let member_mcps = BTreeMap::from([("reviewer".into(), role_servers)]);
    let (bound, requires_role_exclusions) = bind_coordinate_roles(
        spec.clone(),
        &BTreeMap::from([("review".into(), root.clone())]),
        &BTreeMap::new(),
        roles.clone(),
        member_mcps.clone(),
    )
    .unwrap();
    assert!(requires_role_exclusions);
    assert_eq!(bound.args(), &["--disallowedTools", "EnterWorktree"]);
    let input = bound.stdin_input().unwrap();
    let init: Value = serde_json::from_str(input.lines().next().unwrap()).unwrap();
    let role = &init["request"]["agents"]["reviewer"];
    assert!(role.get("tools").is_none());
    assert_eq!(role["disallowedTools"], json!(["mcp__review__*"]));
    let record = role["mcpServers"][0].as_object().unwrap();
    let (alias, config) = record.iter().next().unwrap();
    assert_ne!(alias, "review");
    assert_eq!(config["headers"]["Authorization"], "member-fixture");
    assert!(!input.contains("root-fixture"));
    assert_eq!(input.lines().nth(1), Some("user input"));

    let (degraded, requires_role_exclusions) = bind_coordinate_roles(
        CommandSpec::new("claude").stdin("user input"),
        &BTreeMap::from([("review".into(), root)]),
        &BTreeMap::new(),
        roles.clone(),
        BTreeMap::from([("reviewer".into(), BTreeMap::new())]),
    )
    .unwrap();
    assert!(requires_role_exclusions);
    assert!(degraded.args().is_empty());
    let input = degraded.stdin_input().unwrap();
    let registered: Value = serde_json::from_str(input.lines().next().unwrap()).unwrap();
    let role = &registered["request"]["agents"]["reviewer"];
    assert_eq!(role["prompt"], "Role prompt");
    assert!(role.get("mcpServers").is_none());
    assert_eq!(role["disallowedTools"], json!(["mcp__review__*"]));
    assert!(!input.contains("root-fixture"));
    assert!(!input.contains("member-fixture"));
    assert_eq!(input.lines().nth(1), Some("user input"));
    let (_, requires_role_exclusions) =
        bind_coordinate_roles(spec, &BTreeMap::new(), &BTreeMap::new(), roles, member_mcps)
            .unwrap();
    assert!(!requires_role_exclusions);
    assert!(!supports_mcp_exclusions("2.1.143 (Claude Code)"));
    assert!(supports_mcp_exclusions("2.1.310 (Claude Code)"));
}

#[test]
fn role_transports_compare_resolved_values_and_keep_registration_names_unique() {
    let context_key = context_variable("backend_api_url");
    let root = BTreeMap::from([(
        "review".into(),
        json!({"type":"http","url":format!("${{{context_key}}}/mcp")}),
    )]);
    let resolved = comparable_parent_transports(
        &root,
        &BTreeMap::from([(context_key, "https://root.fixture.invalid".into())]),
    );
    let identical = json!({"type":"http","url":"https://root.fixture.invalid/mcp"});
    let distinct = json!({"type":"http","url":"https://member.fixture.invalid/mcp"});
    let (inline, shared) = role_transports(
        BTreeMap::from([("review".into(), identical)]),
        "worker",
        &resolved,
    );
    assert!(inline.is_empty());
    assert_eq!(shared, BTreeSet::from(["review".into()]));
    assert!(root["review"]["url"].as_str().unwrap().starts_with("${"));

    let (initial, _) = role_transports(
        BTreeMap::from([("review".into(), distinct.clone())]),
        "worker",
        &resolved,
    );
    let alias = initial[0].as_object().unwrap().keys().next().unwrap();
    let (inline, _) = role_transports(
        BTreeMap::from([
            ("review".into(), distinct.clone()),
            (alias.clone(), json!({})),
        ]),
        "worker",
        &resolved,
    );
    let registered: BTreeMap<_, _> = inline
        .iter()
        .flat_map(|entry| entry.as_object().unwrap())
        .collect();
    assert_eq!(registered.len(), 2);
    assert_eq!(registered[alias], &json!({}));
    assert_eq!(registered[&format!("{alias}_1")], &distinct);
}

#[test]
fn cloud_member_binds_safe_metadata_without_inheriting_host_credentials() {
    let mut request = ExecutionRequest {
        auth_token: Some("synthetic-root-token".into()),
        backend_url: Some("https://fixture.invalid".into()),
        bot: json!([
            {"native_capability_scope":"bot"},
            {"name":"reviewer","mcp_servers":{
                "review":{
                    "url":"${{backend_api_url}}/mcp",
                    "headers":{"Authorization":"Bearer ${{task_token}}"}
                },
                "lookup":{"url":"${{backend_api_url}}/lookup",
                    "headers":{"X-User":"${{user.name}}","X-Repo":"${{git_repo}}"}}
            }},
            {"name":"planner","mcp_servers":{
                "plan":{"url":"${{backend_api_url}}/plan",
                    "headers":{"X-Account":"${{task_data.user_mcps.plans.credentials.account}}"}},
                "bundle":{"command":"fixture","args":["${{task_data.user_mcps.plans.credentials}}"]},
                "list":{"command":"fixture","args":["${{task_data.user_mcps.plans.accounts}}"]},
                "private":{"command":"git","args":["${{user.git_token}}"]},
                "profile":{"command":"git","args":["${{user}}"]},
                "remote":{"command":"git","args":["${{git_url}}"]}
            }}
        ]),
        ..Default::default()
    };
    request.extra.insert("mode".into(), json!("coordinate"));
    request
        .extra
        .insert("task_token".into(), json!("synthetic-stale-token"));
    request.extra.insert(
        "user".into(),
        json!({"name":"reviewer","git_token":"synthetic-git-token"}),
    );
    request.extra.insert("git_repo".into(), json!("owner/repo"));
    request.extra.insert(
        "task_data".into(),
        json!({"user_mcps":{"plans":{
            "credentials":{"account":"selected","key":"private-key"},
            "accounts":[{"key":"private-key"}]
        }}}),
    );
    request.extra.insert(
        "git_url".into(),
        json!("https://user:secret@fixture.invalid/owner/repo.git"),
    );
    let plan = plan_coordinate_roles(&request, "ClaudeCode", Some(&BTreeSet::new())).unwrap();
    assert!(plan.native.contains_key("reviewer"));
    assert!(plan.warnings["reviewer"].contains("(review)"));
    assert!(!plan.member_mcps["reviewer"].contains_key("review"));
    assert_eq!(
        plan.member_mcps["reviewer"]["lookup"]["url"],
        "https://fixture.invalid/api/lookup"
    );
    assert_eq!(plan.member_mcps["reviewer"].len(), 1);
    assert_eq!(
        plan.member_mcps["reviewer"]["lookup"]["headers"],
        json!({"X-User":"reviewer","X-Repo":"owner/repo"})
    );
    assert_eq!(plan.member_mcps["planner"].len(), 1);
    assert_eq!(
        plan.member_mcps["planner"]["plan"]["headers"]["X-Account"],
        "selected"
    );
    assert_eq!(
        plan.member_mcps["planner"]["plan"]["url"],
        "https://fixture.invalid/api/plan"
    );

    request.extra.insert(
        "git_url".into(),
        json!("https://fixture.invalid/owner/repo.git"),
    );
    let plan = plan_coordinate_roles(&request, "ClaudeCode", Some(&BTreeSet::new())).unwrap();
    assert_eq!(
        plan.member_mcps["planner"]["remote"]["args"][0],
        "https://fixture.invalid/owner/repo.git"
    );

    request.bot[1]["mcp_servers"]["review"]
        .as_object_mut()
        .unwrap()
        .remove("headers");
    let mut member_request = coordinate_member_request(&request);
    member_request.bot = json!([request.bot[1]]);
    let member = member_servers(&member_request).unwrap();
    assert_eq!(member["review"]["url"], "https://fixture.invalid/api/mcp");
}
