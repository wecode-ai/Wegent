// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared native git runner and environment rules.
//!
//! Native git callers across the executor (`git_commands`, commit-message
//! generation, turn-file-changes) must agree on how git is spawned: directly
//! with argv (never through `bash`), with a bounded timeout, with output
//! truncation reporting, and with an environment that cannot be hijacked by
//! ambient git repository-selector variables from the parent process.

use std::{collections::HashMap, path::Path, process::Stdio, sync::Arc, time::Duration};

use tokio::{io::AsyncWriteExt, process::Command, time};

use crate::process::{hide_windows_console, ProcessTreeGuard};

/// Environment variables that can redirect git away from the workspace the
/// caller explicitly targets. Device and runtime commands always pass an
/// explicit workspace, so ambient values must not make git read another
/// repository or apply injected configuration.
pub const LOCAL_GIT_ENV_KEYS: &[&str] = &[
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

/// Keep Git discovery and the child process on the same workspace-independent PATH.
pub struct GitEnvironment<'a> {
    values: &'a HashMap<String, String>,
    path: Option<std::ffi::OsString>,
    #[cfg(windows)]
    launch: tokio::sync::OnceCell<(std::path::PathBuf, Vec<String>)>,
}

impl<'a> GitEnvironment<'a> {
    pub fn new(values: &'a HashMap<String, String>) -> std::io::Result<Self> {
        let path = values.get("PATH");
        #[cfg(windows)]
        let path = path.or_else(|| {
            values
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
                .map(|(_, v)| v)
        });
        let path = path
            .map(|value| {
                let paths = std::env::split_paths(value).filter(|path| path.is_absolute());
                let path = std::env::join_paths(paths).map_err(|error| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, error)
                })?;
                // An empty PATH entry also searches the working directory.
                if path.is_empty() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "Git requires an absolute directory in PATH",
                    ));
                }
                Ok(path)
            })
            .transpose()?;
        Ok(Self {
            values,
            path,
            #[cfg(windows)]
            launch: tokio::sync::OnceCell::new(),
        })
    }

    pub async fn command(&self) -> std::io::Result<Command> {
        #[cfg(windows)]
        let mut command = {
            // PATH can include network drives. Resolve once per operation, off the async worker.
            let (program, prefix) = self
                .launch
                .get_or_try_init(|| {
                    let path = self.path.clone();
                    tokio::task::spawn_blocking(move || {
                        crate::process::spawn_program_parts_with_path("git", path.as_deref())
                    })
                })
                .await
                .map_err(std::io::Error::other)?;
            let mut command = Command::new(program);
            command.args(prefix);
            command
        };
        #[cfg(not(windows))]
        let mut command = Command::new("git");
        hide_windows_console(&mut command);
        self.apply(&mut command);
        Ok(command)
    }

    pub fn apply(&self, command: &mut Command) {
        command.env_clear().envs(self.values);
        if let Some(path) = &self.path {
            command.env("PATH", path);
        }
        clear_local_git_env(command.as_std_mut());
    }
}

/// Remove git repository-selector variables from a synchronous child command.
pub fn clear_local_git_env(command: &mut std::process::Command) {
    for key in LOCAL_GIT_ENV_KEYS {
        command.env_remove(key);
    }
}

/// Captured output of one git invocation.
#[derive(Debug, Clone)]
pub struct GitCapture {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub success: bool,
    pub truncated: bool,
}

/// Spawn or timeout failure for a git invocation.
#[derive(Debug, Clone)]
pub struct GitRunError {
    pub message: String,
    pub timed_out: bool,
}

enum DirectoryMode {
    Shared,
    Exclusive,
}

struct GitProcess {
    // The guard must see the tree before dropping Child kills the root.
    tree: ProcessTreeGuard,
    child: tokio::process::Child,
    attached: std::io::Result<()>,
}

enum DirectoryGuard {
    Read {
        _guards: Vec<tokio::sync::OwnedRwLockReadGuard<()>>,
    },
    Remove {
        _guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    },
}

