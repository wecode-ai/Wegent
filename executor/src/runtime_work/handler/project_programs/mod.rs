//! Account-scoped transport for trusted collection services. Only the bundled
//! service can request effects. The user program runs in a separate JS isolate.
use super::*;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::task::{AbortHandle, JoinSet};

mod effects;

type Reply = oneshot::Sender<Value>;
type Job = (Value, Reply);

#[derive(Default, Clone)]
pub(super) struct Host(Arc<AsyncMutex<Option<Handle>>>);

struct Handle {
    account: String,
    commands: mpsc::Sender<Job>,
}

#[derive(Clone)]
struct Identity {
    user: i64,
    account: String,
    root: PathBuf,
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "collector_unavailable",
        "Project collection service unavailable",
    )
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Project collector account is not authorized",
    )
}

impl Identity {
    fn resolve(runtime: &RuntimeWorkRpcHandler, user: i64) -> Result<Self, AppIpcError> {
        if user <= 0
            || !runtime
                .cloud_connection_observations
                .load(Ordering::Acquire)
        {
            return Err(denied());
        }
        let link = runtime.require_runtime_connection()?;
        if link.authenticated_user_id != Some(user) {
            return Err(denied());
        }
        let account = format!(
            "{:x}",
            Sha256::digest(json!([link.backend_url, user, runtime.device_id]).to_string())
        );
        let root = crate::config::paths::executor_home()
            .join("project-programs")
            .join(&account);
        Ok(Self {
            account,
            user,
            root,
        })
    }

    fn watches(&self) -> PathBuf {
        self.root.join("project-watches").join(&self.account)
    }
}

impl RuntimeWorkRpcHandler {
    /// A cold installation without active programs has no Node process at startup.
    pub(super) fn restore_project_programs(&self, owner: i64) {
        let Ok(identity) = Identity::resolve(self, owner) else {
            return;
        };
        let runtime = self.clone();
        tokio::spawn(async move {
            if has_watches(&identity).await {
                let _ = runtime.program_service(identity).await;
            }
        });
    }

    pub(super) async fn project_program_command(
        &self,
        mut payload: Value,
    ) -> Result<Value, AppIpcError> {
        // A framed command uses the same authenticated connection for every chunk.
        // Reuse its verified owner. A change in account, credential or origin invalidates it.
        let link = self.verified_grant_connection().await?.ok_or_else(denied)?;
        let owner = Self::local_connection_user(&link)?;
        if runtime_owner::connection_owner_key(&link)
            != runtime_owner::connection_owner_key(&self.require_runtime_connection()?)
        {
            return Err(denied());
        }
        if payload["userId"].as_i64() != Some(owner)
            || !payload["body"].is_object()
            || !payload["projectId"].as_str().is_some_and(valid_project)
            || !matches!(
                payload["op"].as_str(),
                Some(
                    "list"
                        | "get"
                        | "save"
                        | "remove"
                        | "checkpoint"
                        | "start"
                        | "stop"
                        | "observe"
                        | "changes"
                        | "chunk"
                        | "upload"
                        | "discard"
                        | "preview"
                        | "authorizeMcp"
                        | "approveMcp"
                        | "revokeMcp"
                )
            )
        {
            return Err(denied());
        }
        let identity = Identity::resolve(self, owner)?;
        let commands = self.program_service(identity).await?;
        let (reply, result) = oneshot::channel();
        payload["id"] = json!(uuid::Uuid::new_v4().to_string());
        commands
            .try_send((payload, reply))
            .map_err(|_| unavailable())?;
        tokio::time::timeout(Duration::from_secs(60), result)
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())
    }

    async fn program_service(&self, identity: Identity) -> Result<mpsc::Sender<Job>, AppIpcError> {
        let mut slot = self.project_programs.0.lock().await;
        if let Some(current) = slot.as_ref() {
            if current.account == identity.account && !current.commands.is_closed() {
                return Ok(current.commands.clone());
            }
        }
        let (tx, rx) = mpsc::channel(16);
        let mut runtime = self.clone();
        // The supervisor must not keep the channel's sender alive through the handler.
        runtime.project_programs = Host::default();
        *slot = Some(Handle {
            account: identity.account.clone(),
            commands: tx.clone(),
        });
        tokio::spawn(supervise(runtime, identity, rx));
        Ok(tx)
    }
}

fn valid_project(id: &str) -> bool {
    !id.starts_with('0')
        && id.parse::<i64>().is_ok_and(|value| value > 0)
        && id.bytes().all(|b| b.is_ascii_digit())
}

async fn has_watches(identity: &Identity) -> bool {
    let Ok(mut files) = tokio::fs::read_dir(identity.watches()).await else {
        return false;
    };
    matches!(files.next_entry().await, Ok(Some(_)))
}

async fn supervise(
    runtime: RuntimeWorkRpcHandler,
    identity: Identity,
    mut rx: mpsc::Receiver<Job>,
) {
    let mut first = None;
    loop {
        let root = identity.root.clone();
        let account = identity.account.clone();
        let owner = identity.user;
        let Ok(Ok(mut command)) = tokio::task::spawn_blocking(move || {
            crate::runtime_work::connection_service::collector_command(&root, &account, owner)
        })
        .await
        else {
            return;
        };
        let Ok(mut child) = command.spawn() else {
            return;
        };
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
            return;
        };
        let stopped = drive(&runtime, &identity, &mut rx, first.take(), input, output).await;
        let _ = child.kill().await;
        if matches!(stopped, Ok(Exit::Idle)) {
            // Keep the mailbox alive. The next request can race the idle handshake
            // without being lost or delivered to a process that is shutting down.
            first = rx.recv().await;
            if first.is_none() {
                return;
            }
            continue;
        }
        if rx.is_closed() || !has_watches(&identity).await {
            return;
        }
        if !Identity::resolve(&runtime, owner)
            .is_ok_and(|current| current.account == identity.account)
        {
            return;
        }
        // A lost response is never reissued. Only the durable watch index is recovered.
        sleep(Duration::from_secs(5)).await;
    }
}

