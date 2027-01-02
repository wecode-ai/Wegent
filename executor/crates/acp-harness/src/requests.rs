// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    frame_is_request, response, reverse::*, AcpError, AcpSession, Control, Event, Launch, Transport,
};
use serde_json::Value;
use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::{
    task::JoinSet,
    time::{sleep_until, Instant},
};

type Answer = Pin<Box<dyn Future<Output = Control> + Send>>;
pub(super) type Handler = dyn Fn(Event) -> Answer + Send + Sync;

impl Launch {
    /// Bound to one execution. Parked transports must not retain a task or its grants.
    pub fn set_elicitation_handler<F, Fut>(&mut self, handler: F)
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Value> + Send + 'static,
    {
        self.set_input_handler(move |event| {
            let Event::Elicitation { request_id, params } = event else {
                return Box::pin(async { Control::Cancel }) as Answer;
            };
            let result = handler(params);
            Box::pin(async move {
                Control::Elicitation {
                    request_id,
                    result: result.await,
                }
            })
        });
    }

    pub fn set_input_handler<F, Fut>(&mut self, handler: F)
    where
        F: Fn(Event) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Control> + Send + 'static,
    {
        self.input_handler = Some(Arc::new(move |event| Box::pin(handler(event))));
    }
}

impl AcpSession {
    pub fn bind_inputs(&mut self, launch: &Launch) {
        self.transport.input_handler = launch.input_handler.as_ref().map(Arc::downgrade);
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Id {
    Number(i64),
    Text(String),
}

impl Id {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        value
            .as_i64()
            .map(Self::Number)
            .or_else(|| value.as_str().map(|v| Self::Text(v.to_owned())))
    }
}

/// Reverse requests live only as long as the operation that owns them.
#[derive(Default)]
struct Questions {
    jobs: JoinSet<(u64, Control)>,
    active: BTreeMap<u64, (tokio::task::AbortHandle, Option<String>)>,
    urls: BTreeMap<String, u64>,
}

impl Questions {
    fn emit(&mut self, handler: Option<&Handler>, event: Event) {
        let (request_id, url) = match &event {
            Event::InputSettled { request_id } => {
                if let Some((job, url)) = self.active.remove(request_id) {
                    job.abort();
                    if let Some(url) = url {
                        self.urls.remove(&url);
                    }
                }
                return;
            }
            Event::Elicitation { request_id, params } => (
                *request_id,
                params["elicitationId"]
                    .as_str()
                    .filter(|_| params["mode"] == "url")
                    .map(str::to_owned),
            ),
            Event::Permission { request_id, .. } => (*request_id, None),
            _ => return,
        };
        let duplicate = url.as_ref().is_some_and(|key| self.urls.contains_key(key));
        let url = url.filter(|_| !duplicate);
        if let Some(key) = &url {
            self.urls.insert(key.clone(), request_id);
        }
        let answer = handler.filter(|_| !duplicate).map(|h| h(event));
        let task = self.jobs.spawn(async move {
            let decision = match answer {
                Some(future) => future.await,
                None => Control::Cancel,
            };
            (
                request_id,
                match decision {
                    Control::Cancel => Control::Dismiss { request_id },
                    other => other,
                },
            )
        });
        self.active.insert(request_id, (task, url));
    }
}

pub(super) const MAX_PENDING_REQUESTS: usize = 32;

pub(super) fn valid_elicitation(params: &Value) -> bool {
    match params["mode"].as_str() {
        Some("url") => {
            params["url"].is_string()
                && params["elicitationId"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty())
        }
        Some("form") | None => params["requestedSchema"]["properties"].is_object(),
        _ => false,
    }
}

// Dropping a setup future (including on timeout) cannot leave a partially read
// response or an outstanding host operation on a reusable connection.
struct Exchange<'a> {
    transport: &'a mut Transport,
    settled: bool,
}

impl Drop for Exchange<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.transport.close();
        }
    }
}

