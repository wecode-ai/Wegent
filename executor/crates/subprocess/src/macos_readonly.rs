//! Launch a child under the macOS read-only filesystem policy.

use std::{ffi::OsString, io, path::Path};

use tokio::process::Command;

/// Construct a process whose filesystem writes are limited to a private state directory.
///
/// The host must keep the canonical state root and its contents private for the
/// process lifetime. They must be disjoint from the workspace and free of
/// pre-existing hard links to external files. Do not inherit writable file
/// descriptors to files outside that directory. The executable must come from
/// a trusted installation. The profile preserves the host's network policy.
pub fn command(
    executable: &Path,
    args: &[OsString],
    private_state_root: &Path,
) -> io::Result<Command> {
    sandboxed_command(executable, args, private_state_root, false)
}

/// Run OpenCode with only its canonical executable allowed.
pub fn opencode_command(
    executable: &Path,
    args: &[OsString],
    private_state_root: &Path,
) -> io::Result<Command> {
    sandboxed_command(executable, args, private_state_root, true)
}

#[cfg(target_os = "macos")]
fn sandboxed_command(
    executable: &Path,
    args: &[OsString],
    private_state_root: &Path,
    opencode: bool,
) -> io::Result<Command> {
    use std::os::unix::fs::MetadataExt;

    const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";
    if !Path::new(SANDBOX_EXEC).is_file() {
        return Err(unsupported());
    }
    validate_canonical_path(executable)?;
    validate_canonical_path(private_state_root)?;
    let state = private_state_root.metadata()?;
    // SAFETY: geteuid has no preconditions or arguments.
    let owner = unsafe { libc::geteuid() };
    if !executable.is_file()
        || executable.starts_with(private_state_root)
        || !state.is_dir()
        || state.uid() != owner
        || state.mode() & 0o777 != 0o700
    {
        return Err(invalid_path());
    }
    let root = path_literal(private_state_root)?;
    let mut profile = format!(
        r#"(version 1)(allow default)(deny file-write*)(deny file-link)
         (allow file-write* (subpath "{root}"))(allow file-write* (literal "/dev/null"))"#
    );
    if opencode {
        let executable = path_literal(executable)?;
        profile.push_str(&format!(
            r#"(deny file-read-data (subpath "/Library/Managed Preferences"))
               (deny process-exec)(allow process-exec (literal "{executable}"))"#
        ));
    }
    let mut command = Command::new(SANDBOX_EXEC);
    command
        .arg("-p")
        .arg(profile)
        .arg("--")
        .arg(executable)
        .args(args);
    Ok(command)
}

#[cfg(not(target_os = "macos"))]
fn sandboxed_command(_: &Path, _: &[OsString], _: &Path, _: bool) -> io::Result<Command> {
    Err(unsupported())
}

#[cfg(target_os = "macos")]
fn path_literal(path: &Path) -> io::Result<String> {
    let path = path
        .to_str()
        .filter(|path| !path.chars().any(char::is_control))
        .ok_or_else(invalid_path)?;
    Ok(path.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(target_os = "macos")]
fn validate_canonical_path(path: &Path) -> io::Result<()> {
    if !path.is_absolute() || path.canonicalize()?.as_os_str() != path.as_os_str() {
        return Err(invalid_path());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn invalid_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "Expected a canonical executable and a canonical private state directory",
    )
}

fn unsupported() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "The macOS read-only process launcher is unavailable",
    )
}

#[cfg(unix)]
pub fn pin_workspace(
    command: &mut Command,
    workspace: &Path,
    directory: std::sync::Arc<std::fs::File>,
) -> io::Result<()> {
    use std::os::{fd::AsRawFd, unix::fs::MetadataExt};

    let opened = directory.metadata()?;
    let named = workspace.metadata()?;
    if !opened.is_dir() || (opened.dev(), opened.ino()) != (named.dev(), named.ino()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Protected workspace changed before launch",
        ));
    }
    // SAFETY: fchdir is async-signal-safe and the open directory outlives spawn.
    unsafe {
        command.pre_exec(move || {
            if libc::fchdir(directory.as_raw_fd()) == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        });
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn pin_workspace(
    _: &mut Command,
    _: &Path,
    _: std::sync::Arc<std::fs::File>,
) -> io::Result<()> {
    Err(unsupported())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::{
            fs::{symlink, PermissionsExt},
            process::CommandExt,
        },
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };

    #[test]
    fn opencode_policy_blocks_other_executables() {
        let state = tempfile::tempdir().unwrap();
        fs::set_permissions(state.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let shell = Path::new("/bin/bash").canonicalize().unwrap();
        let args = [
            "-c".into(),
            "if /usr/bin/true 2>/dev/null; then exit 1; fi; printf restricted".into(),
        ];
        let output = opencode_command(&shell, &args, &state.path().canonicalize().unwrap())
            .unwrap()
            .into_std()
            .output()
            .unwrap();
        assert!(output.status.success(), "{:?}", output);
        assert_eq!(output.stdout, b"restricted");
    }

    #[test]
    fn filesystem_policy_applies_to_child_processes() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir_in(temp.path()).unwrap();
        let state = tempfile::Builder::new()
            .prefix(r#"state "dir\name"#)
            .tempdir_in(temp.path())
            .unwrap();
        fs::set_permissions(state.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let outside = workspace.path().join("existing");
        fs::write(&outside, "unchanged").unwrap();
        symlink(&outside, state.path().join("link")).unwrap();
        let shell = Path::new("/bin/sh").canonicalize().unwrap();
        let args = [
            "-c".into(),
            r#"
                set -eu
                printf sink >/dev/null
                /bin/sh -c 'printf child > "$1/child"' sh "$1"
                if /bin/sh -c 'printf changed > "$1"' sh "$2" 2>/dev/null; then exit 1; fi
                if (printf changed > "$1/link") 2>/dev/null; then exit 2; fi
                if /bin/ln "$2" "$1/hard-link" 2>/dev/null; then exit 3; fi
                if /bin/ln "$1/child" "$1/inside-link" 2>/dev/null; then exit 4; fi
            "#
            .into(),
            "readonly-test".into(),
            state.path().as_os_str().to_owned(),
            outside.as_os_str().to_owned(),
        ];
        let mut child = command(&shell, &args, &state.path().canonicalize().unwrap())
            .unwrap()
            .into_std()
            .process_group(0)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= deadline {
                // SAFETY: try_wait did not reap the child, and it owns this process group.
                unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
                let _ = child.wait();
                panic!("read-only process did not exit within the test deadline");
            }
            thread::sleep(Duration::from_millis(10));
        };
        assert!(status.success(), "{status}");
        assert_eq!(fs::read(state.path().join("child")).unwrap(), b"child");
        assert_eq!(fs::read(outside).unwrap(), b"unchanged");
    }
}
