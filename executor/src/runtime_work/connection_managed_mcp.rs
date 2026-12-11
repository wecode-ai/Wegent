//! Run the DSH MCP client in an Executor-owned process, outside connection plugin code.
use super::connection_managed_plugins::{ManagedInstallation, ManagedPlugins};
use crate::local::app_ipc::AppIpcError;
use crate::local::plugin_import::PluginAccountScope;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncWrite, AsyncWriteExt, BufReader};
use wegent_subprocess::{line_reader::LineReader, GroupedChild};

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

struct Prepared {
    installation: ManagedInstallation,
    servers: Value,
}

async fn prepare(payload: &Value, account: Option<Value>) -> Result<Option<Prepared>, AppIpcError> {
    let managed = ManagedPlugins::load(account).await?;
    let Some(plugin) = managed.lookup(&payload["source"]) else {
        return Ok(None);
    };
    let plugin = plugin?;
    plugin.match_version(&payload["expectedVersion"])?;
    let root = managed.resolve(&plugin)?;
    let selected = payload["server"]
        .as_str()
        .filter(|_| payload["operation"] == "callTool");
    let mut servers = super::connection_mcp_servers::read_servers(&root, selected).await?;
    for server in servers
        .as_object_mut()
        .into_iter()
        .flat_map(|servers| servers.values_mut())
    {
        let names = server["envVars"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(
                server["envHeaders"]
                    .as_object()
                    .into_iter()
                    .flat_map(|headers| headers.values()),
            )
            .chain(std::iter::once(&server["bearerTokenEnvVar"]))
            .filter_map(Value::as_str);
        let bindings = names
            .filter_map(|name| {
                std::env::var(name)
                    .ok()
                    .map(|value| (name.to_owned(), Value::String(value)))
            })
            .collect::<serde_json::Map<_, _>>();
        if !bindings.is_empty() {
            server["environmentValues"] = Value::Object(bindings);
        }
    }
    Ok(Some(Prepared {
        installation: managed.installation(&plugin)?,
        servers,
    }))
}

pub(super) async fn read(
    payload: &Value,
    grant: &Value,
    live_grant: bool,
    account: &(impl Fn() -> Option<Value> + Sync),
) -> Result<Option<Value>, AppIpcError> {
    super::connection_mcp::validate_request(payload)?;
    if grant["cliReadTools"].is_object() && grant["mcpRead"] != true {
        return Err(denied());
    }
    let Some(prepared) = prepare(payload, account()).await? else {
        return Ok(None);
    };
    let revalidate = async {
        if live_grant {
            let current = super::connection_host::declared_dependency(
                payload["providerId"].as_str().ok_or_else(denied)?,
                &payload["source"],
                payload["dependencyAlias"].as_str(),
            )?;
            if &current != grant {
                return Err(denied());
            }
        }
        let current = prepare(payload, account()).await?.ok_or_else(denied)?;
        if current.installation.id != prepared.installation.id
            || current.installation.account != prepared.installation.account
            || current.installation.checksum != prepared.installation.checksum
            || current.servers != prepared.servers
        {
            return Err(denied());
        }
        Ok(())
    };
    let owner =
        serde_json::from_value(prepared.installation.account.clone()).map_err(|_| denied())?;
    let input = json!({
        "servers": prepared.servers,
        "operation": payload["operation"],
        "server": payload["server"],
        "tool": payload["tool"],
        "arguments": payload["arguments"],
        "readTools": grant["readTools"],
    });
    tokio::time::timeout(
        Duration::from_secs(45),
        run_worker(owner, input, revalidate),
    )
    .await
    .map_err(|_| AppIpcError::new("connection_mcp_timeout", "Background MCP request timed out"))?
    .map(Some)
}

async fn run_worker(
    owner: PluginAccountScope,
    input: Value,
    revalidate: impl std::future::Future<Output = Result<(), AppIpcError>>,
) -> Result<Value, AppIpcError> {
    let mut command = super::connection_service::managed_mcp_command(&owner).map_err(|_| {
        AppIpcError::new(
            "connection_mcp_unavailable",
            "Managed MCP runtime is unavailable",
        )
    })?;
    let mut child = GroupedChild::spawn(&mut command).map_err(|_| failed())?;
    let mut stdin = child.take_stdin().ok_or_else(failed)?;
    let mut output = LineReader::new(BufReader::new(child.take_stdout().ok_or_else(failed)?));
    let requires_permission = input["operation"] == "callTool";
    write_frame(&mut stdin, json!({"kind":"request","input":input})).await?;
    let mut result = read_frame(&mut output).await?;
    if result["kind"] == "beforeCall" && requires_permission {
        revalidate.await?;
        write_frame(&mut stdin, json!({"kind":"continue"})).await?;
        result = read_frame(&mut output).await?;
    } else if requires_permission && result["kind"] != "error" {
        return Err(failed());
    }
    drop(stdin);
    if !child
        .wait_and_terminate_group()
        .await
        .map_err(|_| failed())?
        .success()
    {
        return Err(failed());
    }
    match result["kind"].as_str() {
        Some("result") => result.get_mut("value").map(Value::take).ok_or_else(failed),
        Some("error") => Err(worker_error(&result["code"])),
        _ => Err(failed()),
    }
}

async fn write_frame(
    stdin: &mut (impl AsyncWrite + Unpin),
    frame: Value,
) -> Result<(), AppIpcError> {
    let mut frame = serde_json::to_vec(&frame).map_err(|_| failed())?;
    if frame.len() >= MAX_FRAME_BYTES {
        return Err(failed());
    }
    frame.push(b'\n');
    stdin.write_all(&frame).await.map_err(|_| failed())
}

async fn read_frame(
    output: &mut LineReader<impl tokio::io::AsyncBufRead + Unpin>,
) -> Result<Value, AppIpcError> {
    let mut frame = String::new();
    let count = output
        .read_bounded_line(&mut frame, MAX_FRAME_BYTES)
        .await
        .map_err(|_| failed())?;
    if count == 0 || !frame.ends_with('\n') {
        return Err(failed());
    }
    serde_json::from_str(&frame).map_err(|_| failed())
}

fn worker_error(code: &Value) -> AppIpcError {
    match code.as_str() {
        Some("connection_tool_denied") => denied(),
        Some("connection_interaction_required") | Some("connection_auth_required") => {
            AppIpcError::new(
                "connection_auth_required",
                "The MCP server requires authorization",
            )
        }
        Some("connection_mcp_catalog_failed") => {
            AppIpcError::new("connection_mcp_catalog_failed", "Cannot discover MCP tools")
        }
        Some("connection_mcp_timeout") => {
            AppIpcError::new("connection_mcp_timeout", "Background MCP request timed out")
        }
        Some("request_cancelled") => {
            AppIpcError::new("request_cancelled", "Connection read cancelled")
        }
        _ => failed(),
    }
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "connection_tool_denied",
        "MCP tool authorization is unavailable",
    )
}

fn failed() -> AppIpcError {
    AppIpcError::new("connection_mcp_failed", "Managed MCP request failed")
}

#[cfg(test)]
mod tests;