/// Keep one reader throughout initialization, login, configuration and history.
/// User input pauses the agent deadline for at most five minutes in total.
pub(super) async fn complete_request_with_timeout(
    transport: &mut Transport,
    method: &'static str,
    params: Value,
    mut on_update: impl FnMut(Value),
    budget: Duration,
) -> Result<Value, AcpError> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut exchange = Exchange {
        transport,
        settled: false,
    };
    let transport = &mut *exchange.transport;
    let id = transport.request(method, params).await?;
    let mut questions = Questions::default();
    let handler = transport
        .input_handler
        .as_ref()
        .and_then(|weak| weak.upgrade());
    let mut pending = Pending::default();
    let mut deadline = Instant::now() + budget;
    let hard_limit = deadline + Duration::from_secs(300);
    loop {
        let before = Instant::now();
        let waiting = !questions.active.is_empty();
        let frame = tokio::select! {
            biased;
            _ = sleep_until(if waiting { hard_limit } else { deadline }) => {
                return Err(AcpError::Timeout(method));
            }
            Some(answer) = questions.jobs.join_next(), if !questions.jobs.is_empty() => {
                match answer {
                    Ok((key, result)) if questions.active.contains_key(&key) => {
                        handle_control(transport, &mut pending, result, &mut |event| {
                            questions.emit(handler.as_deref(), event)
                        }).await?;
                    }
                    Err(error) if error.is_panic() => {
                        return Err(AcpError::InvalidResponse("input handler failed"));
                    }
                    _ => {}
                }
                None
            }
            Some(job) = pending.jobs.join_next(), if !pending.jobs.is_empty() => {
                pending.complete(transport, job).await?;
                None
            }
            frame = transport.read() => Some(frame?),
        };
        if waiting {
            deadline = (deadline + before.elapsed()).min(hard_limit);
        }
        let Some(mut frame) = frame else { continue };
        let incoming = frame_is_request(&frame);
        match frame["method"].as_str() {
            Some("session/update") if !incoming => on_update(frame["params"].take()),
            Some("auth/status_update") if !incoming => {
                transport.update_auth_status(frame["params"].take())
            }
            Some("$/cancel_request") if !incoming => {
                cancel_native(transport, &mut pending, &frame, &mut |event| {
                    questions.emit(handler.as_deref(), event)
                })
                .await?
            }
            Some("elicitation/complete") if !incoming => {
                if let Some(key) = frame["params"]["elicitationId"]
                    .as_str()
                    .and_then(|id| questions.urls.get(id))
                    .copied()
                {
                    settle_request(transport, &mut pending, key, None, &mut |event| {
                        questions.emit(handler.as_deref(), event)
                    })
                    .await?;
                }
            }
            Some(_) if incoming => {
                dispatch(
                    session.as_deref(),
                    transport,
                    id,
                    frame,
                    false,
                    &mut pending,
                    &mut |event| questions.emit(handler.as_deref(), event),
                )
                .await?
            }
            None if frame["id"].as_u64() == Some(id) => {
                finish(deadline, transport, &mut pending, &mut |event| {
                    questions.emit(handler.as_deref(), event)
                })
                .await?;
                // A well-framed RPC error also ends the exchange.
                exchange.settled = frame.get("result").is_some() || frame["error"].is_object();
                return response(method, frame);
            }
            _ => {}
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::AcpSession;
    use serde_json::json;

    #[tokio::test]
    async fn resume_rejects_foreign_session_and_requires_host_consent() {
        let script = r#"
        read -r init
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"resume":{}}}}}'
        read -r resume
        for session in foreign trusted; do
            printf '{"jsonrpc":"2.0","method":"fs/read_text_file","id":"read","params":{"sessionId":"%s","path":"%s/note"}}\n' "$session" "$PWD"
            IFS= read -r reply
            printf '%s\n' "$reply" >> frames
        done
        echo '{"jsonrpc":"2.0","id":1,"result":{}}'
        "#;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("note"), "granted").unwrap();
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            root.clone(),
        );
        launch.enable_host_tools();
        launch.set_input_handler(|event| async move {
            let Event::Permission {
                host_request: true,
                request_id,
                ..
            } = event
            else {
                panic!("unexpected request")
            };
            Control::Approve {
                request_id,
                option_id: "allow_once".into(),
            }
        });
        tokio::time::timeout(
            Duration::from_secs(5),
            AcpSession::launch(&launch, Some("trusted")),
        )
        .await
        .unwrap()
        .unwrap();
        let frames: Vec<Value> = std::fs::read_to_string(root.join("frames"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(frames[0]["error"]["code"], -32602);
        assert_eq!(frames[1]["result"]["content"], "granted");
    }

    #[tokio::test]
    async fn setup_replies_to_abandoned_input_and_closes_on_broken_exchange() {
        let script = r#"
        read -r first
        echo '{"jsonrpc":"2.0","id":"input","method":"elicitation/create","params":{"requestId":0,"requestedSchema":{"properties":{}}}}'
        echo '{"jsonrpc":"2.0","id":0,"result":{}}'
        IFS= read -r reply
        printf '%s' "$reply" > reply
        read -r second
        echo 'invalid'
        "#;
        let dir = tempfile::tempdir().unwrap();
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            dir.path().into(),
        );
        launch.set_elicitation_handler(|_| pending());
        let mut transport = Transport::spawn(&launch).unwrap();
        let request = || json!({"sessionId":"s"});
        let limit = Duration::from_secs(5);
        complete_request_with_timeout(&mut transport, "session/load", request(), |_| {}, limit)
            .await
            .unwrap();
        assert!(transport.is_open());
        assert!(complete_request_with_timeout(
            &mut transport,
            "session/resume",
            request(),
            |_| {},
            limit
        )
        .await
        .is_err());
        assert!(!transport.is_open());
        let reply: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("reply")).unwrap()).unwrap();
        assert_eq!(
            reply,
            json!({"jsonrpc":"2.0","id":"input","result":{"action":"cancel"}})
        );
    }

    use std::future::pending;

    #[tokio::test]
    async fn setup_preserves_direction_and_id_type_during_nested_cancellation() {
        let script = r#"
        record() {
            IFS= read -r line || exit 10
            printf '%s\n' "$line" >> frames
        }
        record
        echo '{"jsonrpc":"2.0","method":"elicitation/create","id":0,"params":{"mode":"form","requestId":0,"message":"pending","requestedSchema":{"properties":{}}}}'
        echo '{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":0}}'
        record
        echo '{"jsonrpc":"2.0","method":"elicitation/create","id":"0","params":{"mode":"form","requestId":7,"message":"foreign","requestedSchema":{"properties":{}}}}'
        record
        echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"systemPrompt":{}}}}}'
        record
        echo '{"jsonrpc":"2.0","method":"elicitation/create","id":"0","params":{"mode":"form","requestId":1,"message":"answer","requestedSchema":{"properties":{}}}}'
        record
        echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"created"}}'
        "#;
        let dir = tempfile::tempdir().unwrap();
        let mut launch = Launch::stdio(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            dir.path().to_owned(),
        );
        launch.set_system_prompt_append("instructions");
        launch.set_elicitation_handler(|params| async move {
            match params["message"].as_str() {
                Some("pending") => pending().await,
                Some("answer") => json!({"action":"decline"}),
                _ => panic!("foreign request reached the owner"),
            }
        });
        let session =
            tokio::time::timeout(Duration::from_secs(5), AcpSession::launch(&launch, None))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(session.session_id(), "created");
        assert!(session.system_prompt_appended());
        let frames: Vec<Value> = std::fs::read_to_string(dir.path().join("frames"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(frames[0]["method"], "initialize");
        assert_eq!(frames[1]["id"], 0);
        assert_eq!(frames[1]["error"]["code"], -32800);
        assert_eq!(frames[2]["id"], "0");
        assert_eq!(frames[2]["error"]["code"], -32602);
        assert_eq!(
            frames[3]["params"]["systemPrompt"],
            json!({"content":[{"text":"instructions","type":"text"}],"mode":"append"})
        );
        assert_eq!(
            frames[4],
            json!({"id":"0","jsonrpc":"2.0","result":{"action":"decline"}})
        );
    }
}
