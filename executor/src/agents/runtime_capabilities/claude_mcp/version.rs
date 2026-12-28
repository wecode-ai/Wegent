// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::process::CommandSpec;
#[cfg(unix)]
use std::{fs, path::Path};

pub(in crate::agents::runtime_capabilities) async fn validate_role_runtime(
    spec: &CommandSpec,
) -> Result<(), String> {
    // Older runtimes accept the role definition but do not enforce MCP exclusions.
    let (program, prefix) = crate::process::spawn_program_parts(spec.program());
    #[cfg(unix)]
    let identity = prefix
        .is_empty()
        .then(|| native_executable(&program))
        .flatten();
    #[cfg(unix)]
    if identity.as_ref().is_some_and(|identity| {
        VERIFIED_CLAUDE
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            == Some(identity)
    }) {
        return Ok(());
    }
    let mut command = tokio::process::Command::new(&program);
    crate::process::hide_windows_console(&mut command);
    // Match the session's search path without passing its credentials to the probe.
    let paths = wegent_subprocess::environment::merge_process_environment(
        [
            "PATH",
            "WEWORK_RUNTIME_BIN",
            "WEGENT_EXTRA_PATHS",
            "HOME",
            "USERPROFILE",
            "SYSTEMROOT",
            "WINDIR",
            "PATHEXT",
        ]
        .into_iter()
        .filter_map(|key| {
            let value = spec
                .envs()
                .get(key)
                .cloned()
                .or_else(|| std::env::var(key).ok())?;
            Some((key.to_owned(), value))
        }),
    );
    if let Some(cwd) = spec.current_dir() {
        command.current_dir(cwd);
    }
    command
        .args(prefix)
        .arg("--version")
        .env_clear()
        .envs(paths)
        .kill_on_drop(true);
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), command.output()).await;
    if result.is_ok_and(|output| {
        output.is_ok_and(|output| {
            output.status.success()
                && supports_mcp_exclusions(&String::from_utf8_lossy(&output.stdout))
        })
    }) {
        #[cfg(unix)]
        if identity.is_some() && identity == native_executable(&program) {
            *VERIFIED_CLAUDE
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = identity;
        }
        return Ok(());
    }
    Err("ClaudeCode Coordinate MCP roles require ClaudeCode 2.1.310 or later".into())
}

#[cfg(unix)]
#[derive(PartialEq, Eq)]
struct NativeExecutable {
    program: std::path::PathBuf,
    device: u64,
    inode: u64,
    changed: (i64, i64),
}

#[cfg(unix)]
static VERIFIED_CLAUDE: std::sync::Mutex<Option<NativeExecutable>> = std::sync::Mutex::new(None);

#[cfg(unix)]
fn native_executable(program: &Path) -> Option<NativeExecutable> {
    use std::{
        io::Read,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
    };

    if !program.is_absolute() {
        return None;
    }
    let mut file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(program)
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mut magic = [0; 4];
    file.read_exact(&mut magic).ok()?;
    // A shell or npm shim can resolve another executable without itself changing.
    if !matches!(
        magic,
        [0x7f, b'E', b'L', b'F']
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xca, 0xfe, 0xba, 0xbf]
    ) {
        return None;
    }
    Some(NativeExecutable {
        program: program.to_owned(),
        device: metadata.dev(),
        inode: metadata.ino(),
        changed: (metadata.ctime(), metadata.ctime_nsec()),
    })
}

#[cfg(all(test, unix))]
#[test]
fn probe_identity_changes_when_the_binary_is_replaced() {
    let directory = tempfile::tempdir().unwrap();
    let program = directory.path().join("claude");
    fs::write(&program, [0x7f, b'E', b'L', b'F']).unwrap();
    let original = native_executable(&program).unwrap();
    let alternative_path = directory.path().join("different-launcher-name");
    fs::hard_link(&program, &alternative_path).unwrap();
    assert!(native_executable(&alternative_path) != native_executable(&program));
    let replacement = directory.path().join("replacement");
    fs::write(&replacement, [0x7f, b'E', b'L', b'F']).unwrap();
    fs::rename(&replacement, &program).unwrap();
    assert!(native_executable(&program).is_some_and(|next| next != original));
    fs::write(&program, "#!/bin/sh\n").unwrap();
    assert!(native_executable(&program).is_none());
}

pub(super) fn supports_mcp_exclusions(output: &str) -> bool {
    let Some(version) = output.split_whitespace().next() else {
        return false;
    };
    let mut parts = version.split('.').map(str::parse::<u64>);
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(Ok(major)), Some(Ok(minor)), Some(Ok(patch)), None) => {
            (major, minor, patch) >= (2, 1, 310)
        }
        _ => false,
    }
}
