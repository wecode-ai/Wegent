// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! One in-memory connection per open local settings panel. No credentials,
//! terminal output or provider metadata are copied into task events or storage.

use super::*;
use crate::local::pty::{UnixPtyManager, UnixPtyProcess};
use std::{
    collections::BTreeMap,
    sync::{Arc, LazyLock, Mutex},
};
use tokio::{
    sync::{mpsc, watch, Mutex as AsyncMutex, Notify},
    task::JoinSet,
};
use wegent_acp_harness::{AccountConnection, TerminalLogin};

type Questions = Arc<Mutex<BTreeMap<String, tokio::sync::oneshot::Sender<Value>>>>;
struct Panel {
    questions: Questions,
    commands: mpsc::Sender<Value>,
    events: AsyncMutex<mpsc::Receiver<Value>>,
    stop: Notify,
    done: watch::Receiver<()>,
}

type Panels = BTreeMap<String, Arc<Panel>>;
static PANELS: LazyLock<Mutex<Panels>> = LazyLock::new(Mutex::default);

fn failure() -> AppIpcError {
    AppIpcError::new("acp_account_failed", "ACP account operation failed")
}

type Sessions = Arc<acp_sessions::AcpSessions<acp_turns::ParkedSession>>;

struct AccountBinding {
    sessions: Sessions,
    instance: String,
    revision: String,
    generation: String,
    revoked: watch::Receiver<bool>,
    changing: bool,
}

impl AccountBinding {
    fn capture(sessions: Sessions, provider: &AcpProvider) -> Result<Option<Self>, AppIpcError> {
        let mut db = provider_db()?;
        let tx = db.transaction().map_err(store_error)?;
        let Some(generation) = generation_in(&tx, &provider.id)? else {
            return Ok(None);
        };
        let revision = provider.revision();
        // An edited but unsaved command has no authority over the saved instance.
        if stored_provider(&tx, &provider.id)?.is_none_or(|stored| stored.revision() != revision) {
            return Ok(None);
        }
        let revoked = sessions.acquire(&provider.id, &revision).revocation();
        Ok(Some(Self {
            sessions,
            instance: provider.id.clone(),
            revision,
            generation,
            revoked,
            changing: false,
        }))
    }

    async fn finish_if_interrupted(binding: &mut Option<Self>) {
        // An RPC error, terminal exit, cancellation or timeout does not prove
        // that credentials are unchanged. Recheck the original generation.
        if binding.as_ref().is_some_and(|owner| owner.changing) {
            let _ = Self::check(binding, true).await;
        }
    }

