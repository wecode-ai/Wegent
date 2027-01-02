// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use tokio::{
    sync::watch,
    task::{AbortHandle, JoinSet},
};
use wegent_acp_harness::{ApprovalMetadata, PermissionOption};

/// One set per prompt. Native IDs can be reused by the agent after settlement.
/// Keys here are monotonic client IDs, so a late answer cannot grant a new call.
#[derive(Default)]
pub(super) struct Inputs {
    jobs: JoinSet<()>,
    pending: BTreeMap<u64, (AbortHandle, Option<String>)>,
    urls: BTreeMap<String, u64>,
}

impl Inputs {
    pub(super) fn settle(&mut self, id: u64) {
        if let Some((job, url)) = self.pending.remove(&id) {
            if let Some(url) = url {
                self.urls.remove(&url);
            }
            job.abort();
        }
    }

    pub(super) fn complete(&mut self, url: &str, control: &mpsc::Sender<Control>) {
        if let Some(id) = self.urls.remove(url) {
            self.settle(id);
            let _ = control.try_send(Control::Dismiss { request_id: id });
        }
    }

    pub(super) fn elicit(&mut self, request_id: u64, params: Value, ctx: Interaction<'_>) {
        let url = params["elicitationId"]
            .as_str()
            .filter(|_| params["mode"] == "url")
            .map(str::to_owned);
        if let Some(key) = &url {
            let Entry::Vacant(slot) = self.urls.entry(key.clone()) else {
                let _ = ctx.control.try_send(Control::Dismiss { request_id });
                return;
            };
            slot.insert(request_id);
        }
        let sink = ctx.sink.clone();
        let id = ctx.id(request_id);
        self.start(request_id, url, ctx.control, async move {
            let result = sink.elicit(id, params, ctx.revocation).await;
            Control::Elicitation { request_id, result }
        });
    }

    pub(super) fn approve(
        &mut self,
        request_id: u64,
        tool_call: Value,
        options: Vec<PermissionOption>,
        automatic: bool,
        ctx: Interaction<'_>,
    ) {
        let sink = ctx.sink.clone();
        let id = ctx.id(request_id);
        let handler = ctx.handler.clone();
        let task_id = ctx.task_id.to_owned();
        self.start(request_id, None, ctx.control, async move {
            let allow_once = options.iter().any(|o| o.kind == "allow_once");
            let allowed = if automatic && allow_once {
                !*ctx.revocation.borrow()
                    && handler
                        .is_local_task_execution_accepting_notifications(&task_id, ctx.execution_id)
            } else {
                sink.decide_acp(id, tool_call, allow_once, Some(ctx.revocation))
                    .await
            };
            permission_decision(request_id, allowed, options)
        });
    }

    fn start(
        &mut self,
        id: u64,
        url: Option<String>,
        control: &mpsc::Sender<Control>,
        answer: impl std::future::Future<Output = Control> + Send + 'static,
    ) {
        while self.jobs.try_join_next().is_some() {}
        let control = control.clone();
        let handle = self.jobs.spawn(async move {
            let _ = control.send(answer.await).await;
        });
        self.pending.insert(id, (handle, url));
    }
}

pub(super) struct Interaction<'a> {
    pub handler: &'a RuntimeWorkRpcHandler,
    pub task_id: &'a str,
    pub execution_id: u64,
    pub sink: &'a ShellRuntimeEventSink,
    pub control: &'a mpsc::Sender<Control>,
    pub revocation: watch::Receiver<bool>,
}

impl Interaction<'_> {
    fn id(&self, request_id: u64) -> String {
        format!("acp-{}-{request_id}", self.execution_id)
    }
}

pub(super) fn log_permission(id: &str, execution_id: u64, meta: &ApprovalMetadata) {
    let safe =
        |value: &Option<String>| antigravity::diagnostic_id(value.as_deref().unwrap_or_default());
    log_executor_event(
        "ACP permission metadata",
        &[
            ("task_id", id.to_owned()),
            ("execution_id", execution_id.to_string()),
            ("decision", safe(&meta.decision)),
            ("mode", safe(&meta.mode)),
            ("trigger_type", safe(&meta.trigger_type)),
        ],
    );
}

pub(super) fn permission_decision(
    request_id: u64,
    allowed: bool,
    options: Vec<PermissionOption>,
) -> Control {
    let kind = if allowed { "allow_once" } else { "reject_once" };
    match options.into_iter().find(|option| option.kind == kind) {
        Some(option) => Control::Approve {
            request_id,
            option_id: option.option_id,
        },
        None => Control::Dismiss { request_id },
    }
}
