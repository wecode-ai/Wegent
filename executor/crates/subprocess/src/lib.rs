//! Platform process creation, output collection, and child-tree lifetime primitives.

pub mod line_reader;
pub mod macos_readonly;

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
/// Detached cleanup uses per-thread procfs child lists and pidfds where available.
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
struct TreeKillingChild {
    child: Child,
    tree: ProcessTreeGuard,
}

impl TreeKillingChild {
    fn spawn(command: &mut Command) -> std::io::Result<Self> {
        let mut tree = ProcessTreeGuard::prepare_child(command)?;
        let child = command.kill_on_drop(true).spawn()?;
        tree.attach_child(&child)?;
        Ok(Self { child, tree })
    }

    fn child_mut(&mut self) -> &mut Child {
        &mut self.child
    }

    /// Preserve any intentional detached hooks after the command completes.
    fn disarm(&mut self) -> std::io::Result<()> {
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

/// Owns a foreground child and terminates its group when the owner is cancelled.
pub struct GroupedChild {
    child: Option<std::sync::Arc<tokio::process::Child>>,
    tree: ProcessTreeGuard,
    #[cfg(unix)]
    exit_wait: Option<tokio::task::JoinHandle<std::io::Result<bool>>>,
}

impl GroupedChild {
    pub fn spawn(command: &mut Command) -> std::io::Result<Self> {
        command.kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut tree = ProcessTreeGuard::prepare_child(command)?;
        let child = command.spawn()?;
        tree.attach_child(&child)?;
        Ok(Self {
            child: Some(std::sync::Arc::new(child)),
            tree,
            #[cfg(unix)]
            exit_wait: None,
        })
    }

    pub fn take_stdin(&mut self) -> Option<tokio::process::ChildStdin> {
        std::sync::Arc::get_mut(self.child.as_mut()?)?.stdin.take()
    }

    pub fn take_stdout(&mut self) -> Option<tokio::process::ChildStdout> {
        std::sync::Arc::get_mut(self.child.as_mut()?)?.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<tokio::process::ChildStderr> {
        std::sync::Arc::get_mut(self.child.as_mut()?)?.stderr.take()
    }

    /// Drain the pipes before calling this so cancellation still owns the Unix group.
    pub async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.wait_owned(false).await
    }

    /// Wait for the command and close the remaining descendants of a foreground service.
    pub async fn wait_and_terminate_group(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.wait_owned(true).await
    }

    /// Terminate the child and its process group/job, then wait until handles are released.
    pub async fn terminate_and_wait(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            self.tree.terminate();
            if let Some(mut child) = self.child.take() {
                if let Some(inner) = std::sync::Arc::get_mut(&mut child) {
                    let _ = inner.wait().await;
                }
                drop(child);
            }
            self.tree.terminate_and_wait().await?;
            Ok(())
        }
        #[cfg(unix)]
        {
            self.tree.terminate();
            self.terminate_group();
            if self.child.is_some() {
                let _ = self.wait_owned(true).await?;
                self.child = None;
            }
            Ok(())
        }
    }

    async fn wait_owned(&mut self, cleanup: bool) -> std::io::Result<std::process::ExitStatus> {
        #[cfg(unix)]
        if let Some(pid) = self.child.as_ref().and_then(|child| child.id()) {
            if !self.wait_for_child_exit(pid).await? || cleanup {
                self.terminate_group();
            }
        }
        let child = self
            .child
            .as_mut()
            .and_then(std::sync::Arc::get_mut)
            .expect("the exit observer releases its ownership before reaping");
        let status = self.tree.wait_child(child).await?;
        if cleanup {
            self.tree.terminate();
        } else if status.success() {
            self.tree.disarm()?;
        }
        Ok(status)
    }

    #[cfg(unix)]
    async fn wait_for_child_exit(&mut self, pid: u32) -> std::io::Result<bool> {
        if self.exit_wait.is_none() {
            if let Some(success) = child_exit_success(pid, libc::WNOHANG)? {
                return Ok(success);
            }
            let child = self
                .child
                .as_ref()
                .expect("owned child present during wait")
                .clone();
            self.exit_wait = Some(tokio::task::spawn_blocking(move || {
                let status = child_exit_success(pid, 0);
                // Keep the PID reserved even if cancellation precedes this worker.
                drop(child);
                status?.ok_or_else(|| std::io::Error::other("child did not report an exit status"))
            }));
        }
        let result = self
            .exit_wait
            .as_mut()
            .expect("exit observer started")
            .await;
        self.exit_wait = None;
        result.map_err(std::io::Error::other)?
    }

    #[cfg(unix)]
    fn terminate_group(&self) {
        if let Some(pid) = self
            .child
            .as_ref()
            .and_then(|child| child.id())
            .filter(|pid| child_exit_success(*pid, libc::WNOHANG).is_ok())
        {
            // We are the only waiter. Even an exited child keeps its PID until
            // wait reaps it, so this group ID cannot have been recycled here.
            unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
        }
    }
}

impl Drop for GroupedChild {
    fn drop(&mut self) {
        // Find detached Linux descendants before killing the group leader can reparent them.
        self.tree.terminate();
        #[cfg(unix)]
        self.terminate_group();
        #[cfg(unix)]
        if let Some(wait) = &self.exit_wait {
            // Abort only affects workers still queued. A running wait observes the kill.
            wait.abort();
        }
    }
}

#[cfg(unix)]
fn child_exit_success(pid: u32, options: libc::c_int) -> std::io::Result<Option<bool>> {
    loop {
        // WNOWAIT leaves the owned leader unreaped while its group is signalled.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT | options,
            )
        };
        if result == 0 {
            return Ok((unsafe { info.si_pid() } != 0)
                .then(|| info.si_code == libc::CLD_EXITED && unsafe { info.si_status() } == 0));
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(all(test, unix))]
mod grouped_child_tests {
    use super::*;
    use std::{future::Future, task::Poll};
    use tokio::io::AsyncReadExt;