/// Run Git with directory ownership lasting through process exit and cancellation.
pub async fn run_git_capture(
    args: &[String],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<GitCapture, GitRunError> {
    GitEnvironment::new(env)
        .map_err(|error| git_error(error.to_string(), false))?
        .capture(args, cwd, timeout, max_output_bytes)
        .await
}

impl GitEnvironment<'_> {
    pub async fn capture(
        &self,
        args: &[String],
        cwd: Option<&Path>,
        timeout: Duration,
        max_output_bytes: usize,
    ) -> Result<GitCapture, GitRunError> {
        capture_git(
            args,
            None,
            cwd,
            self,
            timeout,
            max_output_bytes,
            DirectoryMode::Shared,
        )
        .await
    }
}

/// Bridge synchronous discovery to the shared bounded runner, including inside Tokio workers.
pub fn run_git_capture_blocking(
    args: &[String],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<GitCapture, GitRunError> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("git-capture".to_owned())
            .spawn_scoped(scope, || {
                let runtime = blocking_git_runtime()?;
                runtime.block_on(run_git_capture(args, cwd, env, timeout, max_output_bytes))
            })
            .map_err(|error| git_error(error.to_string(), false))?
            .join()
            .map_err(|_| git_error("Git capture worker panicked", false))?
    })
}

fn blocking_git_runtime() -> Result<&'static tokio::runtime::Runtime, GitRunError> {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    if let Some(runtime) = RUNTIME.get() {
        return Ok(runtime);
    }
    // Pipe readers must retain directory ownership after the synchronous caller returns.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .map_err(|error| git_error(error.to_string(), false))?;
    Ok(RUNTIME.get_or_init(|| runtime))
}

