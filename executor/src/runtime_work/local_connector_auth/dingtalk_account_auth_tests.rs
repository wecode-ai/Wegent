use super::*;
use crate::runtime_work::local_connector_auth::connection_auth_target;

#[test]
fn connection_auth_target_accepts_unique_account_auth_only_connectors_and_preserves_guards() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join(".codex-plugin")).unwrap();
    let path = root.path().join(".codex-plugin/plugin.json");
    let connector = json!({
        "slug": "dingtalk",
        "accountAuth": {
            "protocolVersion": 1,
            "credentialType": "oauth2",
            "adapter": "scripts/account-auth.py"
        }
    });
    fs::write(
        &path,
        json!({"name": "dingtalk", "connectors": [connector.clone()]}).to_string(),
    )
    .unwrap();

    assert_eq!(
        connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "dws"})).unwrap(),
        json!({"pluginKey": "dingtalk", "connectorSlug": "dingtalk"})
    );
    assert_eq!(
        connection_auth_target(
            root.path(),
            "dingtalk",
            &json!({"connectorSlug": "dingtalk"})
        )
        .unwrap(),
        json!({"pluginKey": "dingtalk", "connectorSlug": "dingtalk"})
    );
    assert_eq!(
        connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "unrelated"}))
            .unwrap_err()
            .code,
        "connection_tool_unavailable"
    );
    assert_eq!(
        connection_auth_target(root.path(), "other", &json!({"toolId": "dws"}))
            .unwrap_err()
            .code,
        "connection_dependency_denied"
    );

    fs::write(
        &path,
        json!({"name": "dingtalk", "connectors": [connector.clone(), connector]}).to_string(),
    )
    .unwrap();
    assert_eq!(
        connection_auth_target(root.path(), "dingtalk", &json!({"toolId": "dws"}))
            .unwrap_err()
            .code,
        "connection_tool_unavailable"
    );
}

#[test]
fn strips_dingtalk_profile_flags_and_detects_output_files_without_corrupting_text() {
    let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    assert!(!has_profile(&args(&[
        "--text",
        "--profile=example",
        "--query",
        "--profile"
    ])));
    assert!(has_profile(&args(&[
        "--text",
        "--profile=example",
        "--profile",
        "corp:user"
    ])));
    assert!(has_profile(&args(&["--profile=corp:user"])));
    let (account, stripped) = strip_dingtalk_profile_arg(&args(&[
        "chat",
        "message",
        "reply",
        "--text",
        "--profile keep-me",
        "--profile",
        "corp1:user1",
        "--format",
        "json",
    ]))
    .unwrap();
    assert_eq!(account.as_deref(), Some("corp1:user1"));
    assert_eq!(
        stripped,
        args(&[
            "chat",
            "message",
            "reply",
            "--text",
            "--profile keep-me",
            "--format",
            "json",
        ])
    );

    let (account, stripped) = strip_dingtalk_profile_arg(&args(&[
        "auth",
        "status",
        "--profile=corp2:user2",
        "--format",
        "json",
    ]))
    .unwrap();
    assert_eq!(account.as_deref(), Some("corp2:user2"));
    assert_eq!(stripped, args(&["auth", "status", "--format", "json"]));

    assert!(strip_dingtalk_profile_arg(&args(&["auth", "status", "--profile"])).is_err());
    assert!(strip_dingtalk_profile_arg(&args(&["auth", "status", "--profile="])).is_err());
    assert!(strip_dingtalk_profile_arg(&args(&[
        "chat",
        "search",
        "--profile",
        "a:1",
        "--profile=b:2"
    ]))
    .is_err());

    assert!(uses_output_file(&args(&[
        "chat",
        "message",
        "download-media",
        "--output",
        "/tmp/a.png"
    ])));
    assert!(uses_output_file(&args(&["chat", "--output=/tmp/a.png"])));
    assert!(uses_output_file(&args(&["chat", "-o", "/tmp/a.png"])));
    assert!(!uses_output_file(&args(&[
        "chat",
        "message",
        "reply",
        "--text",
        "-o literal",
        "--format",
        "json"
    ])));
}