const MAX_FRAME: usize = 3 * 1024 * 1024;

enum Exit {
    Idle,
    Closed,
}

fn frame(message: &Value) -> Result<Option<Vec<u8>>, ()> {
    let mut bytes = serde_json::to_vec(message).map_err(|_| ())?;
    if bytes.len() > MAX_FRAME {
        let Some(key) = message["effect"].as_str() else {
            return Ok(None);
        };
        // A single large model result must not restart other programs.
        bytes = serde_json::to_vec(&json!({"effect": key, "error":"limit"})).map_err(|_| ())?;
    }
    bytes.push(b'\n');
    Ok(Some(bytes))
}

async fn send(input: &mut ChildStdin, message: &Value) -> Result<bool, ()> {
    let Some(bytes) = frame(message)? else {
        return Ok(false);
    };
    tokio::time::timeout(Duration::from_secs(5), input.write_all(&bytes))
        .await
        .map_err(|_| ())?
        .map(|_| true)
        .map_err(|_| ())
}

async fn drive(
    runtime: &RuntimeWorkRpcHandler,
    identity: &Identity,
    rx: &mut mpsc::Receiver<Job>,
    mut first: Option<Job>,
    mut input: ChildStdin,
    output: tokio::process::ChildStdout,
) -> Result<Exit, ()> {
    let mut lines = BufReader::new(output).lines();
    let mut replies = HashMap::<String, Reply>::new();
    let mut effects = JoinSet::<(String, Value)>::new();
    let mut tasks = HashMap::<String, AbortHandle>::new();
    loop {
        tokio::select! {
            request = async { match first.take() {
                Some(job) => Some(job),
                None => rx.recv().await,
            }} => {
                let Some((message, reply)) = request else { return Ok(Exit::Closed) };
                if reply.is_closed() { continue }
                let control = matches!(message["op"].as_str(), Some("stop" | "discard" | "revokeMcp"));
                if replies.len() >= if control { 32 } else { 28 } {
                    let _ = reply.send(json!({"error":"busy"}));
                    continue
                }
                let key = message["id"].as_str().ok_or(())?.to_owned();
                if send(&mut input, &message).await? {
                    replies.insert(key, reply);
                } else {
                    let _ = reply.send(json!({"error":"limit"}));
                }
            }
            line = lines.next_line() => {
                let line = line.map_err(|_| ())?.ok_or(())?;
                if line.len() > MAX_FRAME { return Err(()) }
                let mut message:Value = serde_json::from_str(&line).map_err(|_| ())?;
                if message["idle"] == true {
                    if replies.is_empty() && tasks.is_empty() { return Ok(Exit::Idle) }
                } else if let Some(wake) = message["wake"].as_str() {
                    // Only an opaque, subscriber-generated wakeup may be broadcast.
                    // Each reader still goes through an authenticated project request.
                    if let (Some(tx), Ok(id)) = (&runtime.event_tx, uuid::Uuid::parse_str(wake)) {
                        let _ = tx.send(json!({
                            "type":"event",
                            "event":"runtime.project_programs.changed",
                            "payload":{"subscription":id.to_string()}
                        }));
                    }
                } else if let Some(id) = message["id"].as_str() {
                    if let Some(reply) = replies.remove(id) {
                        let _ = reply.send(message);
                    }
                } else if let Some(key) = message["cancel"].as_str() {
                    if let Some(task) = tasks.remove(key) { task.abort() }
                } else if let Some(key) = message["effect"].as_str().map(str::to_owned) {
                    if tasks.contains_key(&key) { return Err(()) }
                    if tasks.len() >= 32 {
                        send(&mut input, &json!({"effect":key,"error":"busy"})).await?;
                        continue
                    }
                    let worker = runtime.clone();
                    let identity = identity.clone();
                    let id = key.clone();
                    let operation = message["operation"].take();
                    tasks.insert(key, effects.spawn(async move {
                        let result = effects::run(&worker, &identity, operation).await;
                        (id, result)
                    }));
                }
            }
            Some(outcome) = effects.join_next(), if !effects.is_empty() => {
                match outcome {
                    Ok((key, mut response)) => {
                        if tasks.remove(&key).is_some() {
                            response["effect"] = json!(key);
                            send(&mut input, &response).await?;
                        }
                    }
                    Err(e) if e.is_cancelled() => {}
                    Err(_) => return Err(()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_effect_and_command_fail_in_isolation() {
        let large = "热".repeat(MAX_FRAME / 3);
        let reply = frame(&json!({"effect":"e","result":large}))
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&reply).unwrap(),
            json!({"effect":"e","error":"limit"})
        );
        assert!(frame(&json!({"id":"c","body":large})).unwrap().is_none());
        let small = json!({"effect":"other","result":"ok"});
        let reply = frame(&small).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&reply).unwrap(), small);
    }
}