/// Directory removal must exclude concurrent Git users through process and pipe cleanup.
pub async fn run_git_capture_for_removal(
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<GitCapture, GitRunError> {
    capture_git(
        args,
        None,
        Some(cwd),
        &GitEnvironment::new(env).map_err(|error| git_error(error.to_string(), false))?,
        timeout,
        max_output_bytes,
        DirectoryMode::Exclusive,
    )
    .await
}

pub async fn run_git_capture_with_input(
    args: &[String],
    input: &[u8],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<GitCapture, GitRunError> {
    capture_git(
        args,
        Some(input),
        cwd,
        &GitEnvironment::new(env).map_err(|error| git_error(error.to_string(), false))?,
        timeout,
        max_output_bytes,
        DirectoryMode::Shared,
    )
    .await
}

async fn capture_git(
    args: &[String],
    input: Option<&[u8]>,
    cwd: Option<&Path>,
    env: &GitEnvironment<'_>,
    timeout: Duration,
    max_output_bytes: usize,
    mode: DirectoryMode,
) -> Result<GitCapture, GitRunError> {
    let deadline = time::Instant::now() + timeout;
    let access = match cwd {
        Some(path) => Some(
            time::timeout_at(deadline, async {
                match mode {
                    DirectoryMode::Shared => crate::workspace_lifetime::use_directory(path)
                        .await
                        .map(|guards| DirectoryGuard::Read { _guards: guards }),
                    DirectoryMode::Exclusive => {
                        crate::workspace_lifetime::remove_directory_async(path)
                            .await
                            .map(|guard| DirectoryGuard::Remove { _guard: guard })
                    }
                }
            })
            .await
            .map_err(|_| git_error("Git workspace access timed out", true))?
            .map_err(|error| git_error(error, false))?,
        ),
        None => None,
    };
    let mut command = time::timeout_at(deadline, env.command())
        .await
        .map_err(|_| git_error("Git executable lookup timed out", true))?
        .map_err(|error| git_error(error.to_string(), false))?;
    command.args(args);
    if let Some(path) = cwd {
        command.current_dir(path);
    }
    command.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut tree = ProcessTreeGuard::prepare_child(&mut command)
        .map_err(|error| git_error(error.to_string(), false))?;
    let child = command
        .spawn()
        .map_err(|error| git_error(error.to_string(), false))?;
    let attached = tree.attach_child(&child);
    let (cancellation, cancelled) = tokio::sync::oneshot::channel();
    // Dropping the caller signals the owner, which kills and reaps the process
    // before releasing its directory. A dropped wait_with_output cannot do that.
    let result = tokio::spawn(supervise_git(
        GitProcess {
            child,
            tree,
            attached,
        },
        access,
        cwd.map(Path::to_path_buf),
        input.map(Vec::from),
        deadline,
        max_output_bytes,
        cancelled,
    ))
    .await
    .map_err(|error| git_error(error.to_string(), false))?;
    drop(cancellation);
    result
}

async fn supervise_git(
    mut process: GitProcess,
    access: Option<DirectoryGuard>,
    cwd: Option<std::path::PathBuf>,
    input: Option<Vec<u8>>,
    deadline: time::Instant,
    max_output_bytes: usize,
    mut cancelled: tokio::sync::oneshot::Receiver<()>,
) -> Result<GitCapture, GitRunError> {
    let child = &mut process.child;
    let tree = &mut process.tree;
    let pid = child.id();
    let access = Arc::new(access);
    log_git_directory_use("native git directory acquired", cwd.as_deref(), pid);
    let stdout = read_owned_pipe(child.stdout.take(), Arc::clone(&access), max_output_bytes);
    let stderr = read_owned_pipe(child.stderr.take(), Arc::clone(&access), max_output_bytes);
    let stdin = child.stdin.take();
    let result = {
        let capture = async {
            process.attached?;
            let (status, stdout, stderr, ()) = tokio::try_join!(
                tree.wait_child(child),
                finish_pipe(stdout),
                finish_pipe(stderr),
                write_input(stdin, input)
            )?;
            let (stdout, truncated) = truncate_bytes(&stdout, max_output_bytes);
            let (stderr, stderr_truncated) = truncate_bytes(&stderr, max_output_bytes);
            Ok::<_, std::io::Error>(GitCapture {
                stdout,
                stderr: String::from_utf8_lossy(&stderr).into_owned(),
                success: status.success(),
                truncated: truncated || stderr_truncated,
            })
        };
        tokio::select! {
            biased;
            _ = &mut cancelled => Err(git_error("Git request was cancelled", false)),
            _ = time::sleep_until(deadline) => Err(git_error("Git command timed out", true)),
            output = capture => output.map_err(|error| git_error(error.to_string(), false)),
        }
    };
    if let Err(original) = &result {
        // Terminate reachable descendants before any diagnostic try_wait() can reap the root.
        tree.terminate();
        if original.timed_out
            && std::env::var("WEWORK_PROJECT_INDEX_DIAGNOSTICS").as_deref() == Ok("1")
        {
            crate::logging::log_executor_event(
                "native git timeout diagnostic",
                &[
                    ("pid", pid.map(|pid| pid.to_string()).unwrap_or_default()),
                    (
                        "child_exited",
                        format!("{:?}", child.try_wait().map(|status| status.is_some())),
                    ),
                    ("reason", original.message.clone()),
                ],
            );
        }
        if let Err(error) = child.kill().await {
            if child.try_wait().ok().flatten().is_none() {
                // Reporting the failed kill must not release a still-running
                // child's directory, even if it has already closed its pipes.
                let pending_access = Arc::clone(&access);
                let mut child = process.child;
                tokio::spawn(async move {
                    let _access = pending_access;
                    let _ = child.wait().await;
                });
                return Err(git_error(
                    format!("{}; failed to stop Git: {error}", original.message),
                    original.timed_out,
                ));
            }
        }
    }
    tree.disarm().map_err(|error| {
        git_error(
            format!("Cannot release Git process ownership: {error}"),
            false,
        )
    })?;
    let event = match &result {
        Err(error) if error.timed_out => "native git directory wait timed out",
        Err(_) => "native git directory wait failed",
        Ok(_) => "native git directory wait finished",
    };
    log_git_directory_use(event, cwd.as_deref(), pid);
    result
}

type DirectoryAccess = Arc<Option<DirectoryGuard>>;

fn read_owned_pipe<Reader: tokio::io::AsyncRead + Unpin + Send + 'static>(
    pipe: Option<Reader>,
    access: DirectoryAccess,
    max_output_bytes: usize,
) -> tokio::task::JoinHandle<std::io::Result<Vec<u8>>> {
    // A timed-out caller drops the handle, not this reader. Descendants can
    // retain a pipe after Git exits, so keep directory access until its EOF.
    tokio::spawn(async move {
        let _access = access;
        read_pipe(pipe, max_output_bytes).await
    })
}

async fn finish_pipe(
    reader: tokio::task::JoinHandle<std::io::Result<Vec<u8>>>,
) -> std::io::Result<Vec<u8>> {
    reader.await.map_err(std::io::Error::other)?
}

async fn read_pipe<Reader: tokio::io::AsyncRead + Unpin>(
    pipe: Option<Reader>,
    max_output_bytes: usize,
) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut pipe = pipe.ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Git output pipe is missing")
    })?;
    let mut output = Vec::new();
    let limit = max_output_bytes.saturating_add(1);
    let mut buffer = [0u8; 8192];
    loop {
        let count = pipe.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        let retain = count.min(limit.saturating_sub(output.len()));
        output.extend_from_slice(&buffer[..retain]);
    }
    Ok(output)
}