#[tokio::test]
async fn dingtalk_account_auth_router_synthesizes_metadata_parses_business_and_handles_errors() {
    let root = tempfile::tempdir().unwrap();
    let manifest = json!({"name": "dingtalk", "version": "1.2.3", "connectors": []});
    let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

    let no_accounts = |_, _| async { panic!("list_accounts must not be called") };

    let version_from_manifest = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["version", "--format", "json"]),
        |_| async { panic!("version must not call broker") },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(
        version_from_manifest,
        json!({"version": "1.2.3", "componentSource": "managed"})
    );
    if let Some((platform, file_name)) = dws_native_platform() {
        let dir = root.path().join("scripts/native").join(platform);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(file_name),
            json!({"upstreamVersion": "1.0.58"}).to_string(),
        )
        .unwrap();
        let version_from_native = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["version", "--format", "json"]),
            |_| async { panic!("version must not call broker") },
            no_accounts,
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(
            version_from_native,
            json!({"version": "1.0.58", "componentSource": "managed"})
        );
    }

    let auth = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "auth",
            "status",
            "--profile",
            "corp1:user1",
            "--format",
            "json",
        ]),
        |request: ExecutionRequest| async move {
            assert_eq!(request.installed_plugin_id, 42);
            assert_eq!(request.connector_slug, "dingtalk");
            assert_eq!(request.account_id.as_deref(), Some("corp1:user1"));
            assert_eq!(request.args, vec!["account-status"]);
            Ok(r#"{"authenticated":true,"accountId":"corp1:user1"}"#.into())
        },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(
        auth,
        json!({
            "success": true,
            "authenticated": true,
            "token_valid": true,
            "user_id": "user1",
            "corp_id": "corp1"
        })
    );

    let profiles = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["profile", "list", "--format", "json"]),
        |request: ExecutionRequest| async move {
            assert_eq!(request.account_id, None);
            assert_eq!(request.args, vec!["account-status"]);
            Ok(r#"{"authenticated":true,"accountId":"corp1:user1"}"#.into())
        },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(
        profiles,
        json!({
            "currentProfile": "corp1:user1",
            "profiles": [{
                "profile": "corp1:user1",
                "corpId": "corp1",
                "userId": "user1",
                "isCurrent": true,
                "isOrgCurrent": true,
                "status": "active"
            }]
        })
    );

    let multi_profiles = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["profile", "list", "--format", "json"]),
        |request: ExecutionRequest| async move {
            assert_eq!(request.args, vec!["account-status"]);
            match request.account_id.as_deref() {
                None => Err(AuthError("plugin_auth_account_selection_required")),
                Some("corp1:user1") => {
                    Ok(r#"{"authenticated":true,"accountId":"corp1:user1"}"#.into())
                }
                Some("corp2:user2") => {
                    Ok(r#"{"authenticated":true,"accountId":"corp2:user2"}"#.into())
                }
                other => panic!("unexpected account_id: {other:?}"),
            }
        },
        |plugin_id, slug| async move {
            assert_eq!(plugin_id, 42);
            assert_eq!(slug, "dingtalk");
            Ok(vec!["corp2:user2".into(), "corp1:user1".into()])
        },
        || async { panic!("multi-account profile list must not fall back to local dws") },
    )
    .await
    .unwrap();
    assert_eq!(
        multi_profiles,
        json!({
            "currentProfile": null,
            "profiles": [
                {
                    "profile": "corp1:user1",
                    "corpId": "corp1",
                    "userId": "user1",
                    "isCurrent": false,
                    "isOrgCurrent": false,
                    "status": "active"
                },
                {
                    "profile": "corp2:user2",
                    "corpId": "corp2",
                    "userId": "user2",
                    "isCurrent": false,
                    "isOrgCurrent": false,
                    "status": "active"
                }
            ]
        })
    );

    let perm_error = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "chat",
            "message",
            "reply",
            "--profile",
            "corp1:user1",
            "--format",
            "json",
        ]),
        |request: ExecutionRequest| async move {
            assert_eq!(request.account_id.as_deref(), Some("corp1:user1"));
            assert_eq!(
                request.args,
                vec!["chat", "message", "reply", "--format", "json"]
            );
            Ok(r#"{"success":false,"code":"PAT_SCOPE_AUTH_REQUIRED","data":{"errorType":"missing_scope"}}"#.into())
        },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap_err();
    assert_eq!(perm_error.code, "dingtalk_permissions_required");

    let auth_error = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "contact",
            "user",
            "get-self",
            "--profile",
            "corp1:user1",
            "--format",
            "json",
        ]),
        |_| async { Ok(r#"{"success":false,"error":{"code":"AUTH_REQUIRED"}}"#.into()) },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap_err();
    assert_eq!(auth_error.code, "connector_auth_required");
    assert_eq!(
        auth_error.message,
        "pluginKey=dingtalk connectorSlug=dingtalk"
    );

    let selection_error = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["profile", "list", "--format", "json"]),
        |_| async { Err(AuthError("plugin_auth_account_selection_required")) },
        |_, _| async { Err(AuthError("plugin_auth_invalid_operation")) },
        || async { panic!("account selection error must not fall back to local dws") },
    )
    .await
    .unwrap_err();
    assert_eq!(selection_error.code, "dingtalk_account_changed");
    assert_eq!(
        selection_error.provider_code.as_deref(),
        Some("plugin_auth_account_selection_required")
    );

    let cancelled_reply = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "chat",
            "message",
            "reply",
            "--profile",
            "corp1:user1",
            "--text",
            "hello",
        ]),
        |_| async { Err(AuthError("plugin_auth_execution_cancelled")) },
        no_accounts,
        || async { panic!("cancelled broker reply must never fall back to local dws") },
    )
    .await
    .unwrap_err();
    assert_eq!(cancelled_reply.code, "connection_cli_request_failed");
    assert_eq!(
        cancelled_reply.provider_code.as_deref(),
        Some("plugin_auth_execution_cancelled")
    );

    let unavailable_reply = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "chat",
            "message",
            "reply",
            "--profile",
            "corp1:user1",
            "--text",
            "hello",
        ]),
        |_| async { Err(AuthError("plugin_auth_backend_unavailable")) },
        no_accounts,
        || async { panic!("backend unavailable reply must not fall back to local dws") },
    )
    .await
    .unwrap_err();
    assert_eq!(unavailable_reply.code, "connection_cli_request_unavailable");

    let cloud_status = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["auth", "status", "--format", "json"]),
        |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(
        cloud_status,
        json!({
            "success": true,
            "authenticated": false,
            "token_valid": false,
            "reason": "plugin_auth_device_not_granted"
        })
    );

    let cloud_profiles = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["profile", "list", "--format", "json"]),
        |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(
        cloud_profiles,
        json!({"currentProfile": null, "profiles": []})
    );

    let desktop_fallback = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["profile", "list", "--format", "json"]),
        |_| async { Err(AuthError("plugin_auth_connection_not_found")) },
        no_accounts,
        || async { Some(Ok(json!({"currentProfile": "local:user", "profiles": []}))) },
    )
    .await
    .unwrap();
    assert_eq!(desktop_fallback["currentProfile"], "local:user");

    let reconnect_err = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&["chat", "search", "--query", "ops", "--format", "json"]),
        |_| async { Err(AuthError("plugin_auth_reconnect_required")) },
        no_accounts,
        || async { panic!("reconnect_required must not fall back to local dws") },
    )
    .await
    .unwrap_err();
    assert_eq!(reconnect_err.code, "connector_auth_required");

    for command in [
        args(&["auth", "status", "--profile", "corp:user"]),
        args(&["chat", "search", "--profile=corp:user"]),
        args(&[
            "chat",
            "message",
            "download-media",
            "--profile=corp:user",
            "--output",
            "out.png",
        ]),
    ] {
        let result = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &command,
            |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
            no_accounts,
            || async { panic!("named profiles cannot run in the local CLI") },
        )
        .await;
        if command[0] == "auth" {
            assert_eq!(result.unwrap()["authenticated"], false);
        } else {
            assert!(result.is_err());
        }
    }
    let download_fallback = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "chat",
            "message",
            "download-media",
            "--output",
            "/tmp/out.png",
        ]),
        |_| async { panic!("--output must never be forwarded to dws-account-auth") },
        no_accounts,
        || async { Some(Ok(json!({"success": true}))) },
    )
    .await
    .unwrap();
    assert_eq!(download_fallback, json!({"success": true}));

    let download_cloud_err = run_dingtalk_account_auth_with(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        &args(&[
            "chat",
            "message",
            "download-media",
            "--output",
            "/tmp/out.png",
        ]),
        |_| async { panic!("--output must never be forwarded to dws-account-auth") },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap_err();
    assert_eq!(download_cloud_err.code, "connection_cli_request_failed");

    assert_eq!(
        map_plugin_auth_error(AuthError("plugin_auth_timeout"), "dingtalk", "dingtalk").code,
        "connection_cli_timeout"
    );
    assert_eq!(
        map_plugin_auth_error(
            AuthError("plugin_auth_execution_timeout"),
            "dingtalk",
            "dingtalk"
        )
        .code,
        "connection_cli_timeout"
    );
    assert_eq!(
        map_plugin_auth_error(
            AuthError("plugin_auth_output_too_large"),
            "dingtalk",
            "dingtalk"
        )
        .code,
        "connection_cli_response_invalid"
    );
    assert_eq!(
        map_plugin_auth_error(
            AuthError("plugin_auth_execution_failed"),
            "dingtalk",
            "dingtalk"
        )
        .code,
        "connection_cli_request_failed"
    );
    assert_eq!(
        map_plugin_auth_error(
            AuthError("plugin_auth_backend_unavailable"),
            "dingtalk",
            "dingtalk"
        )
        .code,
        "connection_cli_request_unavailable"
    );
    assert_eq!(
        map_plugin_auth_error(
            AuthError("plugin_auth_execution_cancelled"),
            "dingtalk",
            "dingtalk"
        )
        .code,
        "connection_cli_request_failed"
    );
}

