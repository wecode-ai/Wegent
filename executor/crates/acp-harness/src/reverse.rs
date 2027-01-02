// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};
use tokio::task::{AbortHandle, JoinSet};

use super::{
    host::{Action, CommitGuard, ALLOW},
    requests::{valid_elicitation, Id, MAX_PENDING_REQUESTS},
    AcpError, Control, Event, PermissionOption, Transport,
};

enum Request {
    Permission(BTreeSet<String>),
    Elicitation,
    Host(Action),
    Running(AbortHandle, CommitGuard),
}

#[derive(Default)]
pub(super) struct Pending {
    by_native_id: BTreeMap<Id, u64>,
    entries: BTreeMap<u64, (Value, Request)>,
    pub(super) jobs: JoinSet<(u64, std::io::Result<Value>)>,
}

type JobResult = Result<(u64, std::io::Result<Value>), tokio::task::JoinError>;

impl Pending {
    fn revoke(&self, request_id: u64) -> bool {
        match self.entries.get(&request_id) {
            Some((_, Request::Running(_, guard))) => guard.try_cancel(),
            _ => true,
        }
    }

    // Resolve all write races before awaiting any transport I/O.
    pub(super) fn revoke_all(&self) -> Vec<u64> {
        self.entries
            .keys()
            .copied()
            .filter(|&id| self.revoke(id))
            .collect()
    }

    pub(super) async fn complete(
        &mut self,
        session: &mut Transport,
        job: JobResult,
    ) -> Result<(), AcpError> {
        match job {
            Ok((request_id, result)) => {
                if let Some((id, _)) = self.remove(request_id) {
                    if result.is_err() {
                        if let Some(host) = session.host.as_mut() {
                            host.abandon(request_id);
                        }
                    }
                    reply(session, id, result).await?;
                }
            }
            Err(e) if e.is_panic() => {
                return Err(AcpError::InvalidResponse("host operation failed"))
            }
            _ => {}
        }
        Ok(())
    }

    fn remove(&mut self, request_id: u64) -> Option<(Value, Request)> {
        let (id, request) = self.entries.remove(&request_id)?;
        self.by_native_id
            .remove(&Id::parse(&id).expect("validated request ID"));
        Some((id, request))
    }

    async fn start(&mut self, session: &mut Transport, request_id: u64) -> Result<(), AcpError> {
        let Some((id, Request::Host(action))) = self.entries.remove(&request_id) else {
            unreachable!()
        };
        match session
            .host
            .as_mut()
            .expect("granted host")
            .start(request_id, action)
        {
            Ok((guard, operation)) => {
                let handle = self
                    .jobs
                    .spawn(async move { (request_id, operation.await) });
                self.entries
                    .insert(request_id, (id, Request::Running(handle, guard)));
                Ok(())
            }
            Err(error) => {
                self.by_native_id
                    .remove(&Id::parse(&id).expect("validated request ID"));
                reply(session, id, Err(error)).await
            }
        }
    }
}

async fn reply(
    session: &mut Transport,
    id: Value,
    result: std::io::Result<Value>,
) -> Result<(), AcpError> {
    use std::io::ErrorKind;
    match result {
        Ok(value) => session.reply(id, value).await,
        Err(error) => {
            session
                .reject(
                    id,
                    match error.kind() {
                        ErrorKind::NotFound => -32002,
                        ErrorKind::InvalidInput | ErrorKind::InvalidData => -32602,
                        ErrorKind::PermissionDenied => -32001,
                        _ => -32603,
                    },
                )
                .await
        }
    }
}

pub(super) async fn dispatch(
    scope: Option<&str>,
    session: &mut Transport,
    prompt_id: u64,
    mut frame: Value,
    cancelling: bool,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    let id = frame["id"].take();
    let Some(key) = Id::parse(&id) else {
        return session.reject(id, -32602).await;
    };
    if pending.by_native_id.contains_key(&key) {
        return Err(AcpError::InvalidResponse("duplicate request ID"));
    }
    let form = frame["method"] == "elicitation/create";
    let permission = frame["method"] == "session/request_permission";
    if !form && !permission && session.host.is_none() {
        return session.reject(id, -32601).await;
    }
    let params = &frame["params"];
    let scope = if form && params.get("requestId").is_some() {
        params.get("sessionId").is_none() && params["requestId"] == prompt_id
    } else {
        scope.is_some_and(|id| params["sessionId"] == id)
    };
    if !scope {
        return session.reject(id, -32602).await;
    }
    let request_id = session.next_input_id;
    let (request, event) = if form || permission {
        let Some((event, options)) =
            input_request(session, request_id, form, frame["params"].take())
        else {
            return session.reject(id, -32602).await;
        };
        (
            options.map_or(Request::Elicitation, Request::Permission),
            Some(event),
        )
    } else {
        match Action::parse(frame, request_id) {
            Ok((action, event)) => {
                if !session
                    .host
                    .as_ref()
                    .is_some_and(|host| host.contains(&action))
                {
                    return session.reject(id, -32001).await;
                }
                (Request::Host(action), event)
            }
            Err(code) => return session.reject(id, code).await,
        }
    };
    if cancelling
        || pending.entries.len() >= MAX_PENDING_REQUESTS
        || pending.jobs.len() >= MAX_PENDING_REQUESTS
        || matches!(&request, Request::Permission(options) if options.is_empty())
    {
        return cancel(session, id, request).await;
    }
    session.next_input_id += 1;
    pending.by_native_id.insert(key, request_id);
    pending.entries.insert(request_id, (id, request));
    if let Some(event) = event {
        emit(event);
        Ok(())
    } else {
        pending.start(session, request_id).await
    }
}

