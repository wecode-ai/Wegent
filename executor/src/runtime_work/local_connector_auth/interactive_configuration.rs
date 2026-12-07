//! Keep package-owned interactive settings alive without retaining their opening RPC.

use super::{commands, diagnostics, AppIpcError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};
use uuid::Uuid;
use wegent_subprocess::line_reader::LineReader;

#[cfg(unix)]
mod unix_process;
#[cfg(unix)]
pub(crate) use unix_process::terminate_all as terminate_process_groups;
#[cfg(unix)]
pub(super) use unix_process::{spawn as spawn_unix_process, ProcessGroup};

type Reply = oneshot::Sender<OpenReply>;
type Output = LineReader<BufReader<ChildStdout>>;

enum OpenReply {
    Opened,
    Restart,
    Failed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Running,
    Closing,
    Closed,
    Failed,
}

#[derive(Clone)]
struct Session {
    identity: Uuid,
    requests: mpsc::Sender<Reply>,
    cancel: watch::Sender<bool>,
    phase: watch::Receiver<Phase>,
}

fn sessions() -> &'static Mutex<BTreeMap<PathBuf, Session>> {
    static SESSIONS: OnceLock<Mutex<BTreeMap<PathBuf, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

struct Registration {
    root: PathBuf,
    identity: Uuid,
    phase: watch::Sender<Phase>,
}

impl Registration {
    fn complete(&self, phase: Phase) {
        let mut sessions = sessions()
            .lock()
            .expect("configuration session registry should not be poisoned");
        if sessions
            .get(&self.root)
            .is_some_and(|session| session.identity == self.identity)
        {
            sessions.remove(&self.root);
        }
        self.phase.send_replace(phase);
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        let phase = *self.phase.borrow();
        if matches!(phase, Phase::Running | Phase::Closing) {
            self.complete(Phase::Failed);
        }
    }
}

fn failed() -> AppIpcError {
    AppIpcError::new(
        "plugin_configuration_failed",
        "The plugin configuration interface did not complete",
    )
}

#[cfg(test)]
pub(crate) async fn open(
    root: &Path,
    command: &[String],
    timeout_seconds: u64,
) -> Result<Value, AppIpcError> {
    loop {
        if let Some(result) = open_selected(
            root,
            command,
            timeout_seconds,
            super::configuration_generation(),
        )
        .await?
        {
            return Ok(result);
        }
    }
}

pub(crate) async fn open_selected(
    root: &Path,
    command: &[String],
    timeout_seconds: u64,
    generation: u64,
) -> Result<Option<Value>, AppIpcError> {
    // A package replacement briefly removes this path between its two renames.
    // Check the selected declaration's generation before interpreting that error.
    let canonical_root = root.canonicalize();
    let (reply, response) = oneshot::channel();
    let mut first = Some(reply);
    let existing = {
        let mut sessions = sessions()
            .lock()
            .expect("configuration session registry should not be poisoned");
        // Registration and marketplace draining use the same lock ordering as browser auth.
        let auth = super::marketplace_auth().lock().unwrap();
        if auth.mutation_generation != generation {
            return Ok(None);
        }
        auth.check_removal(canonical_root.as_deref().unwrap_or(root))?;
        let root = canonical_root.map_err(|_| failed())?;
        if let Some(session) = sessions.get(&root) {
            Some(session.clone())
        } else {
            let identity = Uuid::new_v4();
            let (requests, receiver) = mpsc::channel(1);
            let (cancel, cancellation) = watch::channel(false);
            let (phase, state) = watch::channel(Phase::Running);
            sessions.insert(
                root.clone(),
                Session {
                    identity,
                    requests,
                    cancel,
                    phase: state,
                },
            );
            tokio::spawn(supervise(
                Registration {
                    root: root.clone(),
                    identity,
                    phase,
                },
                command.to_vec(),
                timeout_seconds,
                receiver,
                cancellation,
                first.take().unwrap(),
            ));
            None
        }
    };
    if let Some(mut existing) = existing {
        let running = *existing.phase.borrow() == Phase::Running;
        if !running {
            if closed_normally(&mut existing.phase).await {
                return Ok(None);
            }
            return Err(failed());
        }
        let sent = tokio::time::timeout(
            Duration::from_secs(timeout_seconds),
            existing.requests.send(first.take().unwrap()),
        )
        .await;
        match sent {
            Ok(Ok(())) => {}
            Ok(Err(_)) if closed_normally(&mut existing.phase).await => return Ok(None),
            _ => return Err(failed()),
        }
    }
    match response.await.map_err(|_| failed())? {
        OpenReply::Opened => Ok(Some(json!({"status":"opened"}))),
        OpenReply::Restart => Ok(None),
        OpenReply::Failed => Err(failed()),
    }
}

async fn closed_normally(phase: &mut watch::Receiver<Phase>) -> bool {
    phase
        .wait_for(|phase| matches!(phase, Phase::Closed | Phase::Failed))
        .await
        .is_ok_and(|phase| *phase == Phase::Closed)
}