#[tokio::test]
async fn broker_integration_supports_multi_account_list_explicit_profile_and_cancel_without_fallback(
) {
    check_managed_dingtalk("dingtalk", "oauth2", "0.3.6").await;
}

#[tokio::test]
async fn broker_integration_reads_source_images_with_the_access_only_connector() {
    check_managed_dingtalk("dingtalk-access", "bearer", "0.3.9").await;
}

async fn verify_source_cli() {
    let mut request: crate::protocol::ExecutionRequest = serde_json::from_value(json!({
        "origin": {"type": "connection_work", "initiatedBy": "stand_in"},
        "verified_dingtalk_source": [9, "corp1:user1"]
    }))
    .unwrap();
    let mut config = serde_json::Map::new();
    assert!(crate::agents::bind_dingtalk_source(&request, &mut config).is_none());
    request.verified_dingtalk_source = Some((9, "corp2:user2".into()));
    let lease = crate::agents::bind_dingtalk_source(&request, &mut config).unwrap();
    let env = |key: &str| {
        config[format!("shell_environment_policy.set.{key}").as_str()]
            .as_str()
            .unwrap()
    };
    assert_eq!(env("WEGENT_PLUGIN_AUTH_MODE"), "cloud");
    let client = reqwest::Client::new();
    let args = json!(["contact", "user", "search", "--query", "example"]);
    let call = async |slug: &str, account: Option<&str>| {
        client
            .post(env("WEGENT_PLUGIN_AUTH_BROKER"))
            .bearer_auth(env("WEGENT_PLUGIN_AUTH_BROKER_TOKEN"))
            .json(&json!({
                "installed_plugin_id": 42, "connector_slug": slug,
                "account_id": account, "args": args
            }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    let response = call("dingtalk-access", None).await;
    let result: Value = serde_json::from_str(response["stdout"].as_str().unwrap()).unwrap();
    assert_eq!(result["account"], "corp2:user2");
    assert_eq!(result["args"], args);
    let denied = json!({"error": "plugin_auth_broker_unauthorized"});
    assert_eq!(call("mail", None).await, denied);
    assert_eq!(call("dingtalk-access", Some("corp1:user1")).await, denied);
    drop(lease);
    assert_eq!(call("dingtalk-access", None).await, denied);
}

#[allow(clippy::await_holding_lock)] // Isolate process env and global plugin auth broker.
async fn check_managed_dingtalk(slug: &'static str, credential_type: &str, version: &str) {
    use crate::plugin_account_auth::PluginAuthTransport;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::{
        pin::Pin,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        time::Duration,
    };

    let _env_lock = crate::test_env::lock();
    let _broker_lock = broker::test_lock().lock().await;

    let temp = tempfile::tempdir().unwrap();
    let executor_home = temp.path().join("executor-home");
    let codex_home = temp.path().join("codex-home");
    let workbench = temp.path().join("workbench");
    let package = executor_home.join("capabilities/store/plugins/dingtalk-42");
    fs::create_dir_all(package.join(".codex-plugin")).unwrap();
    fs::create_dir_all(package.join("scripts/wegent_plugin_auth")).unwrap();
    fs::create_dir_all(&codex_home).unwrap();
    fs::create_dir_all(workbench.join("shared/plugins")).unwrap();

    let _executor_env =
        crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", executor_home.to_str().unwrap());
    let capabilities_home = executor_home.join("capabilities");
    let _capabilities_env = crate::test_env::ScalarEnv::set(
        "WEGENT_CAPABILITIES_HOME",
        capabilities_home.to_str().unwrap(),
    );
    let _codex_env =
        crate::test_env::ScalarEnv::set("WEGENT_CODEX_HOME", codex_home.to_str().unwrap());
    let missing_codex = temp.path().join("no-codex").to_string_lossy().into_owned();
    let _codex_binary = crate::test_env::ScalarEnv::set("CODEX_BINARY_PATH", &missing_codex);
    let _workbench_env =
        crate::test_env::ScalarEnv::set("WEGENT_WORKBENCH_ROOT", workbench.to_str().unwrap());
    let _workbench_home =
        crate::test_env::ScalarEnv::set("WEGENT_WORKBENCH_HOME", workbench.to_str().unwrap());
    let _capabilities_env = crate::test_env::ScalarEnv::set(
        "WEGENT_CAPABILITIES_HOME",
        executor_home.join("capabilities").to_str().unwrap(),
    );

    let auth_definition = json!({
        "protocolVersion": 1,
        "credentialType": credential_type,
        "adapter": "scripts/account-auth.py",
    });
    let mut connector = json!({"slug": slug, "accountAuth": auth_definition});
    if slug == "dingtalk-access" {
        connector["localAuth"] = json!({
            "kind": "browser_oauth",
            "health": ["scripts/local-auth.sh", "health"],
            "start": ["scripts/local-auth.sh", "login"],
            "tool": {"id": "dws", "source": "bundled"},
        });
    }
    fs::write(
        package.join(".codex-plugin/plugin.json"),
        json!({
            "name": "dingtalk",
            "version": version,
            "connectors": [connector],
        })
        .to_string(),
    )
    .unwrap();

    let sdk_source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../sdk/plugin-auth/wegent_plugin_auth");
    for entry in fs::read_dir(&sdk_source).unwrap() {
        let entry = entry.unwrap();
        if entry.path().extension().is_some_and(|ext| ext == "py") {
            fs::copy(
                entry.path(),
                package
                    .join("scripts/wegent_plugin_auth")
                    .join(entry.file_name()),
            )
            .unwrap();
        }
    }
    fs::write(
        package.join("scripts/account-auth.py"),
        r#"
import json, sys
from pathlib import Path
from wegent_plugin_auth import AccountAuthAdapter

def export():
    raise RuntimeError("cloud device has no local dws login")

def execute(credential, args):
    account = credential["account_id"]
    if args == ["account-status"]:
        print(json.dumps({"authenticated": True, "accountId": account}))
        return 0
    if args and args[0] == "download-source-image":
        assert account == "corp2:user2"
        assert args[1:4] == ["chat", "message", "download-media"]
        options = dict(zip(args[4::2], args[5::2]))
        assert len(args[4:]) == 10
        assert options == {
            "--type": "mediaId", "--resource-id": options["--resource-id"],
            "--message-id": "test-message", "--open-conversation-id": "test-group",
            "--format": "json",
        }
        if options["--resource-id"] == "@bad-image":
            print(json.dumps({"imageBase64": "https://example.invalid/private-download"}))
            return 0
        assert options["--resource-id"] == "@test-image"
        print(json.dumps({"imageBase64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg=="}))
        return 0
    print(json.dumps({"success": True, "account": account, "args": args}))
    return 0

manifest = Path(__file__).parents[1] / ".codex-plugin/plugin.json"
connector = json.loads(manifest.read_text())["connectors"][0]
adapter = AccountAuthAdapter(
    connector_slug=connector["slug"],
    credential_type=connector["accountAuth"]["credentialType"],
    export=export,
    account_id=lambda credential: credential["account_id"],
    execute=execute,
    allowed_commands=("account-status", "chat", "contact", "download-source-image"),
)
raise SystemExit(adapter.main(sys.argv[1:]))
"#,
    )
    .unwrap();

    let checksum = format!("sha256:{}", "a".repeat(64));
    let account_scope = json!({"backendUrl": "https://backend.example", "userId": 9});
    fs::write(
        executor_home.join("capabilities/manifest-v2.json"),
        json!({
            "version": 2,
            "plugin_sync_account_scope": account_scope,
            "plugins": {
                "dingtalk@wework": {
                    "installed_plugin_id": 42,
                    "managed": true,
                    "enabled": true,
                    "marketplace": "wework",
                    "name": "dingtalk",
                    "version": version,
                    "plugin_sync_generation": 1,
                    "checksum": checksum,
                    "store_path": package,
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    #[derive(Clone)]
    struct MultiAccountTransport {
        checksum: String,
        slug: &'static str,
        auth_definition: Value,
        account_scope: Value,
        account_changed: Arc<AtomicBool>,
        change_account_on_execute: Arc<AtomicBool>,
        hang_execute: Arc<AtomicBool>,
        execute_started: Arc<tokio::sync::Notify>,
        credential_prepared: Arc<AtomicBool>,
    }

    impl PluginAuthTransport for MultiAccountTransport {
        fn account_scope(&self) -> Option<Value> {
            let mut scope = self.account_scope.clone();
            if self.account_changed.load(Ordering::Acquire) {
                scope["userId"] = json!(10);
            }
            Some(scope)
        }

        fn exchange<'a>(
            &'a self,
            operation: &'a str,
            payload: Value,
            _: Duration,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
            let checksum = self.checksum.clone();
            let slug = self.slug;
            let auth_definition = self.auth_definition.clone();
            let hang = self.hang_execute.load(Ordering::Acquire);
            let notify = self.execute_started.clone();
            let account_changed = self.account_changed.clone();
            let change_account_on_execute = self.change_account_on_execute.clone();
            let credential_prepared = self.credential_prepared.clone();
            let op = operation.to_owned();
            Box::pin(async move {
                match op.as_str() {
                    "plugin.auth.accounts" => Ok(json!({
                        "success": true,
                        "account_ids": ["corp2:user2", "corp1:user1"],
                    })),
                    "plugin.auth.execute" => {
                        assert_eq!(payload["installed_plugin_id"], 42);
                        assert_eq!(payload["connector_slug"], slug);
                        if hang {
                            notify.notify_one();
                            return std::future::pending::<Result<Value, String>>().await;
                        }
                        let Some(account_id) = payload["account_id"].as_str() else {
                            return Ok(json!({
                                "success": false,
                                "error": "plugin_auth_account_selection_required",
                            }));
                        };
                        credential_prepared.store(true, Ordering::Release);
                        let token_field = if auth_definition["credentialType"] == "bearer" {
                            "token"
                        } else {
                            "access_token"
                        };
                        let credential = json!({
                            (token_field): format!("tok-{account_id}"),
                            "account_id": account_id,
                        })
                        .to_string();
                        if change_account_on_execute.swap(false, Ordering::AcqRel) {
                            account_changed.store(true, Ordering::Release);
                        }
                        Ok(json!({
                            "success": true,
                            "package": {
                                "installed_plugin_id": 42,
                                "connector_slug": slug,
                                "checksum": checksum,
                                "auth_definition": auth_definition,
                            },
                            "credential": credential,
                        }))
                    }
                    _ => Ok(json!({"success": true, "packages": [], "revocations": []})),
                }
            })
        }
    }

    let hang_execute = Arc::new(AtomicBool::new(false));
    let account_changed = Arc::new(AtomicBool::new(false));
    let change_account_on_execute = Arc::new(AtomicBool::new(false));
    let execute_started = Arc::new(tokio::sync::Notify::new());
    let credential_prepared = Arc::new(AtomicBool::new(false));
    let connected = Arc::new(AtomicBool::new(true));
    let running = broker::start(
        MultiAccountTransport {
            checksum: checksum.clone(),
            slug,
            auth_definition,
            account_scope: account_scope.clone(),
            account_changed: account_changed.clone(),
            change_account_on_execute: change_account_on_execute.clone(),
            hang_execute: hang_execute.clone(),
            execute_started: execute_started.clone(),
            credential_prepared: credential_prepared.clone(),
        },
        executor_home.clone(),
        connected,
        true,
    )
    .await
    .unwrap();

    let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    if slug == "dingtalk-access" {
        verify_source_cli().await;
    }
    let listed = super::super::run_connection_tool(
        &package,
        "dingtalk",
        slug,
        &args(&["profile", "list", "--format", "json"]),
    )
    .await
    .unwrap();
    assert_eq!(
        listed,
        json!({
            "currentProfile": null,
            "profiles": [
                {
                    "profile": "corp1:user1",
                    "corpId": "corp1",
                    "userId": "user1",
                    "isCurrent": false,
                    "isOrgCurrent": false,
                    "status": "active",
                },
                {
                    "profile": "corp2:user2",
                    "corpId": "corp2",
                    "userId": "user2",
                    "isCurrent": false,
                    "isOrgCurrent": false,
                    "status": "active",
                },
            ],
        })
    );

    let replied = super::super::run_connection_tool(
        &package,
        "dingtalk",
        slug,
        &args(&[
            "chat",
            "message",
            "reply",
            "--profile",
            "corp2:user2",
            "--text",
            "hi",
            "--format",
            "json",
        ]),
    )
    .await
    .unwrap();
    assert_eq!(
        replied,
        json!({
            "success": true,
            "account": "corp2:user2",
            "args": ["chat", "message", "reply", "--text", "hi", "--format", "json"],
        })
    );

    let codex = crate::agents::CodexAppServerClient::isolated_for_test(missing_codex, codex_home);
    let read = crate::runtime_work::connection_reader::read(
        &codex,
        "runtime.connections.cli",
        json!({
            "operation": "callTool",
            "providerId": "dingtalk",
            "dependencyAlias": "dingtalk",
            "source": {"marketplaceId": "wework", "pluginId": "dingtalk@wework"},
            "expectedVersion": version,
            "tool": "listConversation",
            "arguments": {"group": "test-group", "profile": "corp1:user1"},
        }),
        json!({
            "providerId": "dingtalk",
            "alias": "dingtalk",
            "marketplaceId": "wework",
            "pluginId": "dingtalk@wework",
            "cliReadTools": {
                "toolId": "dws",
                "operations": {
                    "listConversation": {
                        "command": ["chat", "+messages-list", "--forward=false"],
                        "parameters": {"group": "--group", "profile": "--profile"},
                    },
                },
                "outputArgs": ["--format", "json"],
            },
        }),
        false,
        || Some(account_scope.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        read,
        json!({
            "success": true,
            "account": "corp1:user1",
            "args": ["chat", "+messages-list", "--forward=false", "--group", "test-group", "--format", "json"],
        })
    );

    let expected_image = STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==")
        .unwrap();
    let (platform, file_name) = dws_native_platform().unwrap();
    let native = package.join("scripts/native").join(platform);
    fs::create_dir_all(&native).unwrap();
    let metadata = native.join(file_name);
    fs::write(
        &metadata,
        r#"{"upstreamVersion":"1.0.58","capabilities":["download-source-image"]}"#,
    )
    .unwrap();
    for case in [
        "@test-image",
        "@bad-image",
        "@changed-account",
        "@old-adapter",
    ] {
        let resource_id = if case == "@changed-account" {
            change_account_on_execute.store(true, Ordering::Release);
            "@test-image"
        } else {
            case
        };
        if resource_id == "@old-adapter" {
            fs::write(&metadata, r#"{"upstreamVersion":"1.0.58"}"#).unwrap();
        }
        let download = crate::runtime_work::connection_reader::read(
            &codex,
            "runtime.connections.cli",
            json!({
                "operation": "callTool",
                "providerId": "dingtalk",
                "dependencyAlias": "dingtalk",
                "source": {"marketplaceId": "wework", "pluginId": "dingtalk@wework"},
                "expectedVersion": version,
                "tool": "downloadImage",
                "arguments": {
                    "resourceId": resource_id,
                    "messageId": "test-message",
                    "conversationId": "test-group",
                    "profile": "corp2:user2",
                },
            }),
            json!({
                "providerId": "dingtalk",
                "alias": "dingtalk",
                "marketplaceId": "wework",
                "pluginId": "dingtalk@wework",
                "cliReadTools": {
                    "toolId": "dws",
                    "operations": {
                        "downloadImage": {
                            "command": ["chat", "message", "download-media", "--type", "mediaId"],
                            "parameters": {
                                "resourceId": "--resource-id", "messageId": "--message-id",
                                "conversationId": "--open-conversation-id", "profile": "--profile",
                            },
                            "outputFile": {"flag": "--output"},
                        },
                    },
                    "outputArgs": ["--format", "json"],
                },
            }),
            false,
            || Some(account_scope.clone()),
        )
        .await;
        if case == "@test-image" {
            let result = download.unwrap();
            let path = Path::new(result["path"].as_str().unwrap());
            assert!(path.is_absolute());
            let image = fs::read(path).unwrap();
            fs::remove_file(path).unwrap();
            assert_eq!(result, json!({"path":path,"readOnly":true}));
            assert_eq!(image, expected_image);
        } else if case == "@bad-image" {
            let error = download.unwrap_err();
            assert_eq!(error.code, "connection_cli_response_invalid");
            assert!(!format!("{error:?}").contains("private-download"));
        } else if case == "@changed-account" {
            assert!(account_changed.swap(false, Ordering::AcqRel));
            let error = download.unwrap_err();
            assert_eq!(
                error.provider_code.as_deref(),
                Some("plugin_auth_broker_unavailable")
            );
        } else {
            assert_eq!(
                download.unwrap_err().code,
                "connection_source_image_update_required"
            );
        }
    }

    let account = broker::connection_account().await.unwrap();
    let image_request = || ExecutionRequest {
        installed_plugin_id: 42,
        connector_slug: slug.to_owned(),
        account_id: Some("corp2:user2".to_owned()),
        args: vec![DINGTALK_SOURCE_IMAGE_COMMAND.to_owned()],
        working_directory: None,
    };
    for request in [
        ExecutionRequest {
            connector_slug: "dingtalk-access-other".to_owned(),
            ..image_request()
        },
        ExecutionRequest {
            account_id: None,
            ..image_request()
        },
        ExecutionRequest {
            working_directory: Some(package.clone()),
            ..image_request()
        },
    ] {
        assert_eq!(
            account.execute(request, checksum.clone()).await,
            Err(AuthError("plugin_auth_invalid_command"))
        );
    }
    assert_eq!(
        broker::execute_local(image_request()).await,
        Err(AuthError("plugin_auth_invalid_command"))
    );

    let declared_reply = crate::runtime_work::dingtalk::reply(
        9,
        &json!({"profile": "corp2:user2"}),
        &json!({"conversationId": "test-group", "id": "test-message", "senderId": "test-user"}),
        "work-1",
        "test reply",
        &json!([]),
        &|| Ok(()),
    )
    .await
    .unwrap();
    assert_eq!(declared_reply["account"], "corp2:user2");
    let foreign_scope = crate::runtime_work::dingtalk::reply(
        10,
        &json!({"profile": "corp2:user2"}),
        &json!({"conversationId": "test-group", "id": "test-message", "senderId": "test-user"}),
        "work-1",
        "test reply",
        &json!([]),
        &|| Ok(()),
    )
    .await
    .unwrap_err();
    assert_eq!(foreign_scope.code, "dependency_unavailable");
    credential_prepared.store(false, Ordering::Release);
    let revoked = crate::runtime_work::dingtalk::reply(
        9,
        &json!({"profile": "corp2:user2"}),
        &json!({"conversationId": "test-group", "id": "test-message", "senderId": "test-user"}),
        "work-1",
        "revoked",
        &json!([]),
        &|| {
            assert!(credential_prepared.load(Ordering::Acquire));
            Err(crate::local::app_ipc::AppIpcError::new(
                "stand_in_reply_authorization_revoked",
                "Reply authorization revoked",
            ))
        },
    )
    .await
    .unwrap_err();
    assert_eq!(revoked.code, "stand_in_reply_authorization_revoked");
    assert_eq!(
        declared_reply["args"].as_array().unwrap()[..11],
        json!([
            "chat",
            "message",
            "reply",
            "--conversation-id",
            "test-group",
            "--ref-msg-id",
            "test-message",
            "--ref-sender",
            "test-user",
            "--text",
            "test reply"
        ])
        .as_array()
        .unwrap()[..]
    );
    credential_prepared.store(false, Ordering::Release);
    let denied = broker::execute_local_checked(
        ExecutionRequest {
            installed_plugin_id: 42,
            connector_slug: slug.to_owned(),
            account_id: Some("corp2:user2".to_owned()),
            args: args(&["chat", "message", "reply", "--text", "revoked"]),
            working_directory: None,
        },
        &|| {
            assert!(credential_prepared.load(Ordering::Acquire));
            Err(AuthError("stand_in_reply_authorization_revoked"))
        },
    )
    .await
    .unwrap_err();
    assert_eq!(denied, AuthError("stand_in_reply_authorization_revoked"));

    hang_execute.store(true, Ordering::Release);
    let package_clone = package.clone();
    let inflight = tokio::spawn(async move {
        super::super::run_connection_tool(
            &package_clone,
            "dingtalk",
            slug,
            &args(&[
                "chat",
                "message",
                "reply",
                "--profile",
                "corp1:user1",
                "--text",
                "once",
            ]),
        )
        .await
    });
    execute_started.notified().await;
    drop(running);
    let cancelled = inflight.await.unwrap().unwrap_err();
    assert_eq!(cancelled.code, "connection_cli_request_failed");
    assert_eq!(
        cancelled.provider_code.as_deref(),
        Some("plugin_auth_execution_cancelled")
    );
}

#[tokio::test]
async fn dingtalk_account_auth_maps_managed_recovery_states_for_status_and_business() {
    let root = tempfile::tempdir().unwrap();
    let manifest = json!({"name": "dingtalk", "version": "1.2.3", "connectors": []});
    let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let no_accounts = |_, _| async { panic!("list_accounts must not be called") };

    for code in [
        "plugin_auth_recovery_expired",
        "plugin_auth_recovery_not_completed",
        "plugin_auth_recovery_mismatch",
    ] {
        let status = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["auth", "status", "--format", "json"]),
            |_| async move { Err(AuthError(code)) },
            no_accounts,
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(status["authenticated"], false);
        assert_eq!(status["reason"], code);

        let business = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["chat", "search", "--query", "ops", "--format", "json"]),
            |_| async move { Err(AuthError(code)) },
            no_accounts,
            || async { None },
        )
        .await
        .unwrap_err();
        assert_eq!(business.code, "connector_auth_required");
    }

    for code in [
        "plugin_auth_recovery_pending",
        "plugin_auth_source_unavailable",
        "plugin_auth_source_retry_pending",
        "plugin_auth_refresh_required",
        "plugin_auth_refresh_in_progress",
        "plugin_auth_owner_unavailable",
    ] {
        let status = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["auth", "status", "--format", "json"]),
            |_| async move { Err(AuthError(code)) },
            no_accounts,
            || async { None },
        )
        .await
        .unwrap();
        assert_eq!(status["authenticated"], false);
        assert_eq!(status["reason"], code);

        let business = run_dingtalk_account_auth_with(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            &args(&["chat", "search", "--query", "ops", "--format", "json"]),
            |_| async move { Err(AuthError(code)) },
            no_accounts,
            || async { None },
        )
        .await
        .unwrap_err();
        assert_eq!(business.code, "connection_cli_request_unavailable");
        assert_eq!(business.provider_code.as_deref(), Some(code));
    }
}

#[tokio::test]
async fn structural_account_id_forwards_to_dingtalk_execution_and_rejects_profile_conflict() {
    let root = tempfile::tempdir().unwrap();
    let manifest = json!({"name": "dingtalk", "version": "1.0.0"});
    let args = |items: &[&str]| items.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
    let no_accounts = |_: u64, _: String| async { Ok(Vec::new()) };
    let captured = std::sync::Arc::new(std::sync::Mutex::new(None::<Option<String>>));

    // Explicit structural accountId without --profile reaches ExecutionRequest.
    let seen = std::sync::Arc::clone(&captured);
    let result = run_dingtalk_account_auth_with_account(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        Some("corp-b:user-b".to_owned()),
        &args(&["chat", "search", "--query", "ops", "--format", "json"]),
        move |req| {
            let seen = std::sync::Arc::clone(&seen);
            async move {
                *seen.lock().unwrap() = Some(req.account_id);
                Ok(json!({"success": true, "items": []}).to_string())
            }
        },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(result["success"], true);
    assert_eq!(
        captured.lock().unwrap().as_ref().and_then(|v| v.as_deref()),
        Some("corp-b:user-b")
    );

    // Matching explicit accountId and --profile succeeds.
    let matched = run_dingtalk_account_auth_with_account(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        Some("corp-b:user-b".to_owned()),
        &args(&[
            "chat",
            "search",
            "--profile",
            "corp-b:user-b",
            "--format",
            "json",
        ]),
        |req| async move {
            assert_eq!(req.account_id.as_deref(), Some("corp-b:user-b"));
            Ok(json!({"success": true}).to_string())
        },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap();
    assert_eq!(matched["success"], true);

    // Conflicting explicit accountId and --profile is rejected before execution.
    let conflict = run_dingtalk_account_auth_with_account(
        root.path(),
        &manifest,
        "dingtalk",
        42,
        Some("corp-b:user-b".to_owned()),
        &args(&[
            "chat",
            "search",
            "--profile",
            "corp-a:user-a",
            "--format",
            "json",
        ]),
        |_| async move { panic!("conflicting account selection must not execute") },
        no_accounts,
        || async { None },
    )
    .await
    .unwrap_err();
    assert_eq!(conflict.code, "connection_cli_request_failed");

    // Explicit structural accountId never falls back to the unbound local CLI.
    for command in [
        args(&["chat", "search", "--query", "ops", "--format", "json"]),
        args(&["chat", "message", "download-media", "--output", "out.png"]),
    ] {
        let err = run_dingtalk_account_auth_with_account(
            root.path(),
            &manifest,
            "dingtalk",
            42,
            Some("corp-b:user-b".to_owned()),
            &command,
            |_| async { Err(AuthError("plugin_auth_device_not_granted")) },
            no_accounts,
            || async { panic!("explicit accountId must not fall back to local CLI") },
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err.code.as_str(),
            "connector_auth_required" | "connection_cli_request_failed"
        ));
    }
}

#[test]
fn dingtalk_try_run_rejects_explicit_account_id_when_connector_missing_but_keeps_offline_fallback()
{
    let _lock = crate::test_env::lock();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            // Keep the broker owner stable across both installation lookups.
            let _broker_lock = broker::test_lock().lock().await;
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let manifest = json!({
                "name": "dingtalk",
                "version": "1.0.0",
                "connectors": [{
                    "slug": "dingtalk-missing-connector",
                    "accountAuth": {
                        "protocolVersion": 1,
                        "credentialType": "oauth2",
                        "adapter": "scripts/account-auth.py"
                    }
                }]
            });
            fs::create_dir(root.join(".codex-plugin")).unwrap();
            fs::write(root.join(".codex-plugin/plugin.json"), manifest.to_string()).unwrap();
            assert_eq!(
                local_lifecycle::installed_plugin_id_for_connector(
                    root,
                    "dingtalk-missing-connector"
                )
                .await,
                Ok(None)
            );
            let args = vec!["chat".to_owned(), "search".to_owned()];

            // Explicit accountId with no installed connector must fail closed (pre-delivery rejection).
            let err = try_run(
                root,
                &manifest,
                "dingtalk-missing-connector",
                Some("corp-a:user-a".to_owned()),
                &args,
                &|| Ok(()),
            )
            .await
            .expect("explicit accountId must not fall through to raw CLI")
            .unwrap_err();
            assert_eq!(err.code, "connector_auth_required");
            assert!(
                crate::runtime_work::connection_action_lease::is_pre_delivery_rejection(&err),
                "missing connector for explicit accountId must be a pre-delivery rejection"
            );

            // Without explicit accountId, missing connector keeps offline/local dws fallback (Ok(None) -> None).
            let fallback = try_run(
                root,
                &manifest,
                "dingtalk-missing-connector",
                None,
                &args,
                &|| Ok(()),
            )
            .await;
            assert!(
                fallback.is_none(),
                "unbound offline DingTalk call should still fall back to local dws"
            );
        });
}
