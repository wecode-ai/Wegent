use super::*;
use std::{fs, path::PathBuf};

#[tokio::test]
#[allow(clippy::await_holding_lock)] // Isolate managed MCP and workbench environment variables.
async fn managed_reader_never_dispatches_after_the_owning_account_changes() {
    let _env = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("executor");
    let workbench = root.path().join("workbench");
    let digest = "a".repeat(64);
    let package = workbench.join("shared/plugins").join(&digest);
    let runtime = root.path().join("runtime");
    fs::create_dir_all(package.join(".codex-plugin")).unwrap();
    fs::create_dir_all(home.join("capabilities")).unwrap();
    let sdk = runtime.join("node_modules/@modelcontextprotocol/client");
    fs::create_dir_all(&sdk).unwrap();
    fs::write(sdk.join("package.json"), "{}").unwrap();
    let _home = crate::test_env::ScalarEnv::set("WEGENT_EXECUTOR_HOME", home.to_str().unwrap());
    let _capabilities = crate::test_env::ScalarEnv::set(
        "WEGENT_CAPABILITIES_HOME",
        home.join("capabilities").to_str().unwrap(),
    );
    let _workbench =
        crate::test_env::ScalarEnv::set("WEGENT_WORKBENCH_ROOT", workbench.to_str().unwrap());
    let _workbench_home =
        crate::test_env::ScalarEnv::set("WEGENT_WORKBENCH_HOME", workbench.to_str().unwrap());
    let node = std::process::Command::new("node")
        .args(["-p", "process.execPath"])
        .output()
        .expect("the Executor test environment provides Node");
    assert!(node.status.success());
    let node = PathBuf::from(String::from_utf8(node.stdout).unwrap().trim());
    let _node = crate::test_env::ScalarEnv::set("WEWORK_MANAGED_MCP_NODE", node.to_str().unwrap());
    let _runtime =
        crate::test_env::ScalarEnv::set("WEWORK_MANAGED_MCP_RUNTIME", runtime.to_str().unwrap());
    let _electron = crate::test_env::ScalarEnv::set("WEWORK_MANAGED_MCP_ELECTRON_NODE", "0");
    fs::write(runtime.join("runtime.json"), "{}").unwrap();
    let worker = root.path().join("worker.mjs");
    let _worker =
        crate::test_env::ScalarEnv::set("WEWORK_MANAGED_MCP_WORKER", worker.to_str().unwrap());
    fs::write(
        &worker,
        r#"
import { createInterface } from 'node:readline'
const input = createInterface({input:process.stdin})[Symbol.asyncIterator]()
const request = JSON.parse((await input.next()).value)
if (request.kind !== 'request' || request.input.servers.source.type !== 'stdio') process.exit(2)
console.log(JSON.stringify({kind:'beforeCall'}))
const next = await input.next()
if (next.done || JSON.parse(next.value).kind !== 'continue') process.exit(3)
console.log(JSON.stringify({kind:'result',value:{content:[{type:'text',text:'read'}]}}))
process.stdin.pause()
"#,
    )
    .unwrap();
    fs::write(
        package.join(".codex-plugin/plugin.json"),
        json!({"name":"source","mcpServers":{"source":{"command":"node","args":["server.mjs"]}}})
            .to_string(),
    )
    .unwrap();
    let scope = |user| json!({"backendUrl":"https://backend.example","userId":user});
    fs::write(
        home.join("capabilities/manifest-v2.json"),
        json!({"version":2,"plugin_sync_account_scope":scope(7),"plugins":{
            "source@wework":{"name":"source","marketplace":"wework","managed":true,
                "enabled":true,"plugin_sync_generation":1,"installed_plugin_id":21,
                "checksum":format!("sha256:{digest}"),"version":"1.0.0"}
        }})
        .to_string(),
    )
    .unwrap();
    let client = crate::agents::CodexAppServerClient::isolated_for_test(
        root.path()
            .join("missing-codex")
            .to_string_lossy()
            .into_owned(),
        root.path().join("codex-home"),
    );
    let source = json!({"marketplaceId":"wework","pluginId":"source@wework"});
    let payload = json!({"providerId":"fixture/source","dependencyAlias":"source","source":source,
        "operation":"callTool","expectedVersion":"1.0.0","server":"source","tool":"read","arguments":{}});
    let grant = json!({"providerId":"fixture/source","alias":"source","marketplaceId":"wework",
        "pluginId":"source@wework","mcpRead":true,"readTools":[{"server":"source","tool":"read"}]});
    let result = super::super::connection_reader::read(
        &client,
        "runtime.connections.mcp",
        payload.clone(),
        grant.clone(),
        false,
        || Some(scope(7)),
    )
    .await
    .unwrap();
    assert_eq!(result["content"][0]["text"], "read");
    let lookups = std::sync::atomic::AtomicUsize::new(0);
    let error = super::super::connection_reader::read(
        &client,
        "runtime.connections.mcp",
        payload,
        grant,
        false,
        || {
            Some(scope(
                7 + lookups.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            ))
        },
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "dependency_unavailable");
    assert_eq!(lookups.load(std::sync::atomic::Ordering::Relaxed), 2);
}