    async fn check(binding: &mut Option<Self>, revoke: bool) -> Result<(), AcpError> {
        let Some(mut owner) = binding.take() else {
            return Ok(());
        };
        *binding = Some(
            tokio::task::spawn_blocking(move || {
                // Serialize the generation check with replacement and removal. A
                // delayed login must never invalidate a newly configured instance.
                let mut db = provider_db()?;
                let tx = db
                    .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                    .map_err(store_error)?;
                // Another panel may have revoked our lease while this operation
                // was changing credentials. Its completion still invalidates
                // leases acquired in the meantime, only for the same generation.
                let finishing_change = revoke && owner.changing;
                if (*owner.revoked.borrow() && !finishing_change)
                    || generation_in(&tx, &owner.instance)?.as_ref() != Some(&owner.generation)
                {
                    return Err(failure());
                }
                owner.changing = !revoke;
                if revoke {
                    // Running turns, parked processes and history cursors share
                    // the same revocation signal, including earlier revisions.
                    let retired = owner.sessions.invalidate_instance(&owner.instance);
                    owner.revoked = owner
                        .sessions
                        .acquire(&owner.instance, &owner.revision)
                        .revocation();
                    drop(tx);
                    drop(retired);
                }
                Ok(owner)
            })
            .await
            .map_err(|_| AcpError::Closed)?
            .map_err(|_| AcpError::Closed)?,
        );
        Ok(())
    }
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn acp_account(
        &self,
        mut payload: Value,
    ) -> Result<Value, AppIpcError> {
        let action = payload["action"].as_str().ok_or_else(failure)?;
        if action == "open" {
            let input: SaveProvider =
                serde_json::from_value(payload["provider"].take()).map_err(|_| failure())?;
            if input.kind != "acp" && AcpPreset::by_kind(&input.kind).is_none() {
                return Err(failure());
            }
            let provider = provider_to_save(&input)?;
            let sessions = self.live_acp_sessions.clone();
            let (launch, binding) = tokio::task::spawn_blocking(move || {
                let cwd = crate::config::paths::executor_home().join("runtime-work/acp-discovery");
                std::fs::create_dir_all(&cwd).map_err(store_error)?;
                let binding = AccountBinding::capture(sessions, &provider)?;
                Ok::<_, AppIpcError>((provider.launch(cwd)?, binding))
            })
            .await
            .map_err(store_error)??;
            return open_panel(launch, binding);
        }
        let id = payload["panel"].as_str().ok_or_else(failure)?;
        let panel = PANELS
            .lock()
            .map_err(store_error)?
            .get(id)
            .cloned()
            .ok_or_else(failure)?;
        match action {
            "close" => {
                panel.stop.notify_one();
                let _ = panel.done.clone().changed().await;
            }
            "answer" => {
                let key = payload["key"].as_str().ok_or_else(failure)?;
                let reply = panel.questions.lock().map_err(store_error)?.remove(key);
                // A cancellation may race a click while the settlement is in transit.
                if let Some(reply) = reply {
                    let _ = reply.send(payload["response"].take());
                }
            }
            "next" => {
                let mut events = panel.events.try_lock().map_err(|_| failure())?;
                return match tokio::time::timeout(Duration::from_secs(12), events.recv()).await {
                    Ok(event) => event.ok_or_else(failure),
                    Err(_) => Ok(Value::Null),
                };
            }
            _ => panel.commands.try_send(payload).map_err(|_| failure())?,
        }
        Ok(Value::Null)
    }
}

fn open_panel(mut launch: Launch, binding: Option<AccountBinding>) -> Result<Value, AppIpcError> {
    let id = uuid::Uuid::new_v4().to_string();
    let (commands, rx) = mpsc::channel(32);
    let (tx, events) = mpsc::channel(8);
    let questions = Questions::default();
    let pending = questions.clone();
    let events_tx = tx.clone();
    launch.set_elicitation_handler(move |params| {
        request_input(pending.clone(), events_tx.clone(), params)
    });
    let (complete, done) = watch::channel(());
    let panel = Arc::new(Panel {
        done,
        questions,
        commands,
        events: AsyncMutex::new(events),
        stop: Notify::new(),
    });
    let mut panels = PANELS.lock().map_err(store_error)?;
    if panels.len() >= 8 {
        return Err(failure());
    }
    panels.insert(id.clone(), panel.clone());
    let response = json!({"panel":id});
    tokio::spawn(async move {
        let mut binding = binding;
        let mut writers = JoinSet::new();
        tokio::select! {
            _ = panel.stop.notified()=>{},
            _ = tokio::time::timeout(Duration::from_secs(300),run(launch,&mut binding,rx,tx,&mut writers))=>{},
        }
        AccountBinding::finish_if_interrupted(&mut binding).await;
        // Dropping run first closes the PTY process group and the input queue.
        // Only then can a blocking write return and its worker be joined.
        writers.shutdown().await;
        drop(complete);
        if let Ok(mut panels) = PANELS.lock() {
            panels.remove(&id);
        }
    });
    Ok(response)
}

async fn send(tx: &mpsc::Sender<Value>, value: Value) -> Result<(), AcpError> {
    tx.send(value).await.map_err(|_| AcpError::Closed)
}

