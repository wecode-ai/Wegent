// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    ops::{Deref, DerefMut},
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::process::{Child, Command};
use wegent_subprocess::ProcessTreeGuard;

use super::exit_confirmation::{PendingProcessExits, ProcessExitProof};
use super::{restore_interrupted_config_writes, signal_codex_app_server_child, ActiveConfigWrite};
use crate::file_lease::FileLease;
use crate::server::codex_model_catalog::ProcessCatalog;

#[cfg(any(windows, test))]
#[path = "child/reaper_registry.rs"]
mod reaper_registry;

#[cfg(windows)]
fn reaper_registry() -> &'static reaper_registry::ReaperRegistry {
    static REGISTRY: std::sync::OnceLock<reaper_registry::ReaperRegistry> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

#[cfg(windows)]
pub(super) fn confirm_pending_reaps(deadline: std::time::Instant) -> Result<(), String> {
    reaper_registry().wait_until(deadline)
}

/// Keeps a Home's authentication ownership until its native process exits,
/// including when startup or a running turn is cancelled by dropping its future.
pub(super) struct CodexAppServerChild {
    child: Option<Child>,
    tree: ProcessTreeGuard,
    auth_lease: Option<FileLease>,
    catalog: Option<ProcessCatalog>,
    config_writes: Vec<ActiveConfigWrite>,
    exit_proof: ProcessExitProof,
    #[cfg(windows)]
    completion: Option<reaper_registry::ReapCompletion<'static>>,
    #[cfg(all(test, windows))]
    reaper_gate: Option<ReaperGate>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    exit: super::process_exit::ExitProgress,
}

impl CodexAppServerChild {
    pub(super) async fn spawn(
        command: &mut Command,
        auth_lease: Option<FileLease>,
    ) -> std::io::Result<Self> {
        Self::spawn_in_registry(
            command,
            auth_lease,
            #[cfg(windows)]
            reaper_registry(),
        )
        .await
    }

    async fn spawn_in_registry(
        command: &mut Command,
        auth_lease: Option<FileLease>,
        #[cfg(windows)] registry: &'static reaper_registry::ReaperRegistry,
    ) -> std::io::Result<Self> {
        let mut tree = ProcessTreeGuard::prepare_child(command)?;
        #[cfg(windows)]
        let mut completion = registry.register()?;
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                #[cfg(windows)]
                completion.confirm();
                return Err(error);
            }
        };
        let attached = tree.attach_child(&child);
        let mut child = Self::with_tree(
            child,
            auth_lease,
            tree,
            #[cfg(windows)]
            completion,
        );
        if let Err(error) = attached {
            // Assignment failed before the child could start any work.
            let _ = child.kill().await;
            return Err(error);
        }
        Ok(child)
    }

    #[cfg(test)]
    pub(super) fn new(child: Child, auth_lease: Option<FileLease>) -> Self {
        Self::with_tree(
            child,
            auth_lease,
            ProcessTreeGuard::new(None),
            #[cfg(windows)]
            reaper_registry().register().unwrap(),
        )
    }

    fn with_tree(
        child: Child,
        auth_lease: Option<FileLease>,
        tree: ProcessTreeGuard,
        #[cfg(windows)] completion: reaper_registry::ReapCompletion<'static>,
    ) -> Self {
        Self {
            child: Some(child),
            tree,
            auth_lease,
            catalog: None,
            config_writes: Vec::new(),
            exit_proof: ProcessExitProof::default(),
            #[cfg(windows)]
            completion: Some(completion),
            #[cfg(all(test, windows))]
            reaper_gate: None,
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            exit: Default::default(),
        }
    }

    pub(super) fn hold_catalog(&mut self, catalog: Option<ProcessCatalog>) {
        self.catalog = catalog;
    }

    pub(super) fn retain_config_writes_until_exit(&mut self, mut writes: Vec<ActiveConfigWrite>) {
        self.config_writes.append(&mut writes);
    }

    pub(super) fn has_catalog_inputs_revision(&self, revision: [u8; 32]) -> bool {
        self.catalog
            .as_ref()
            .is_some_and(|catalog| catalog.has_catalog_inputs_revision(revision))
    }

    pub(super) fn track_exit(&self, pending: &Arc<PendingProcessExits>) {
        self.exit_proof.track(pending);
    }

    #[cfg(all(test, windows))]
    pub(super) fn pause_reaper_before_confirmation(
        &mut self,
    ) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (entered, observer) = std::sync::mpsc::channel();
        let (release, proceed) = std::sync::mpsc::channel();
        self.reaper_gate = Some(ReaperGate {
            entered,
            proceed: Mutex::new(proceed),
        });
        (observer, release)
    }

    pub(super) async fn kill(&mut self) -> std::io::Result<()> {
        #[cfg(windows)]
        self.tree.terminate();
        signal_codex_app_server_child(self);
        self.wait().await?;
        #[cfg(windows)]
        self.tree.terminate_and_wait().await?;
        self.confirm_exit();
        Ok(())
    }

    fn confirm_exit(&mut self) {
        self.exit_proof.confirm();
        #[cfg(windows)]
        if let Some(mut completion) = self.completion.take() {
            completion.confirm();
        }
    }

    pub(super) fn try_confirm_exit(&mut self) -> bool {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            if self.exit.reaped {
                self.confirm_exit();
                return true;
            }
            let Some(child) = self.child.as_mut() else {
                return true;
            };
            if self.exit.try_reap(child) {
                self.confirm_exit();
                return true;
            }
            false
        }
        #[cfg(windows)]
        {
            let Some(child) = self.child.as_mut() else {
                return true;
            };
            if !self.tree.requires_exit_wait() && matches!(child.try_wait(), Ok(Some(_))) {
                self.confirm_exit();
                return true;
            }
            false
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        {
            let Some(child) = self.child.as_mut() else {
                return true;
            };
            if matches!(child.try_wait(), Ok(Some(_))) {
                self.confirm_exit();
                return true;
            }
            false
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        let child = self.child.as_mut().expect("owned child remains present");
        if self.exit.reaped || child.id().is_none() {
            child.try_wait()
        } else {
            super::process_exit::status(child)
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(super) async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let child = self.child.as_mut().expect("owned child remains present");
        while !self.exit.try_reap(child) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        child.wait().await
    }
}

impl Deref for CodexAppServerChild {
    type Target = Child;

    fn deref(&self) -> &Self::Target {
        self.child
            .as_ref()
            .expect("Codex child is present until drop")
    }
}

impl DerefMut for CodexAppServerChild {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.child
            .as_mut()
            .expect("Codex child is present until drop")
    }
}