async fn write_input(
    mut stdin: Option<tokio::process::ChildStdin>,
    input: Option<Vec<u8>>,
) -> std::io::Result<()> {
    if let Some(input) = input {
        let stdin = stdin.as_mut().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Git stdin is missing")
        })?;
        stdin.write_all(&input).await?;
    }
    Ok(())
}

fn git_error(message: impl Into<String>, timed_out: bool) -> GitRunError {
    GitRunError {
        message: message.into(),
        timed_out,
    }
}

fn log_git_directory_use(event: &str, cwd: Option<&Path>, pid: Option<u32>) {
    // Windows keeps a process's working directory open until the child exits.
    // Record ownership without exposing command arguments or environment values.
    if !cfg!(windows) {
        return;
    }
    crate::logging::log_executor_event(
        event,
        &[
            (
                "cwd",
                cwd.map(|path| path.display().to_string())
                    .unwrap_or_default(),
            ),
            ("pid", pid.map(|pid| pid.to_string()).unwrap_or_default()),
        ],
    );
}

fn truncate_bytes(bytes: &[u8], max_bytes: usize) -> (Vec<u8>, bool) {
    if bytes.len() <= max_bytes {
        (bytes.to_vec(), false)
    } else {
        (bytes[..max_bytes].to_vec(), true)
    }
}