async fn run(
    launch: Launch,
    binding: &mut Option<AccountBinding>,
    mut rx: mpsc::Receiver<Value>,
    tx: mpsc::Sender<Value>,
    writers: &mut JoinSet<std::io::Result<()>>,
) -> Result<(), AcpError> {
    let mut connection = AccountConnection::connect(&launch).await?;
    send(&tx, connection.snapshot()).await?;
    loop {
        tokio::select! {
            frame=connection.read()=>{
                if !connection.handle(frame?).await? {continue;}
                AccountBinding::check(binding,true).await?;
            }
            command=rx.recv()=>{
                let command=command.ok_or(AcpError::Closed)?;
                match command["action"].as_str(){
                    Some("login")=>{
                        let method=command["method"].as_str().filter(|id|connection.can_login(id)).ok_or(AcpError::Closed)?;
                        AccountBinding::check(binding,false).await?;
                        if let Some(terminal)=connection.login(method).await?{
                            let process=LoginPty::open(&launch,terminal).await?;
                            drop(connection);
                            process.interact(&mut rx,&tx,writers).await?;
                            AccountBinding::check(binding,true).await?;
                            writers.shutdown().await;
                            connection = AccountConnection::after_terminal_login(&launch).await?;
                        } else {
                            AccountBinding::check(binding,true).await?;
                            connection.refresh().await?;
                        }
                    }
                    Some("logout") if connection.can_logout()=>{
                        AccountBinding::check(binding,false).await?;
                        connection.logout().await?;
                        AccountBinding::check(binding,true).await?;
                        connection.refresh().await?;
                    }
                    _=>return Err(AcpError::Closed),
                }
            }
        }
        send(&tx, connection.snapshot()).await?;
    }
}

// Auth PTYs must stay out of the workspace terminal's replay buffer and
// model context. Keep bytes intact across arbitrary UTF-8 read boundaries.
struct LoginPty(UnixPtyProcess);

impl Drop for LoginPty {
    fn drop(&mut self) {
        if self.0.poll().ok().flatten().is_none() {
            self.0.close();
        }
    }
}

impl LoginPty {
    async fn open(launch: &Launch, terminal: &TerminalLogin) -> Result<Self, AcpError> {
        let (argv, env) = terminal.process(launch)?;
        let cwd = launch.cwd.clone();
        tokio::task::spawn_blocking(move || {
            let args = argv.iter().map(String::as_str).collect::<Vec<_>>();
            let environment = env
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>();
            UnixPtyManager::new()
                .spawn(&args, Some(&cwd), &environment, 20, 80)
                .map(Self)
                .map_err(|_| AcpError::Closed)
        })
        .await
        .map_err(|_| AcpError::Closed)?
    }

    async fn interact(
        mut self,
        rx: &mut mpsc::Receiver<Value>,
        tx: &mpsc::Sender<Value>,
        writers: &mut JoinSet<std::io::Result<()>>,
    ) -> Result<(), AcpError> {
        let mut writer = self.0.take_writer().ok_or(AcpError::Closed)?;
        let (input, mut queue) = mpsc::channel::<String>(1);
        writers.spawn_blocking(move || {
            while let Some(data) = queue.blocking_recv() {
                writer.write_all(data.as_bytes())?;
                writer.flush()?;
            }
            Ok(())
        });
        send(tx, json!({"terminal":true})).await?;
        // Neither direction can monopolize the other, even if the renderer
        // stops draining output or the child stops reading its terminal.
        tokio::select! {
            result = self.output(tx) => result,
            result = forward_input(rx,&input) => result,
            _ = writers.join_next() => Err(AcpError::Closed),
        }
    }

    async fn output(&mut self, tx: &mpsc::Sender<Value>) -> Result<(), AcpError> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let notify = Arc::new(Notify::new());
        self.0.set_event_notifier(notify.clone());
        loop {
            if !self.0.output_closed() {
                if let Some(data) = self.0.read_available(Duration::ZERO)? {
                    if !data.is_empty() {
                        send(tx, json!({"output":STANDARD.encode(data)})).await?;
                    }
                    continue;
                }
            } else if let Some(code) = self.0.poll()? {
                return if code == 0 {
                    Ok(())
                } else {
                    Err(AcpError::Closed)
                };
            }
            notify.notified().await;
        }
    }
}

async fn forward_input(
    rx: &mut mpsc::Receiver<Value>,
    input: &mpsc::Sender<String>,
) -> Result<(), AcpError> {
    while let Some(mut command) = rx.recv().await {
        let Value::String(data) = command["input"].take() else {
            return Err(AcpError::Closed);
        };
        if data.len() > 65536 {
            return Err(AcpError::Closed);
        }
        input.send(data).await.map_err(|_| AcpError::Closed)?;
    }
    Err(AcpError::Closed)
}

struct QuestionGuard<'a> {
    pending: Questions,
    key: String,
    settlement: Option<mpsc::Permit<'a, Value>>,
}
impl Drop for QuestionGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&self.key);
        }
        if let Some(permit) = self.settlement.take() {
            permit.send(json!({"settled":self.key}));
        }
    }
}