    #[test]
    fn cancelling_a_pending_exit_wait_releases_the_blocking_worker() {
        let (finished, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async move {
                    let mut command = Command::new("/bin/sh");
                    command.args(["-c", "read value"]).stdin(Stdio::piped());
                    let mut child = GroupedChild::spawn(&mut command).unwrap();
                    let stdin = child.take_stdin().unwrap();
                    {
                        let mut wait = std::pin::pin!(child.wait());
                        assert!(
                            std::future::poll_fn(|cx| {
                                Poll::Ready(wait.as_mut().poll(cx).is_pending())
                            })
                            .await
                        );
                    }
                    let wait = child.exit_wait.take().unwrap();
                    drop(child);
                    finished.send(wait.await.unwrap().unwrap()).unwrap();
                    drop(stdin);
                });
        });
        assert!(!result
            .recv_timeout(std::time::Duration::from_secs(3))
            .unwrap());
        worker.join().unwrap();
    }

    #[test]
    fn terminating_wait_closes_pipes_left_open_by_descendants() {
        let (finished, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async move {
                    for (code, cleanup) in [(23, false), (0, true)] {
                        let mut command = Command::new("/bin/sh");
                        // Only the observation descriptor stays open in the descendant.
                        command
                            .arg("-c")
                            .arg(format!(
                                "sleep 10 3>&1 </dev/null >/dev/null 2>&1 & exit {code}"
                            ))
                            .stdout(Stdio::piped());
                        let mut child = GroupedChild::spawn(&mut command).unwrap();
                        let mut observation = child.take_stdout().unwrap();
                        let status = if cleanup {
                            child.wait_and_terminate_group().await.unwrap()
                        } else {
                            child.wait().await.unwrap()
                        };
                        let bytes = observation.read(&mut [0]).await.unwrap();
                        finished.send((status.code(), bytes)).unwrap();
                    }
                });
        });
        assert_eq!(
            result
                .recv_timeout(std::time::Duration::from_secs(3))
                .unwrap(),
            (Some(23), 0)
        );
        assert_eq!(
            result
                .recv_timeout(std::time::Duration::from_secs(3))
                .unwrap(),
            (Some(0), 0)
        );
        worker.join().unwrap();
    }

    #[test]
    fn cancellation_closes_pipes_held_by_descendants_after_the_group_leader_exits() {
        let (finished, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async move {
                    let mut command = Command::new("/bin/sh");
                    command
                        .args(["-c", "sleep 10 & exit 0"])
                        .stdout(Stdio::piped());
                    let mut child = GroupedChild::spawn(&mut command).unwrap();
                    let mut stdout = child.take_stdout().unwrap();
                    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::uninit();
                    // Observe the leader exit while keeping the PID reserved.
                    assert_eq!(
                        unsafe {
                            libc::waitid(
                                libc::P_PID,
                                child.child.as_ref().unwrap().id().unwrap() as libc::id_t,
                                info.as_mut_ptr(),
                                libc::WEXITED | libc::WNOWAIT,
                            )
                        },
                        0
                    );
                    let mut byte = [0];
                    let mut pending_read = std::pin::pin!(stdout.read(&mut byte));
                    assert!(
                        std::future::poll_fn(|cx| {
                            Poll::Ready(pending_read.as_mut().poll(cx).is_pending())
                        })
                        .await,
                        "the descendant must still hold the pipe open"
                    );
                    drop(child);
                    finished.send(pending_read.await.unwrap()).unwrap();
                });
        });
        assert_eq!(
            result
                .recv_timeout(std::time::Duration::from_secs(3))
                .unwrap(),
            0
        );
        worker.join().unwrap();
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
    let (status, _, _, write_result) = tokio::try_join!(
        process.wait(),
        stdout_pipe.read_to_end(&mut stdout),
        stderr_pipe.read_to_end(&mut stderr),
        async move {
            let write_result = match (stdin, stdin_pipe) {
                (Some(input), Some(mut pipe)) => pipe.write_all(input.as_bytes()).await,
                _ => Ok(()),
            };
            Ok::<_, std::io::Error>(write_result)
        },
    )?;
    child.disarm()?;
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