async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|value| *value).await;
}

pub(crate) async fn cancel(plugin_dir: &Path) {
    let root = plugin_dir
        .canonicalize()
        .unwrap_or_else(|_| plugin_dir.to_path_buf());
    let pending: Vec<_> = sessions()
        .lock()
        .expect("configuration session registry should not be poisoned")
        .range(root.clone()..)
        .take_while(|(path, _)| path.starts_with(&root))
        .map(|(_, session)| {
            session.cancel.send_replace(true);
            session.phase.clone()
        })
        .collect();
    futures_util::future::join_all(pending.into_iter().map(|mut phase| async move {
        let _ = closed_normally(&mut phase).await;
    }))
    .await;
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Opened,
    Configured,
    Cancelled,
}

struct Failure {
    reply: Option<Reply>,
}

struct Completion {
    status: Status,
    unsent: Option<Reply>,
}

impl From<AppIpcError> for Failure {
    fn from(_: AppIpcError) -> Self {
        Self { reply: None }
    }
}

async fn read_status(output: &mut Output) -> Result<Status, AppIpcError> {
    let mut line = String::new();
    if output.read_line(&mut line).await.map_err(|_| failed())? == 0 {
        return Err(failed());
    }
    let result: Value = serde_json::from_str(&line).map_err(|_| failed())?;
    match result["status"].as_str() {
        Some("opened") => Ok(Status::Opened),
        Some("configured") => Ok(Status::Configured),
        Some("cancelled") => Ok(Status::Cancelled),
        _ => Err(failed()),
    }
}

struct Process {
    package: commands::PackageProcess,
    #[cfg(unix)]
    group: ProcessGroup,
    input: Option<ChildStdin>,
    output: Output,
    stderr: JoinHandle<()>,
}

impl Drop for Process {
    fn drop(&mut self) {
        self.stderr.abort();
    }
}

impl Process {
    async fn launch(command: Command) -> Result<Self, AppIpcError> {
        let commands::InteractiveProcess {
            mut package,
            #[cfg(unix)]
            group,
        } = commands::spawn_configuration_command(command).await?;
        let input = package.child.stdin.take().ok_or_else(failed)?;
        let output = package.child.stdout.take().ok_or_else(failed)?;
        let stderr = package.child.stderr.take().ok_or_else(failed)?;
        let stderr = tokio::spawn(async move {
            let _ = diagnostics::read_stderr(stderr, |_| {}).await;
        });
        Ok(Self {
            package,
            #[cfg(unix)]
            group,
            input: Some(input),
            output: LineReader::with_limit(BufReader::new(output), 64 * 1024),
            stderr,
        })
    }

    async fn stop(&mut self) {
        self.input.take();
        #[cfg(unix)]
        self.group.terminate();
        if let Some(tree) = &mut self.package.tree {
            tree.terminate();
        }
        let _ = self.package.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(5), self.package.child.wait()).await;
    }

    async fn acknowledge(&mut self) -> Result<(), AppIpcError> {
        if read_status(&mut self.output).await? != Status::Opened {
            return Err(failed());
        }
        Ok(())
    }

    async fn reopen(&mut self, timeout_seconds: u64) -> Result<Status, AppIpcError> {
        tokio::time::timeout(Duration::from_secs(timeout_seconds), async {
            let input = self.input.as_mut().ok_or_else(failed)?;
            let sent = async {
                input.write_all(b"open\n").await?;
                input.flush().await
            }
            .await;
            // A live child may close normally while this open request is being written.
            let status = read_status(&mut self.output).await?;
            if status == Status::Opened && sent.is_err() {
                return Err(failed());
            }
            Ok(status)
        })
        .await
        .map_err(|_| failed())?
    }

    async fn finish(&mut self, timeout_seconds: u64) -> Result<(), AppIpcError> {
        self.input.take();
        let exited = tokio::time::timeout(
            Duration::from_secs(timeout_seconds),
            self.package.child.wait(),
        )
        .await
        .map_err(|_| failed())?
        .map_err(|_| failed())?;
        if !exited.success() {
            return Err(failed());
        }
        Ok(())
    }

    async fn terminal_after_exit(
        &mut self,
        cancel: &mut watch::Receiver<bool>,
        timeout_seconds: u64,
    ) -> Result<Status, AppIpcError> {
        let status = tokio::select! {
            biased;
            _ = cancelled(cancel) => return Err(failed()),
            status = tokio::time::timeout(Duration::from_secs(timeout_seconds), read_status(&mut self.output)) => status.map_err(|_| failed())??,
        };
        if status == Status::Opened {
            return Err(failed());
        }
        Ok(status)
    }

    async fn open_again(
        &mut self,
        cancel: &mut watch::Receiver<bool>,
        timeout_seconds: u64,
    ) -> Result<Option<Status>, AppIpcError> {
        // A reaped child can still have a buffered terminal line; no request has been sent yet.
        if self
            .package
            .child
            .try_wait()
            .map_err(|_| failed())?
            .is_some()
        {
            return self
                .terminal_after_exit(cancel, timeout_seconds)
                .await
                .map(Some);
        }
        tokio::select! {
            biased;
            _ = cancelled(cancel) => Err(failed()),
            result = self.reopen(timeout_seconds) => result.map(|status| {
                (status != Status::Opened).then_some(status)
            }),
        }
    }

    async fn serve(
        &mut self,
        requests: &mut mpsc::Receiver<Reply>,
        cancel: &mut watch::Receiver<bool>,
        timeout_seconds: u64,
    ) -> Result<Completion, Failure> {
        loop {
            tokio::select! {
                biased;
                _ = cancelled(cancel) => return Err(failed().into()),
                status = read_status(&mut self.output) => {
                    let status = status?;
                    if status == Status::Opened { return Err(failed().into()); }
                    return Ok(Completion { status, unsent: None });
                },
                request = requests.recv() => {
                    let reply = request.ok_or_else(failed)?;
                    if reply.is_closed() { continue; }
                    match self.open_again(cancel, timeout_seconds).await {
                        Ok(Some(status)) => return Ok(Completion { status, unsent: Some(reply) }),
                        Ok(None) => { let _ = reply.send(OpenReply::Opened); },
                        Err(_) => return Err(Failure { reply: Some(reply) }),
                    }
                },
                exited = self.package.child.wait() => {
                    exited.map_err(|_| failed())?;
                    let status = self.terminal_after_exit(cancel, timeout_seconds).await?;
                    return Ok(Completion { status, unsent: None });
                }
            }
        }
    }
}