async fn request_input(pending: Questions, tx: mpsc::Sender<Value>, params: Value) -> Value {
    use crate::agents::{elicitation_form::Form, elicitation_url};
    let cancel = json!({"action":"cancel"});
    let mut questions = Vec::new();
    let form = Form::new(&params["requestedSchema"], Some(&mut questions));
    let mut payload = match params["mode"].as_str() {
        Some("url") => match elicitation_url::request_params(&params) {
            Some(input) => input,
            None => return cancel,
        },
        Some("form") if !questions.is_empty() => {
            json!({"interactionKind":"mcp_form","mode":"form","message":params["message"],"questions":questions})
        }
        _ => return cancel,
    };
    // Reserve both slots atomically. A cancelled task cannot await in Drop,
    // and independent reservations could exhaust the queue before publishing.
    let Ok(mut slots) = tx.reserve_many(2).await else {
        return cancel;
    };
    let (Some(question), Some(settlement)) = (slots.next(), slots.next()) else {
        return cancel;
    };
    let key = uuid::Uuid::new_v4().to_string();
    let (reply, response) = tokio::sync::oneshot::channel();
    if let Ok(mut items) = pending.lock() {
        items.insert(key.clone(), reply);
    } else {
        return cancel;
    }
    payload["requestId"] = json!(key);
    let _guard = QuestionGuard {
        pending,
        key,
        settlement: Some(settlement),
    };
    question.send(json!({"question":payload}));
    let Ok(response) = response.await else {
        return cancel;
    };
    if params["mode"] == "url" {
        return elicitation_url::response_result(&response);
    }
    match form.content(&response["answers"]) {
        Some(content) => json!({"action":"accept","content":content}),
        None => cancel,
    }
}

#[cfg(test)]
#[tokio::test]
async fn cancelled_login_question_settles_even_when_the_event_queue_is_full() {
    let pending = Questions::default();
    let (tx, mut rx) = mpsc::channel(2);
    let question = tokio::spawn(request_input(
        pending.clone(),
        tx.clone(),
        json!({
            "mode":"form","requestedSchema":{"type":"object","properties":{"name":{"type":"string"}}}
        }),
    ));
    let displayed = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("first question was not published")
        .unwrap();
    let key = displayed["question"]["requestId"].as_str().unwrap();
    while tx.try_send(json!({"other":true})).is_ok() {}
    question.abort();
    assert!(question.await.unwrap_err().is_cancelled());
    assert!(pending.lock().unwrap().is_empty());
    assert!(rx.try_recv().unwrap()["other"] == true);
    assert_eq!(rx.try_recv().unwrap(), json!({"settled":key}));
}

