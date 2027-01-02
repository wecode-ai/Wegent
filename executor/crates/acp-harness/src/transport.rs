// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, ffi::OsString, io, path::Path, process::Stdio, sync::Arc, time::Duration};

use serde_json::{json, Value};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    time::timeout,
};
use wegent_subprocess::{
    line_reader::LineReader, macos_readonly, spawn_program_parts, GroupedChild,
};

use crate::{AcpError, Launch, ReadOnlyProcess, ReadOnlyProfile};

const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const BASE_ENVIRONMENT: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "COMSPEC",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
];

pub(crate) struct Transport {
    pub(super) host: Option<super::host::Host>,
    pub(super) next_input_id: u64,
    pub(super) profile: super::SessionProfile,
    pub(super) input_handler: Option<std::sync::Weak<super::requests::Handler>>,
    child: Option<GroupedChild>,
    stdout: LineReader<BufReader<ChildStdout>>,
    stdin: ChildStdin,
    next_id: u64,
    pub(crate) signed_out: bool,
}

impl Transport {
    pub(crate) fn spawn(launch: &Launch) -> Result<Self, AcpError> {
        let mut command = match &launch.read_only {
            Some(protection) => read_only_command(launch, protection).map_err(AcpError::Launch)?,
            None => ordinary_command(launch),
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = GroupedChild::spawn(&mut command).map_err(AcpError::Launch)?;
        let stdout = child.take_stdout().expect("piped ACP stdout");
        let stdin = child.take_stdin().expect("piped ACP stdin");
        Ok(Self {
            child: Some(child),
            host: None,
            next_input_id: 0,
            profile: launch.profile,
            input_handler: launch.input_handler.as_ref().map(Arc::downgrade),
            stdout: LineReader::new(BufReader::new(stdout)),
            stdin,
            next_id: 0,
            signed_out: false,
        })
    }

    pub(crate) async fn send(&mut self, frame: Value) -> Result<(), AcpError> {
        let mut bytes = serde_json::to_vec(&frame)?;
        if bytes.len() >= MAX_FRAME_BYTES {
            return Err(AcpError::InvalidResponse(
                "frame exceeds the ACP transport limit",
            ));
        }
        bytes.push(b'\n');
        timeout(WRITE_TIMEOUT, self.stdin.write_all(&bytes))
            .await
            .map_err(|_| AcpError::Timeout("writing to the agent"))??;
        Ok(())
    }

    pub(crate) async fn request(&mut self, method: &str, params: Value) -> Result<u64, AcpError> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}))
            .await?;
        Ok(id)
    }

    pub(crate) async fn read_text_line(
        &mut self,
        limit: usize,
    ) -> Result<Option<String>, AcpError> {
        let mut line = String::new();
        let count = self.stdout.read_bounded_line(&mut line, limit).await?;
        Ok((count > 0).then_some(line))
    }

    pub(crate) async fn write_text_line(&mut self, text: &str) -> Result<(), AcpError> {
        let line = format!("{text}\n");
        timeout(WRITE_TIMEOUT, self.stdin.write_all(line.as_bytes()))
            .await
            .map_err(|_| AcpError::Timeout("writing to the agent"))??;
        Ok(())
    }

    pub(crate) async fn close_stdin(&mut self) -> Result<(), AcpError> {
        Ok(self.stdin.shutdown().await?)
    }

    pub(crate) async fn wait_for_success(&mut self) -> Result<bool, AcpError> {
        let child = self.child.as_mut().ok_or(AcpError::Closed)?;
        Ok(child.wait_and_terminate_group().await?.success())
    }

    pub(crate) async fn read(&mut self) -> Result<Value, AcpError> {
        let line = self.read_text_line(MAX_FRAME_BYTES).await?.ok_or_else(|| {
            io::Error::new(io::ErrorKind::UnexpectedEof, "ACP agent closed stdout")
        })?;
        let frame: Value = serde_json::from_str(&line)?;
        if frame["jsonrpc"] != "2.0" {
            return Err(AcpError::InvalidResponse("expected JSON-RPC 2.0"));
        }
        Ok(frame)
    }

    pub(crate) async fn reply(&mut self, id: Value, result: Value) -> Result<(), AcpError> {
        self.send(json!({"jsonrpc":"2.0", "id": id, "result":result}))
            .await
    }

    pub(crate) async fn reject(&mut self, id: Value, code: i64) -> Result<(), AcpError> {
        let message = match code {
            -32602 => "Invalid params",
            -32800 => "Request cancelled",
            -32000 => "Host resource busy",
            -32001 => "Operation denied",
            -32002 => "Resource not found",
            -32603 => "Host operation failed",
            _ => "Method not found",
        };
        self.send(json!({"jsonrpc":"2.0", "id":id, "error":{"code":code, "message":message}}))
            .await
    }

    pub(crate) fn is_open(&self) -> bool {
        self.child.is_some()
    }

    pub(crate) fn close(&mut self) {
        self.host = None;
        drop(self.child.take());
    }
}

pub(crate) fn ordinary_command(launch: &Launch) -> Command {
    let (program, prefix) = spawn_program_parts(&launch.program);
    let mut command = Command::new(program);
    command
        .args(prefix)
        .args(&launch.args)
        .current_dir(&launch.cwd)
        .env_clear()
        .envs(
            BASE_ENVIRONMENT
                .iter()
                .filter_map(|key| env::var_os(key).map(|value| (*key, value))),
        )
        .envs(&launch.env);
    command
}

fn read_only_command(launch: &Launch, protection: &ReadOnlyProcess) -> io::Result<Command> {
    let workspace = &launch.cwd;
    let private_root = &protection.private_state_root;
    if !workspace.is_absolute()
        || workspace.canonicalize()? != *workspace
        || workspace.starts_with(private_root)
        || private_root.starts_with(workspace)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a canonical workspace separate from private ACP state",
        ));
    }
    let mut command = match &protection.profile {
        ReadOnlyProfile::Generic(env) => {
            let args = launch.args.iter().map(OsString::from).collect::<Vec<_>>();
            let mut command =
                macos_readonly::command(Path::new(&launch.program), &args, private_root)?;
            command.env_clear().envs(env);
            command
        }
        ReadOnlyProfile::OpenCode { executable } => {
            let args = ["acp", "--hostname", "127.0.0.1"].map(OsString::from);
            let mut command = macos_readonly::opencode_command(executable, &args, private_root)?;
            command.env_clear().envs([
                ("OPENCODE_PURE", "1"),
                ("OPENCODE_DISABLE_PROJECT_CONFIG", "1"),
                ("OPENCODE_DISABLE_DEFAULT_PLUGINS", "1"),
                ("OPENCODE_DISABLE_EXTERNAL_SKILLS", "1"),
                ("OPENCODE_DISABLE_CLAUDE_CODE", "1"),
                ("OPENCODE_DISABLE_LSP_DOWNLOAD", "1"),
                ("OPENCODE_DISABLE_AUTOUPDATE", "true"),
            ]);
            command
        }
    };
    macos_readonly::pin_workspace(
        &mut command,
        workspace,
        Arc::clone(&protection.workspace_directory),
    )?;
    command
        .env("HOME", private_root)
        .env("TMPDIR", private_root)
        .env("TMP", private_root)
        .env("TEMP", private_root)
        .env("XDG_CONFIG_HOME", private_root.join("config"))
        .env("XDG_DATA_HOME", private_root.join("data"))
        .env("XDG_CACHE_HOME", private_root.join("cache"))
        .env("XDG_STATE_HOME", private_root.join("state"))
        .env("PATH", "/usr/bin:/bin");
    Ok(command)
}