/// Convert an owned argument list into a slice-friendly owned vector.
pub fn owned_args(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

#[cfg(test)]
mod git_environment_tests {
    use super::*;

    #[tokio::test]
    async fn git_path_never_searches_relative_to_the_workspace() {
        let first = std::env::temp_dir().join("first");
        let second = std::env::temp_dir().join("second");
        let path = std::env::join_paths([
            Path::new("."),
            &first,
            Path::new(""),
            Path::new("bin"),
            &second,
        ])
        .unwrap();
        let mut env = HashMap::from([("PATH".to_owned(), path.into_string().unwrap())]);
        let command = GitEnvironment::new(&env).unwrap().command().await.unwrap();
        let expected = std::env::join_paths([first, second]).unwrap();
        assert!(command
            .as_std()
            .get_envs()
            .any(|(key, value)| key == "PATH" && value == Some(expected.as_os_str())));

        env.insert("PATH".to_owned(), ".".to_owned());
        assert!(GitEnvironment::new(&env).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn git_resolves_a_cmd_shim_from_the_filtered_child_path() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let target = root.path().join("git.exe");
        std::fs::write(&target, []).unwrap();
        std::fs::write(
            bin.join("git.cmd"),
            format!("\"{}\" %*\r\n", target.display()),
        )
        .unwrap();
        let path = std::env::join_paths([Path::new("."), &bin]).unwrap();
        let env = HashMap::from([("Path".to_owned(), path.into_string().unwrap())]);
        let git = GitEnvironment::new(&env).unwrap();
        let command = git.command().await.unwrap();
        assert_eq!(command.as_std().get_program(), target.as_os_str());
        std::fs::remove_file(bin.join("git.cmd")).unwrap();
        let next = git.command().await.unwrap();
        assert_eq!(next.as_std().get_program(), target.as_os_str());
    }
}

#[cfg(test)]
mod pipe_lifetime_tests {
    use super::*;

    #[tokio::test]
    async fn synchronous_capture_works_inside_a_runtime_and_reports_expired_deadlines() {
        let root = tempfile::tempdir().unwrap();
        let args = owned_args(&["--version"]);
        let env = std::env::vars().collect();
        let output = run_git_capture_blocking(
            &args,
            Some(root.path()),
            &env,
            Duration::from_secs(10),
            4096,
        )
        .unwrap();
        assert!(output.success);
        assert!(String::from_utf8(output.stdout)
            .unwrap()
            .starts_with("git version"));
        let error = run_git_capture_blocking(&args, Some(root.path()), &env, Duration::ZERO, 4096)
            .unwrap_err();
        assert!(error.timed_out, "{error:?}");
        let output = run_git_capture_blocking(
            &args,
            Some(root.path()),
            &env,
            Duration::from_secs(10),
            4096,
        )
        .unwrap();
        assert!(
            output.success,
            "A timed-out capture must not prevent another capture"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn expired_capture_terminates_and_reaps_a_live_child() {
        let mut command = Command::new("/bin/sleep");
        command
            .arg("30")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut tree = ProcessTreeGuard::prepare_child(&mut command).unwrap();
        let child = command.spawn().unwrap();
        let pid = child.id().unwrap();
        let attached = tree.attach_child(&child);
        let (_cancel, cancelled) = tokio::sync::oneshot::channel();
        let error = supervise_git(
            GitProcess {
                child,
                tree,
                attached,
            },
            None,
            None,
            None,
            time::Instant::now(),
            4096,
            cancelled,
        )
        .await
        .unwrap_err();
        assert!(error.timed_out, "{error:?}");
        assert_eq!(
            unsafe { libc::kill(pid as i32, 0) },
            -1,
            "The timed-out child must be reaped"
        );
    }

    #[tokio::test]
    async fn removing_git_command_waits_for_existing_directory_readers() {
        let root = tempfile::tempdir().unwrap();
        let reading = crate::workspace_lifetime::use_directory(root.path())
            .await
            .unwrap();
        let path = root.path().to_path_buf();
        let mut removing = tokio::spawn(async move {
            run_git_capture_for_removal(
                &owned_args(&["--version"]),
                &path,
                &std::env::vars().collect(),
                Duration::from_secs(10),
                4096,
            )
            .await
        });
        assert!(time::timeout(Duration::from_millis(50), &mut removing)
            .await
            .is_err());
        drop(reading);
        let output = removing.await.unwrap().unwrap();
        assert!(output.success);
        assert!(String::from_utf8(output.stdout)
            .unwrap()
            .starts_with("git version"));
    }

    #[tokio::test]
    async fn bounded_capture_drains_oversized_output_without_blocking_its_writer() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let reading = read_owned_pipe(Some(reader), Arc::new(None), 32);
        let writing = tokio::spawn(async move {
            writer.write_all(&vec![b'x'; 100_000]).await.unwrap();
        });
        let output = time::timeout(Duration::from_secs(2), async {
            writing.await.unwrap();
            reading.await.unwrap().unwrap()
        })
        .await
        .unwrap();
        assert_eq!(output, vec![b'x'; 33]);
    }

    #[tokio::test]
    async fn git_descendants_keep_directory_access_after_parent_exit() {
        struct ReleaseOnDrop(std::path::PathBuf);
        impl Drop for ReleaseOnDrop {
            fn drop(&mut self) {
                let _ = std::fs::write(&self.0, "release");
            }
        }
        let root = tempfile::tempdir().unwrap();
        let release = root.path().join("release");
        let _cleanup = ReleaseOnDrop(release.clone());
        let quoted = release
            .to_string_lossy()
            .replace('\\', "/")
            .replace('\'', "'\\''");
        let alias =
            format!("alias.hold=!f() {{ (while test ! -f '{quoted}'; do sleep 0.01; done) & }}; f");
        let mut command = Command::new("git");
        command
            .args(["-c", &alias, "hold"])
            .current_dir(root.path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        hide_windows_console(&mut command);
        clear_local_git_env(command.as_std_mut());
        let mut tree = ProcessTreeGuard::prepare_child(&mut command).unwrap();
        let mut child = command.spawn().unwrap();
        tree.attach_child(&child).unwrap();
        let access = Arc::new(Some(DirectoryGuard::Read {
            _guards: crate::workspace_lifetime::use_directory(root.path())
                .await
                .unwrap(),
        }));
        let stdout = read_owned_pipe(child.stdout.take(), Arc::clone(&access), 4096);
        let stderr = read_owned_pipe(child.stderr.take(), Arc::clone(&access), 4096);
        assert!(time::timeout(Duration::from_secs(10), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success());
        tree.disarm().unwrap();
        drop(stdout);
        drop(stderr);
        drop(access);
        let path = root.path().to_path_buf();
        let (finished, mut finishing) = tokio::sync::oneshot::channel();
        tokio::task::spawn_blocking(move || {
            let _ = finished.send(crate::workspace_lifetime::remove_directory(&path));
        });
        assert!(time::timeout(Duration::from_millis(50), &mut finishing)
            .await
            .is_err());
        std::fs::write(&release, "release").unwrap();
        let guard = time::timeout(Duration::from_secs(10), finishing)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        drop(guard);
        #[cfg(windows)]
        {
            std::fs::remove_file(&release).unwrap();
            assert_cancelled_orphaned_git_is_reaped(root.path(), &mut command).await;
            assert!(
                !release.exists(),
                "Cancellation must not rely on the release marker"
            );
        }
    }

    #[cfg(windows)]
    async fn assert_cancelled_orphaned_git_is_reaped(root: &Path, command: &mut Command) {
        let mut tree = ProcessTreeGuard::prepare_child(command).unwrap();
        let mut child = command.spawn().unwrap();
        let attached = tree.attach_child(&child);
        assert!(attached.is_ok(), "Cannot contain Git: {attached:?}");
        assert!(time::timeout(Duration::from_secs(10), child.wait())
            .await
            .unwrap()
            .unwrap()
            .success());
        let access = Some(DirectoryGuard::Read {
            _guards: crate::workspace_lifetime::use_directory(root)
                .await
                .unwrap(),
        });
        let (cancel, cancelled) = tokio::sync::oneshot::channel();
        drop(cancel);
        let result = supervise_git(
            GitProcess {
                child,
                tree,
                attached,
            },
            access,
            Some(root.to_path_buf()),
            None,
            time::Instant::now() + Duration::from_secs(30),
            4096,
            cancelled,
        )
        .await;
        assert_eq!(result.unwrap_err().message, "Git request was cancelled");
        let guard = time::timeout(
            Duration::from_secs(2),
            crate::workspace_lifetime::remove_directory_async(root),
        )
        .await
        .expect("Cancelled descendants kept the directory occupied")
        .unwrap();
        drop(guard);
    }

    #[tokio::test]
    async fn dropped_capture_keeps_directory_access_until_output_writers_close() {
        let root = tempfile::tempdir().unwrap();
        let access = Arc::new(Some(DirectoryGuard::Read {
            _guards: crate::workspace_lifetime::use_directory(root.path())
                .await
                .unwrap(),
        }));
        let (writer, reader) = tokio::io::duplex(64);
        let reading = read_owned_pipe(Some(reader), Arc::clone(&access), 64);
        drop(reading);
        drop(access);
        let path = root.path().to_path_buf();
        let (finished, mut finishing) = tokio::sync::oneshot::channel();
        tokio::task::spawn_blocking(move || {
            let _ = finished.send(crate::workspace_lifetime::remove_directory(&path));
        });
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut finishing)
                .await
                .is_err()
        );
        drop(writer);
        let guard = tokio::time::timeout(Duration::from_secs(2), finishing)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        drop(guard);
    }
}
