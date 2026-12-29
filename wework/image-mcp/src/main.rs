// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

#![cfg_attr(all(target_os = "windows", not(test)), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::{
    ffi::{OsStr, OsString},
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
};

const LIMIT: usize = 1024 * 1024;

fn main() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let first = args
        .next()
        .ok_or_else(|| io::Error::other("Missing MCP worker executable"))?;
    // An external executor may still use the image plugin's original arguments.
    let (worker, node) = if first == OsStr::new("--worker") {
        let worker = args
            .next()
            .ok_or_else(|| io::Error::other("Missing MCP worker script"))?;
        let node = args
            .next()
            .ok_or_else(|| io::Error::other("Missing MCP worker executable"))?;
        (worker, node)
    } else {
        (OsString::from("./mcp/wework-image-generation.mjs"), first)
    };
    let electron = args.next().as_deref() == Some(OsStr::new("--electron"));
    run(worker, node, electron, args.next())
}

fn run(
    worker: OsString,
    node: OsString,
    electron: bool,
    bootstrap: Option<OsString>,
) -> io::Result<()> {
    let discovery: Value = serde_json::from_slice(&fs::read("mcp/discovery.json")?)?;
    let mut input = BufReader::new(io::stdin());
    let mut line = Vec::new();
    loop {
        line.clear();
        if input
            .by_ref()
            .take((LIMIT + 2) as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        let body = line.strip_suffix(b"\n").unwrap_or(&line);
        let body = body.strip_suffix(b"\r").unwrap_or(body);
        let reply = if body.len() > LIMIT {
            if !line.ends_with(b"\n") {
                input.skip_until(b'\n')?;
            }
            error(Value::Null, -32600, "Request exceeds 1 MiB")
        } else if let Ok(request) = serde_json::from_slice::<Value>(body) {
            let id = &request["id"];
            match request["method"].as_str() {
                _ if request["jsonrpc"] != "2.0" || !request["method"].is_string() => {
                    error(id.clone(), -32600, "Invalid request")
                }
                Some("notifications/cancelled") => continue,
                _ if request.get("id").is_none() => continue,
                _ if !(id.is_string() || id.is_number() || id.is_null()) => {
                    error(Value::Null, -32600, "Invalid request ID")
                }
                Some("tools/call") => {
                    return execute(worker, node, electron, bootstrap, line, input)
                }
                Some("initialize") => {
                    let version = protocol_version(&discovery, &request);
                    json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":discovery["serverInfo"]}})
                }
                Some("ping") => json!({"jsonrpc":"2.0","id":id,"result":{}}),
                Some("tools/list") => {
                    json!({"jsonrpc":"2.0","id":id,"result":{"tools":discovery["tools"]}})
                }
                _ => error(id.clone(), -32601, "Method not found"),
            }
        } else {
            error(Value::Null, -32700, "Parse error")
        };
        let mut output = io::stdout().lock();
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}

fn protocol_version<'a>(discovery: &'a Value, request: &'a Value) -> &'a str {
    let requested = request["params"]["protocolVersion"]
        .as_str()
        .filter(|value| !value.is_empty());
    if let Some(supported) = discovery["protocolVersions"].as_array() {
        return requested
            .filter(|version| {
                supported
                    .iter()
                    .any(|value| value.as_str() == Some(*version))
            })
            .or_else(|| supported.first().and_then(Value::as_str))
            .unwrap_or("2024-11-05");
    }
    requested.unwrap_or("2024-11-05")
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn execute(
    worker: OsString,
    node: OsString,
    electron: bool,
    bootstrap: Option<OsString>,
    first: Vec<u8>,
    mut input: BufReader<io::Stdin>,
) -> io::Result<()> {
    let (node, electron, bootstrap) = resolve_worker_launch(
        node,
        electron,
        bootstrap,
        std::env::var_os("WEWORK_NODE_PATH"),
        std::env::var("WEWORK_NODE_RUNTIME_KIND").ok(),
        std::env::var_os("WEWORK_RUNTIME_BIN"),
    );
    let mut command = Command::new(node);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    if electron {
        command
            .env("ELECTRON_RUN_AS_NODE", "1")
            .arg("--expose-internals");
        if let Some(path) = bootstrap {
            command.arg("--require").arg(path);
        }
    }
    let mut child = command.arg(worker).stdin(Stdio::piped()).spawn()?;
    let mut pipe = child.stdin.take().expect("piped worker stdin");
    // Forward the triggering call exactly once and retain any already-buffered cancellation.
    // EOF (including relay termination) closes the pipe and aborts active worker requests.
    thread::spawn(move || -> io::Result<()> {
        pipe.write_all(&first)?;
        io::copy(&mut input, &mut pipe)?;
        Ok(())
    });
    if child.wait()?.success() {
        Ok(())
    } else {
        Err(io::Error::other("MCP worker exited unsuccessfully"))
    }
}

fn resolve_worker_launch(
    fallback_node: OsString,
    fallback_electron: bool,
    fallback_bootstrap: Option<OsString>,
    env_node: Option<OsString>,
    env_runtime_kind: Option<String>,
    env_runtime_bin: Option<OsString>,
) -> (OsString, bool, Option<OsString>) {
    if let Some(node) = env_node.filter(|value| {
        let path = Path::new(value);
        path.is_absolute() && path.is_file()
    }) {
        let electron = env_runtime_kind.as_deref() == Some("electron");
        let bootstrap = if electron {
            env_runtime_bin
                .filter(|value| !value.is_empty())
                .map(|bin| {
                    PathBuf::from(bin)
                        .join("electron-node-bootstrap.cjs")
                        .into_os_string()
                })
        } else {
            None
        };
        return (node, electron, bootstrap);
    }
    let fallback_path = Path::new(&fallback_node);
    if fallback_path.is_absolute() && !fallback_path.is_file() {
        let shim_name = if cfg!(windows) { "node.cmd" } else { "node" };
        if let Some(shim) = fallback_bootstrap
            .as_deref()
            .and_then(|bootstrap| Path::new(bootstrap).parent())
            .map(|dir| dir.join(shim_name))
            .filter(|path| path.is_file())
        {
            return (shim.into_os_string(), false, None);
        }
        return (OsString::from("node"), false, None);
    }
    (fallback_node, fallback_electron, fallback_bootstrap)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_launch_prefers_live_env_and_recovers_when_slot_executable_is_pruned() {
        let base =
            std::env::temp_dir().join(format!("wegent-image-mcp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let runtime_bin = base.join("runtime/bin");
        fs::create_dir_all(&runtime_bin).unwrap();
        let live_node = base.join("live-node");
        let stale_node = base.join("pruned-slot/WeWork.exe");
        let bootstrap = runtime_bin.join("electron-node-bootstrap.cjs");
        let shim_name = if cfg!(windows) { "node.cmd" } else { "node" };
        let shim = runtime_bin.join(shim_name);
        fs::write(&live_node, b"node").unwrap();
        fs::write(&bootstrap, b"").unwrap();
        fs::write(&shim, b"").unwrap();

        let (node, electron, resolved_bootstrap) = resolve_worker_launch(
            stale_node.clone().into_os_string(),
            true,
            Some(bootstrap.clone().into_os_string()),
            Some(live_node.clone().into_os_string()),
            Some("electron".to_owned()),
            Some(runtime_bin.clone().into_os_string()),
        );
        assert_eq!(PathBuf::from(node), live_node);
        assert!(electron);
        assert_eq!(
            resolved_bootstrap.map(PathBuf::from),
            Some(bootstrap.clone())
        );

        let (node, electron, resolved_bootstrap) = resolve_worker_launch(
            stale_node.into_os_string(),
            true,
            Some(bootstrap.into_os_string()),
            None,
            None,
            None,
        );
        assert_eq!(PathBuf::from(node), shim);
        assert!(!electron);
        assert_eq!(resolved_bootstrap, None);

        let _ = fs::remove_dir_all(&base);
    }
}
