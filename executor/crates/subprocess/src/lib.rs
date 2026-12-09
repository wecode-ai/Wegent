//! Platform process creation, output collection, and child-tree lifetime primitives.

pub mod line_reader;

#[cfg(windows)]
use std::{env, path::Path};
use std::{path::PathBuf, process::Stdio};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
};
#[cfg(windows)]
use wegent_runtime_logging::log_executor_event;
#[cfg(target_os = "linux")]
mod linux_tree;
#[cfg(windows)]
mod windows_batch;
#[cfg(windows)]
mod windows_job;
#[cfg(windows)]
pub use windows_batch::shell_command as windows_shell_command;

/// Tracks a child tree for cleanup on cancellation. On Linux the root must
/// still be alive for detached descendants to be reachable via their parents.
pub struct ProcessTreeGuard {
    #[cfg(windows)]
    pid: Option<u32>,
    #[cfg(target_os = "linux")]
    root: Option<linux_tree::LinuxProcessIdentity>,
    #[cfg(windows)]
    job: Option<windows_job::WindowsJob>,
    #[cfg(windows)]
    unconfirmed_exit: bool,
}

impl ProcessTreeGuard {
    pub fn new(pid: Option<u32>) -> Self {
        #[cfg(not(any(windows, target_os = "linux")))]
        let _ = pid;
        Self {
            #[cfg(windows)]
            pid,
            #[cfg(target_os = "linux")]
            root: linux_tree::capture_root(pid),
            #[cfg(windows)]
            job: None,
            #[cfg(windows)]
            unconfirmed_exit: false,
        }
    }

    /// Prepare a background child for tree cleanup (including a Job on Windows).
    pub fn prepare_child(command: &mut Command) -> std::io::Result<Self> {
        #[cfg(windows)]
        {
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let job = windows_job::WindowsJob::create()?;
            command
                .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
                .kill_on_drop(true);
            Ok(Self {
                pid: None,
                job: Some(job),
                unconfirmed_exit: false,
            })
        }
        #[cfg(not(windows))]
        {
            #[cfg(target_os = "linux")]
            command.kill_on_drop(true);
            let _ = command;
            Ok(Self::new(None))
        }
    }

    /// On Windows, a failed assignment leaves the child suspended for its owner to reap.
    pub fn attach_child(&mut self, child: &Child) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            self.pid = child.id();
            if let Some(job) = &self.job {
                job.assign_and_resume(child)?;
            }
        }
        #[cfg(target_os = "linux")]
        {
            self.root = linux_tree::capture_root(child.id());
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        let _ = child;
        Ok(())
    }

    /// Wait for the child without retaining a recycled Linux PID while other I/O finishes.
    pub async fn wait_child(
        &mut self,
        child: &mut Child,
    ) -> std::io::Result<std::process::ExitStatus> {
        let status = child.wait().await?;
        #[cfg(target_os = "linux")]
        {
            self.root = None;
        }
        Ok(status)
    }

    pub fn disarm(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            if let Some(job) = &self.job {
                job.preserve_descendants()?;
            }
            self.pid = None;
            self.unconfirmed_exit = false;
            // Successful commands may intentionally leave detached hooks running.
            // Disable owner-exit cleanup only after success before closing the handle.
            self.job = None;
        }
        #[cfg(target_os = "linux")]
        {
            self.root = None;
        }
        Ok(())
    }

    pub fn terminate(&mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            if let Err(error) = job.terminate() {
                log_executor_event(
                    "windows process job termination failed",
                    &[("error", error.to_string())],
                );
            }
            self.pid = None;
            return;
        }
        #[cfg(windows)]
        if let Some(pid) = self.pid.take() {
            self.unconfirmed_exit = true;
            kill_windows_process_tree(pid);
        }
        #[cfg(target_os = "linux")]
        if let Some(root) = self.root.take() {
            linux_tree::terminate_descendants(root);
        }
    }

    #[cfg(windows)]
    /// Confirm the contained tree after its root child's native handle is released.
    pub async fn terminate_and_wait(&mut self) -> std::io::Result<()> {
        let Some(job) = &mut self.job else {
            return self.finish_uncontained_termination();
        };
        job.terminate_and_wait().await?;
        self.pid = None;
        self.job = None;
        Ok(())
    }

    #[cfg(windows)]
    /// Retain ownership until the root and all Job members have released their handles.
    pub fn terminate_and_wait_blocking(&mut self) -> std::io::Result<()> {
        let Some(job) = &mut self.job else {
            return self.finish_uncontained_termination();
        };
        job.terminate_and_wait_blocking()?;
        self.pid = None;
        self.job = None;
        Ok(())
    }

    #[cfg(windows)]
    pub fn requires_exit_wait(&self) -> bool {
        self.job.is_some() || self.pid.is_some() || self.unconfirmed_exit
    }

    #[cfg(windows)]
    fn finish_uncontained_termination(&mut self) -> std::io::Result<()> {
        if self.pid.is_none() && !self.unconfirmed_exit {
            return Ok(());
        }
        self.terminate();
        Err(std::io::Error::other(
            "Cannot confirm Windows process tree exit without its Job containment",
        ))
    }
}

impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}

/// Owns the root and its guard so cancellation cannot kill the root first.
pub struct TreeKillingChild {
    child: Child,
    tree: ProcessTreeGuard,
}

impl TreeKillingChild {
    pub fn spawn(command: &mut Command) -> std::io::Result<Self> {
        let mut tree = ProcessTreeGuard::prepare_child(command)?;
        let child = command.kill_on_drop(true).spawn()?;
        tree.attach_child(&child)?;
        Ok(Self { child, tree })
    }

    pub fn child_mut(&mut self) -> &mut Child {
        &mut self.child
    }

    /// Preserve any intentional detached hooks after the command completes.
    pub fn disarm(&mut self) -> std::io::Result<()> {
        self.tree.disarm()
    }
}

impl Drop for TreeKillingChild {
    fn drop(&mut self) {
        if self.child.id().is_none() {
            // The root was already reaped and its numeric PID may have been reused;
            // Windows Job containment (when present) remains safe to terminate.
            #[cfg(windows)]
            {
                self.tree.pid = None;
            }
            #[cfg(target_os = "linux")]
            {
                self.tree.root = None;
            }
        }
        // Run before the Child field drops (and kill_on_drop kills the root).
        self.tree.terminate();
    }
}

#[cfg(windows)]
pub fn kill_windows_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let pid = pid.to_string();
    let output = std::process::Command::new("taskkill")
        .args(["/PID", pid.as_str(), "/T", "/F"])
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    match output {
        Ok(output) if !output.status.success() => log_executor_event(
            "windows process tree termination failed",
            &[
                ("pid", pid),
                ("exit_status", output.status.to_string()),
                (
                    "stderr",
                    String::from_utf8_lossy(&output.stderr).trim().to_owned(),
                ),
            ],
        ),
        Err(error) => log_executor_event(
            "windows process tree termination failed",
            &[("pid", pid), ("error", error.to_string())],
        ),
        Ok(_) => {}
    }
}

/// Returns the effective program and any prefix arguments for a spawn.
///
/// On Windows, npm/node-style batch shims are resolved to their native
/// executable so that arguments containing newlines (common in agent prompts)
/// can be passed through directly instead of being rejected by `cmd.exe` with
/// `batch file arguments are invalid`. Other platforms return the program
/// unchanged.
pub fn spawn_program_parts(program: &str) -> (PathBuf, Vec<String>) {
    #[cfg(windows)]
    {
        let search_path = env::var_os("PATH");
        let program_path =
            windows_batch::resolve_program_path(Path::new(program), search_path.as_deref());
        if windows_batch::is_batch_file(&program_path) {
            if let Some(target) = windows_batch::resolve_batch_target(&program_path) {
                return (target.program, target.prefix_args);
            }
        }
        (program_path, Vec::new())
    }
    #[cfg(not(windows))]
    (PathBuf::from(program), Vec::new())
}

pub async fn run_prepared_command(
    mut command: Command,
    stdin: Option<String>,
) -> std::io::Result<std::process::Output> {
    hide_windows_console(&mut command);
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = TreeKillingChild::spawn(&mut command)?;
    let process = child.child_mut();
    let mut stdout_pipe = process.stdout.take().expect("piped stdout");
    let mut stderr_pipe = process.stderr.take().expect("piped stderr");
    let stdin_pipe = process.stdin.take();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let (status, stdout_result, stderr_result, write_result) = tokio::join!(
        process.wait(),
        stdout_pipe.read_to_end(&mut stdout),
        stderr_pipe.read_to_end(&mut stderr),
        async move {
            if let (Some(input), Some(mut pipe)) = (stdin, stdin_pipe) {
                pipe.write_all(input.as_bytes()).await?;
            }
            Ok::<(), std::io::Error>(())
        },
    );
    let status = status?;
    child.disarm()?;
    stdout_result?;
    stderr_result?;
    if status.success() {
        write_result?;
    }
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

pub fn decode_output(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_owned()
}

#[cfg(windows)]
mod windows_console {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub trait HideConsole {
        fn hide_console(&mut self);
    }

    impl HideConsole for std::process::Command {
        fn hide_console(&mut self) {
            self.creation_flags(CREATE_NO_WINDOW);
        }
    }

    impl HideConsole for tokio::process::Command {
        fn hide_console(&mut self) {
            self.creation_flags(CREATE_NO_WINDOW);
        }
    }
}

#[cfg(windows)]
pub fn hide_windows_console<C: windows_console::HideConsole>(command: &mut C) {
    command.hide_console();
}

#[cfg(not(windows))]
pub fn hide_windows_console<C>(_command: &mut C) {}

pub mod process_service;

mod command_spec;
pub use command_spec::{CommandOutcome, CommandSpec};

pub mod environment;

#[cfg(all(test, target_os = "linux"))]
mod process_tree_tests;