async fn cancel(session: &mut Transport, id: Value, request: Request) -> Result<(), AcpError> {
    match request {
        Request::Permission(_) => {
            session
                .reply(id, json!({"outcome":{"outcome":"cancelled"}}))
                .await
        }
        Request::Elicitation => session.reply(id, json!({"action":"cancel"})).await,
        Request::Host(_) => session.reject(id, -32001).await,
        Request::Running(task, _) => {
            task.abort();
            session.reject(id, -32800).await
        }
    }
}

fn input_request(
    session: &Transport,
    request_id: u64,
    form: bool,
    mut params: Value,
) -> Option<(Event, Option<BTreeSet<String>>)> {
    if form {
        if !valid_elicitation(&params) {
            return None;
        }
        return Some((Event::Elicitation { request_id, params }, None));
    }
    let approval_metadata = session.profile.approval_metadata(&params);
    let mut options: Vec<PermissionOption> =
        serde_json::from_value(params["options"].take()).ok()?;
    if !params["toolCall"].is_object() {
        return None;
    }
    let mut option_ids = BTreeSet::new();
    if options
        .iter()
        .any(|option| option.option_id.is_empty() || !option_ids.insert(&option.option_id))
    {
        return None;
    }
    // A Wework decision for a single call cannot grant permission to future calls.
    options.retain(|option| matches!(option.kind.as_str(), "allow_once" | "reject_once"));
    let ids = options
        .iter()
        .map(|option| option.option_id.clone())
        .collect();
    Some((
        Event::Permission {
            host_request: false,
            request_id,
            tool_call: params["toolCall"].take(),
            options,
            approval_metadata,
        },
        Some(ids),
    ))
}

pub(super) async fn settle_request(
    session: &mut Transport,
    pending: &mut Pending,
    request_id: u64,
    decision: Option<Value>,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    if decision.is_none() && !pending.revoke(request_id) {
        return Ok(());
    }
    if let Some((id, request)) = pending.remove(request_id) {
        if !matches!(request, Request::Running(..)) {
            emit(Event::InputSettled { request_id });
        }
        return match decision {
            Some(value) => session.reply(id, value).await,
            None => {
                if matches!(request, Request::Running(..)) {
                    if let Some(host) = session.host.as_mut() {
                        host.abandon(request_id);
                    }
                }
                cancel(session, id, request).await
            }
        };
    }
    Ok(())
}

pub(super) async fn finish(
    deadline: tokio::time::Instant,
    session: &mut Transport,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    for request_id in pending.revoke_all() {
        if let Some((_, Request::Running(task, _))) = pending.remove(request_id) {
            if let Some(host) = session.host.as_mut() {
                host.abandon(request_id);
            }
            task.abort();
        } else {
            emit(Event::InputSettled { request_id });
        }
    }
    // An agent can finish the prompt before reading our reply. Committed writes
    // must still settle before this session is returned to the reuse pool.
    let settle = async {
        while !pending.entries.is_empty() {
            let job = pending
                .jobs
                .join_next()
                .await
                .ok_or(AcpError::InvalidResponse("missing committed write"))?;
            pending.complete(session, job).await?;
        }
        Ok(())
    };
    match tokio::time::timeout_at(deadline, settle).await {
        Ok(result) => result,
        Err(_) => {
            // The blocking worker owns its permit until the committed write exits.
            // Never reuse a connection whose final write is still outstanding.
            session.host = None;
            session.close();
            Err(AcpError::Timeout("settling committed host writes"))
        }
    }
}
pub(super) async fn handle_control(
    session: &mut Transport,
    pending: &mut Pending,
    control: Control,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    match control {
        Control::Approve {
            request_id,
            option_id,
        } => match pending.entries.get(&request_id) {
            Some((_, Request::Permission(options))) if options.contains(&option_id) => {
                settle_request(
                    session,
                    pending,
                    request_id,
                    Some(json!({"outcome":{"outcome":"selected","optionId":option_id}})),
                    emit,
                )
                .await?;
            }
            Some((_, Request::Host(_))) if option_id == ALLOW => {
                emit(Event::InputSettled { request_id });
                pending.start(session, request_id).await?;
            }
            Some((_, Request::Host(_))) => {
                settle_request(session, pending, request_id, None, emit).await?
            }
            _ => {}
        },
        Control::Elicitation { request_id, result } => {
            if matches!(
                pending.entries.get(&request_id),
                Some((_, Request::Elicitation))
            ) {
                settle_request(session, pending, request_id, Some(result), emit).await?;
            }
        }
        Control::Dismiss { request_id } => {
            settle_request(session, pending, request_id, None, emit).await?;
        }
        Control::Cancel => {}
    }
    Ok(())
}
pub(super) async fn cancel_native(
    session: &mut Transport,
    pending: &mut Pending,
    frame: &Value,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    let Some(key) = Id::parse(&frame["params"]["requestId"]) else {
        return Ok(());
    };
    if let Some(&request_id) = pending.by_native_id.get(&key) {
        if !pending.revoke(request_id) {
            return Ok(());
        }
        if let Some((id, request)) = pending.remove(request_id) {
            if let Request::Running(task, _) = request {
                if let Some(host) = session.host.as_mut() {
                    host.abandon(request_id);
                }
                task.abort();
            } else {
                emit(Event::InputSettled { request_id });
            }
            session.reject(id, -32800).await?;
        }
    }
    Ok(())
}
