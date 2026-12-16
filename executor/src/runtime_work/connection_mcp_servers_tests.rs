use super::*;
use std::fs;

fn package(declarations: Option<Value>) -> tempfile::TempDir {
    let package = tempfile::tempdir().unwrap();
    let manifest = package.path().join(".codex-plugin/plugin.json");
    fs::create_dir_all(manifest.parent().unwrap()).unwrap();
    let mut value = json!({"name": "source"});
    if let Some(declarations) = declarations {
        value["mcpServers"] = declarations;
    }
    fs::write(manifest, serde_json::to_vec(&value).unwrap()).unwrap();
    package
}

#[tokio::test]
async fn resolves_exact_server_and_preserves_tool_policy() {
    let root = package(Some(json!({
        "mcpServers": {
            "stdio": {
                "command":"node",
                "args":["${CLAUDE_PLUGIN_ROOT}/read.mjs"],
                "enabled_tools":["read"],
                "disabled_tools":["write"],
                "default_tools_approval_mode":"writes",
                "tools":{"confirm":{"approval_mode":"prompt"}},
                "env_vars":["SOURCE_PROFILE"]
            },
            "network": {
                "type":"http",
                "url":"https://example.invalid/mcp",
                "env_http_headers": {"Authorization":"SOURCE_TOKEN"}
            },
            "disabled": {"command":"node","enabled":false}
        }
    })));
    let selected = read_servers(root.path(), Some("stdio")).await.unwrap();
    assert_eq!(selected.as_object().unwrap().len(), 1);
    assert_eq!(
        selected["stdio"]["args"],
        json!([root.path().join("read.mjs")])
    );
    assert_eq!(selected["stdio"]["enabledTools"], json!(["read"]));
    assert_eq!(selected["stdio"]["disabledTools"], json!(["write"]));
    assert_eq!(selected["stdio"]["approvalMode"], "writes");
    assert_eq!(selected["stdio"]["toolApprovalModes"]["confirm"], "prompt");
    assert_eq!(selected["stdio"]["envVars"], json!(["SOURCE_PROFILE"]));
    let all = read_servers(root.path(), None).await.unwrap();
    assert_eq!(all.as_object().unwrap().len(), 2);
    assert_eq!(
        all["network"]["envHeaders"]["authorization"],
        "SOURCE_TOKEN"
    );
    assert!(has_runnable_server(root.path()).await);
}

#[tokio::test]
async fn missing_config_and_unsupported_transport_are_not_ready() {
    let root = package(None);
    assert!(!has_runnable_server(root.path()).await);
    let error = read_servers(root.path(), None).await.unwrap_err();
    assert_eq!(error.code, "dependency_unavailable");
    fs::write(
        root.path().join(".mcp.json"),
        br#"{"server":{"url":"https://example.invalid/mcp","type":"sse"}}"#,
    )
    .unwrap();
    assert!(!has_runnable_server(root.path()).await);
}

#[tokio::test]
async fn reads_in_package_relative_description_and_default_description() {
    for (manifest, file) in [
        (Some(json!("./links/source.json")), "links/source.json"),
        (None, ".mcp.json"),
    ] {
        let root = package(manifest);
        let path = root.path().join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            path,
            br#"{"mcpServers":{"mcp_servers":{"command":"node","args":["server.mjs"]}}}"#,
        )
        .unwrap();
        let result = read_servers(root.path(), Some("mcp_servers"))
            .await
            .unwrap();
        assert_eq!(result["mcp_servers"]["args"], json!(["server.mjs"]));
    }
}

#[tokio::test]
async fn blocks_outside_configuration_cwd_and_host_secret_names() {
    let root = package(Some(json!("../outside.json")));
    let error = read_servers(root.path(), None).await.unwrap_err();
    assert_eq!(error.code, "connection_mcp_configuration_invalid");

    for server in [
        json!({"command":"node","cwd":".."}),
        json!({"command":"node","env_vars":["WEWORK_PYTHON_RUNTIME_TOKEN"]}),
        json!({"url":"https://example.invalid/mcp","bearer_token_env_var":"DSH_HOST_TOKEN"}),
        json!({"url":"https://name:secret@example.invalid/mcp"}),
    ] {
        let root = package(Some(json!({"server":server})));
        assert!(!has_runnable_server(root.path()).await);
        assert!(read_servers(root.path(), Some("server")).await.is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn rejects_a_linked_external_description() {
    let root = package(Some(json!("./source.json")));
    let external = tempfile::NamedTempFile::new().unwrap();
    fs::write(external.path(), br#"{"server":{"command":"node"}}"#).unwrap();
    std::os::unix::fs::symlink(external.path(), root.path().join("source.json")).unwrap();
    let error = read_servers(root.path(), None).await.unwrap_err();
    assert_eq!(error.code, "connection_mcp_configuration_invalid");
}