impl Drop for CodexAppServerChild {
    fn drop(&mut self) {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if self.exit.reaped {
            restore_interrupted_config_writes(&mut self.config_writes);
            self.confirm_exit();
            return;
        }
        if self.child.is_none() {
            return;
        }
        #[cfg(windows)]
        if !self.tree.requires_exit_wait()
            && matches!(self.child.as_mut().unwrap().try_wait(), Ok(Some(_)))
        {
            restore_interrupted_config_writes(&mut self.config_writes);
            self.confirm_exit();
            return;
        }
        #[cfg(windows)]
        let completion = self
            .completion
            .take()
            .expect("A live Windows Codex child retains its exit confirmation");
        self.tree.terminate();
        signal_codex_app_server_child(self);
        let Some(mut child) = self.child.take() else {
            return;
        };
        let lease = self.auth_lease.take();
        let catalog = self.catalog.take();
        let mut config_writes = std::mem::take(&mut self.config_writes);
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if self.exit.try_reap(&mut child) {
            restore_interrupted_config_writes(&mut config_writes);
            self.confirm_exit();
            return;
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
        if matches!(child.try_wait(), Ok(Some(_))) {
            restore_interrupted_config_writes(&mut config_writes);
            self.confirm_exit();
            return;
        }
        #[cfg(not(windows))]
        if lease.is_none()
            && catalog.is_none()
            && config_writes.is_empty()
            && !self.exit_proof.is_tracked()
        {
            return;
        }
        let cleanup = Arc::new(Mutex::new(Some(ReapResources {
            child,
            _auth_lease: lease,
            _catalog: catalog,
            _config_writes: config_writes,
            exit_proof: self.exit_proof.clone(),
            #[cfg(windows)]
            tree: std::mem::replace(&mut self.tree, ProcessTreeGuard::new(None)),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            exit: std::mem::take(&mut self.exit),
            #[cfg(all(test, windows))]
            reaper_gate: self.reaper_gate.take(),
            #[cfg(windows)]
            completion,
        })));
        let worker = Arc::clone(&cleanup);
        // A separate reaper remains valid while the Tokio runtime is shutting
        // down. Normal awaited teardown has already reaped the child above.
        if let Err(error) = std::thread::Builder::new()
            .name("codex-auth-reaper".to_owned())
            .spawn(move || reap(worker))
        {
            #[cfg(windows)]
            if let Some(resources) = cleanup.lock().unwrap().take() {
                retain_unconfirmed_reap(resources, "codex process reaper startup failed", error);
            }
            #[cfg(not(windows))]
            {
                let _ = error;
                reap(cleanup);
            }
        }
    }
}

struct ReapResources {
    child: Child,
    _auth_lease: Option<FileLease>,
    _catalog: Option<ProcessCatalog>,
    _config_writes: Vec<ActiveConfigWrite>,
    exit_proof: ProcessExitProof,
    #[cfg(windows)]
    tree: ProcessTreeGuard,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    exit: super::process_exit::ExitProgress,
    #[cfg(all(test, windows))]
    reaper_gate: Option<ReaperGate>,
    #[cfg(windows)]
    completion: reaper_registry::ReapCompletion<'static>,
}

type ReapState = Arc<Mutex<Option<ReapResources>>>;

#[cfg(all(test, windows))]
struct ReaperGate {
    entered: std::sync::mpsc::Sender<()>,
    proceed: Mutex<std::sync::mpsc::Receiver<()>>,
}

fn reap(state: ReapState) {
    let Some(mut resources) = state.lock().unwrap().take() else {
        return;
    };
    #[cfg(all(test, windows))]
    if let Some(gate) = resources.reaper_gate.take() {
        let _ = gate.entered.send(());
        let _ = gate.proceed.into_inner().unwrap().recv();
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    while !resources.exit.try_reap(&mut resources.child) {
        std::thread::sleep(Duration::from_millis(10));
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    while !matches!(resources.child.try_wait(), Ok(Some(_))) {
        std::thread::sleep(Duration::from_millis(10));
    }
    #[cfg(windows)]
    if let Err(error) = resources.tree.terminate_and_wait_blocking() {
        retain_unconfirmed_reap(resources, "codex process job exit wait failed", error);
        return;
    }
    #[cfg(windows)]
    resources.completion.confirm();
    restore_interrupted_config_writes(&mut resources._config_writes);
    resources.exit_proof.confirm();
}

#[cfg(windows)]
fn retain_unconfirmed_reap(mut resources: ReapResources, event: &str, error: std::io::Error) {
    wegent_runtime_logging::log_executor_event(event, &[("error", error.to_string())]);
    // Missing exit proof must not release Home ownership or the process catalog.
    resources.completion.fail();
    // Closing the Job still requests cleanup without treating it as exit proof.
    drop(std::mem::replace(
        &mut resources.tree,
        ProcessTreeGuard::new(None),
    ));
    std::mem::forget(resources);
}

#[cfg(all(test, windows))]
fn failed_reap_test_registry() -> &'static reaper_registry::ReaperRegistry {
    static REGISTRY: std::sync::OnceLock<reaper_registry::ReaperRegistry> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

#[cfg(all(test, windows))]
impl CodexAppServerChild {
    pub(super) async fn spawn_for_failed_reap_test(
        command: &mut Command,
        auth_lease: Option<FileLease>,
    ) -> std::io::Result<Self> {
        Self::spawn_in_registry(command, auth_lease, failed_reap_test_registry()).await
    }

    pub(super) fn retain_failed_reap_for_test(mut self) {
        let resources = ReapResources {
            child: self.child.take().unwrap(),
            tree: std::mem::replace(&mut self.tree, ProcessTreeGuard::new(None)),
            _auth_lease: self.auth_lease.take(),
            _catalog: self.catalog.take(),
            _config_writes: std::mem::take(&mut self.config_writes),
            exit_proof: self.exit_proof.clone(),
            reaper_gate: self.reaper_gate.take(),
            completion: self.completion.take().unwrap(),
        };
        retain_unconfirmed_reap(
            resources,
            "codex process cleanup failure fixture",
            std::io::Error::other("injected cleanup failure"),
        );
        assert!(failed_reap_test_registry()
            .wait(Duration::ZERO)
            .unwrap_err()
            .contains("Could not confirm"));
    }
}

#[cfg(test)]
impl From<Child> for CodexAppServerChild {
    fn from(child: Child) -> Self {
        Self::new(child, None)
    }
}

#[cfg(all(test, windows))]
pub(super) async fn assert_live_child_requires_exit_confirmation() {
    static LIVE: std::sync::OnceLock<reaper_registry::ReaperRegistry> = std::sync::OnceLock::new();
    static FAILED: std::sync::OnceLock<reaper_registry::ReaperRegistry> =
        std::sync::OnceLock::new();
    let live = LIVE.get_or_init(Default::default);
    let mut command = Command::new("ping");
    command
        .args(["-n", "30", "127.0.0.1"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut child = CodexAppServerChild::spawn_in_registry(&mut command, None, live)
        .await
        .unwrap();
    assert!(child.try_wait().unwrap().is_none());
    assert!(live.wait(Duration::ZERO).unwrap_err().contains("Timed out"));
    tokio::time::timeout(Duration::from_secs(5), child.kill())
        .await
        .expect("The live Windows child must confirm full native exit")
        .unwrap();
    live.wait(Duration::ZERO).unwrap();
    drop(child);
    live.wait(Duration::ZERO).unwrap();
    assert!(
        CodexAppServerChild::spawn_in_registry(&mut command, None, live)
            .await
            .is_err()
    );

    let failed = FAILED.get_or_init(Default::default);
    let mut command = Command::new("wegent-codex-fixture-that-does-not-exist.exe");
    assert!(
        CodexAppServerChild::spawn_in_registry(&mut command, None, failed)
            .await
            .is_err()
    );
    failed.wait(Duration::ZERO).unwrap();
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use fs2::FileExt;

    #[test]
    fn native_writer_fixture() {
        let Some(root) = std::env::var_os("WEGENT_TEST_NATIVE_WRITER_ROOT") else {
            return;
        };
        let root = std::path::PathBuf::from(root);
        let writer = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join("writer.lock"))
            .unwrap();
        writer.try_lock_exclusive().unwrap();
        std::fs::write(root.join("writer-ready"), b"").unwrap();
        loop {
            std::thread::park();
        }
    }

    #[tokio::test]
    async fn exited_wrapper_retains_ownership_until_its_native_descendants_exit() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("ownership.lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        file.try_lock_exclusive().unwrap();
        let mut command = tokio::process::Command::new("/bin/sh");
        command
            .args(["-c", "\"$1\" --exact agents::codex::child::tests::native_writer_fixture --nocapture & exit 0", "--"])
            .arg(std::env::current_exe().unwrap())
            .env("WEGENT_TEST_NATIVE_WRITER_ROOT", root.path())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        super::super::configure_codex_app_server_process_group(&mut command);
        let raw = command.spawn().unwrap();
        let group = raw.id().unwrap();
        let mut child = CodexAppServerChild::new(raw, Some(FileLease(file)));
        tokio::time::timeout(Duration::from_secs(5), async {
            while child.try_wait().unwrap().is_none() || !root.path().join("writer-ready").exists()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(super::super::process_exit::descendants_running(group).unwrap());
        drop(child);
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .unwrap();
        let writer_probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.path().join("writer.lock"))
            .unwrap();
        let premature = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if probe.try_lock_exclusive().is_ok() {
                    break writer_probe.try_lock_exclusive().is_err();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        if premature {
            // SAFETY: the still-live descendants retain this fixture's reserved group ID.
            unsafe {
                libc::kill(-(group as libc::pid_t), libc::SIGKILL);
            }
        }
        assert!(
            !premature,
            "Home ownership was released while the wrapped native process was alive"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn zombie_native_main_thread_keeps_its_live_writer_in_the_exit_barrier() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("writer.c");
        let binary = root.path().join("writer");
        std::fs::write(
            &source,
            include_str!("../../../tests/fixtures/native_writer_zombie.c"),
        )
        .unwrap();
        let compilation = std::process::Command::new("cc")
            .args(["-pthread", "-o"])
            .arg(&binary)
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            compilation.status.success(),
            "{}",
            String::from_utf8_lossy(&compilation.stderr)
        );
        let mut command = tokio::process::Command::new("/bin/sh");
        command
            .args(["-c", "\"$1\" \"$2\" & exit 0", "--"])
            .arg(binary)
            .arg(root.path())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        super::super::configure_codex_app_server_process_group(&mut command);
        let raw = command.spawn().unwrap();
        let group = raw.id().unwrap();
        let mut child = CodexAppServerChild::new(raw, None);
        let pid = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(ready) = std::fs::read_to_string(root.path().join("writer-ready")) {
                    let pid = ready.parse::<u32>().unwrap();
                    let member = super::super::process_exit::process_stat(pid)
                        .unwrap()
                        .unwrap();
                    if member.state == 'Z' && child.try_wait().unwrap().is_some() {
                        assert!(member.thread_count > 1);
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.path().join("writer.lock"))
            .unwrap();
        let held = probe.try_lock_exclusive().is_err();
        let live = super::super::process_exit::descendants_running(group).unwrap();
        let visible_main_files = std::fs::read_dir(format!("/proc/{pid}/fd"))
            .is_ok_and(|mut files| files.next().is_some());
        child.kill().await.unwrap();
        assert!(held, "The native worker did not own its real file lock");
        assert!(
            !visible_main_files,
            "The fixture did not reproduce the hidden main-thread FD table"
        );
        assert!(
            live,
            "A zombie main thread hid a live native writer from the exit barrier"
        );
        probe
            .try_lock_exclusive()
            .expect("Native writer lock remained after the full group exit");
    }
}