#[cfg(test)]
#[test]
fn account_changes_revoke_current_instance_leases_and_cursors_only() {
    crate::test_env::run_with_executor_home(async {
        let provider = AcpProvider::opencode();
        let discovery = Discovery::available_for_test();
        let handler = RuntimeWorkRpcHandler::new("device", "unused");
        handler
            .persist_acp_provider(&provider, &discovery, None)
            .unwrap();
        let sessions = &handler.live_acp_sessions;
        let mut owner = AccountBinding::capture(sessions.clone(), &provider).unwrap();
        let mut stale = AccountBinding::capture(sessions.clone(), &provider).unwrap();
        let revision = provider.revision();
        let current = sessions.acquire(&provider.id, &revision);
        let cursor = current.revocation();
        let previous = sessions.acquire(&provider.id, "previous").revocation();
        let other = sessions.acquire("acp-other", &revision).revocation();

        AccountBinding::check(&mut owner, false).await.unwrap();
        assert!(!*cursor.borrow());
        AccountBinding::check(&mut owner, true).await.unwrap();
        assert!(*cursor.borrow() && *previous.borrow());
        assert!(!*other.borrow());

        let after_login = sessions.acquire(&provider.id, &revision).revocation();
        AccountBinding::finish_if_interrupted(&mut owner).await;
        assert!(!*after_login.borrow());
        AccountBinding::check(&mut owner, false).await.unwrap();
        AccountBinding::finish_if_interrupted(&mut owner).await;
        assert!(*after_login.borrow());
        let fresh = sessions.acquire(&provider.id, &revision).revocation();
        assert!(AccountBinding::check(&mut stale, true).await.is_err());
        assert!(!*fresh.borrow());
        let mut concurrent = AccountBinding::capture(sessions.clone(), &provider).unwrap();
        AccountBinding::check(&mut concurrent, false).await.unwrap();
        AccountBinding::check(&mut owner, false).await.unwrap();
        AccountBinding::check(&mut concurrent, true).await.unwrap();
        assert!(*fresh.borrow());
        let between = sessions.acquire(&provider.id, &revision).revocation();
        AccountBinding::check(&mut owner, true).await.unwrap();
        assert!(*between.borrow());
        assert!(!*other.borrow());

        let fresh = sessions.acquire(&provider.id, &revision).revocation();
        let mut interrupted = AccountBinding::capture(sessions.clone(), &provider).unwrap();
        AccountBinding::check(&mut interrupted, false)
            .await
            .unwrap();
        let generation = provider_generation(&provider.id).unwrap().unwrap();
        handler
            .persist_acp_provider(&provider, &discovery, Some(&generation))
            .unwrap();
        assert!(AccountBinding::check(&mut owner, true).await.is_err());
        AccountBinding::finish_if_interrupted(&mut interrupted).await;
        assert!(!*fresh.borrow());
    });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::time::timeout;

    fn pty(script: &str) -> LoginPty {
        LoginPty(
            UnixPtyManager::new()
                .spawn(
                    &["/bin/sh", "-c", script],
                    None,
                    &[("PATH", "/usr/bin:/bin")],
                    20,
                    80,
                )
                .unwrap(),
        )
    }

    #[tokio::test]
    async fn login_accepts_input_while_continuous_output_is_backpressured() {
        let process = pty(r#"
            yes output &
            flood=$!
            IFS= read -r answer
            kill "$flood"
            test "$answer" = "continue"
        "#);
        let (commands, mut rx) = mpsc::channel(1);
        let (tx, mut events) = mpsc::channel::<Value>(1);
        let mut writers = JoinSet::new();
        let interaction = process.interact(&mut rx, &tx, &mut writers);
        let renderer = async {
            assert_eq!(events.recv().await.unwrap()["terminal"], true);
            assert!(events.recv().await.unwrap()["output"].is_string());
            // Stop draining events. The sole event slot will fill and the
            // PTY output task cannot progress until the renderer resumes.
            while events.is_empty() {
                tokio::task::yield_now().await;
            }
            commands.send(json!({"input":"continue\n"})).await.unwrap();
            drop(commands.reserve().await.unwrap());
            while events.recv().await.is_some() {}
        };
        timeout(Duration::from_secs(5), async {
            tokio::select! {
                result=interaction=>result.unwrap(),
                _=renderer=>panic!("PTY disconnected before reading the answer"),
            }
        })
        .await
        .expect("login input was starved by terminal output");
        writers.shutdown().await;
    }

    #[tokio::test]
    async fn closing_login_reaps_writer_when_child_does_not_read_stdin() {
        let process = pty("stty raw -echo || exit 1; printf ready; kill -STOP $$");
        let (commands, mut rx) = mpsc::channel(1);
        let (tx, mut events) = mpsc::channel::<Value>(1);
        let mut writers = JoinSet::new();
        let renderer = async {
            assert_eq!(events.recv().await.unwrap()["terminal"], true);
            assert!(events.recv().await.unwrap()["output"].is_string());
            // The first oversized write cannot fit in the stopped child's
            // raw input queue. Two more chunks fill the forwarding pipeline.
            for _ in 0..3 {
                commands
                    .send(json!({"input":"x".repeat(65536)}))
                    .await
                    .unwrap();
            }
            drop(commands.reserve().await.unwrap());
        };
        timeout(Duration::from_secs(5),async{
            tokio::select!{
                _=renderer=>{},
                result=process.interact(&mut rx,&tx,&mut writers)=>panic!("unexpected PTY exit: {result:?}"),
            }
        }).await.expect("terminal writer did not receive blocked input");
        assert_eq!(writers.len(), 1);
        timeout(Duration::from_secs(3), writers.shutdown())
            .await
            .expect("closing the PTY did not release its writer");
        assert!(writers.is_empty());
    }
}