async fn start(
    registration: &Registration,
    command: &[String],
    timeout_seconds: u64,
    first: &mut Reply,
    cancel: &mut watch::Receiver<bool>,
) -> Result<Process, AppIpcError> {
    // Managed runtime installation has its own budget, independent of the page acknowledgement.
    let command = tokio::select! {
        biased;
        _ = cancelled(cancel) => return Err(failed()),
        _ = first.closed() => return Err(failed()),
        command = commands::prepare_interactive_configuration(&registration.root, command, timeout_seconds) => command?,
    };
    if first.is_closed() || *cancel.borrow() {
        return Err(failed());
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_seconds);
    let mut process = tokio::time::timeout_at(deadline, Process::launch(command))
        .await
        .map_err(|_| failed())??;
    let acknowledged = tokio::select! {
        biased;
        _ = cancelled(cancel) => false,
        _ = first.closed() => false,
        result = tokio::time::timeout_at(deadline, process.acknowledge()) => matches!(result, Ok(Ok(()))),
    };
    if !acknowledged {
        process.stop().await;
        return Err(failed());
    }
    Ok(process)
}

async fn supervise(
    registration: Registration,
    command: Vec<String>,
    timeout_seconds: u64,
    mut requests: mpsc::Receiver<Reply>,
    mut cancel: watch::Receiver<bool>,
    mut first: Reply,
) {
    let mut invocation = diagnostics::Invocation::new(&registration.root);
    let mut process = match start(
        &registration,
        &command,
        timeout_seconds,
        &mut first,
        &mut cancel,
    )
    .await
    {
        Ok(process) => process,
        Err(_) => {
            requests.close();
            registration.complete(Phase::Failed);
            let _ = first.send(OpenReply::Failed);
            while let Some(reply) = requests.recv().await {
                let _ = reply.send(OpenReply::Failed);
            }
            invocation.finish(Some("plugin_configuration_failed"));
            return;
        }
    };
    let result = if first.send(OpenReply::Opened).is_ok() {
        process
            .serve(&mut requests, &mut cancel, timeout_seconds)
            .await
    } else {
        Err(Failure { reply: None })
    };
    registration.phase.send_replace(Phase::Closing);
    requests.close();
    let (normal, pending) = match result {
        Ok(completion) => {
            let completed = tokio::select! {
                biased;
                _ = cancelled(&mut cancel) => false,
                result = process.finish(timeout_seconds) => result.is_ok(),
            };
            let preserved = completion.status != Status::Configured
                || !completed
                || process
                    .package
                    .tree
                    .as_mut()
                    .is_none_or(|tree| tree.disarm().is_ok());
            (completed && preserved, completion.unsent)
        }
        Err(failure) => (false, failure.reply),
    };
    if !normal {
        process.stop().await;
    }
    drop(process);
    registration.complete(if normal { Phase::Closed } else { Phase::Failed });
    if let Some(reply) = pending {
        let _ = reply.send(if normal {
            OpenReply::Restart
        } else {
            OpenReply::Failed
        });
    }
    while let Some(reply) = requests.recv().await {
        let _ = reply.send(if normal {
            OpenReply::Restart
        } else {
            OpenReply::Failed
        });
    }
    invocation.finish((!normal).then_some("plugin_configuration_failed"));
}

#[cfg(test)]
mod tests;
