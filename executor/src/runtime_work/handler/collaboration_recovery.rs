// SPDX-License-Identifier: Apache-2.0

//! Report stalled coordination through the existing durable, authorized Issue outbox.
use super::*;
use crate::runtime_work::store::collaboration_rounds::STOPPED_DISPATCH;
use crate::runtime_work::store::issue_publications::{self, PUBLIC_REPLIES};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy)]
pub(super) enum Stage {
    Outcomes,
    Publication,
    Profiles,
    Continuation,
}

impl Stage {
    fn message(self) -> &'static str {
        match self {
            Self::Outcomes => "负责人暂时无法读取本轮成员状态。",
            Self::Publication => "成员已结束，暂时无法登记负责人的后续会话。",
            Self::Profiles => "负责人会话已登记，暂时无法刷新本轮运行配置。",
            Self::Continuation => "成员已结束，负责人后续会话尚未成功启动。",
        }
    }
}

// Limit concurrent backend requests, not the number of rounds that can
// wait for a human. Never hold a permit while sleeping or sending a turn.
pub(super) static ROUND_REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);

pub(super) fn dispatch_stopped(link: &RuntimeTaskLink) -> bool {
    let stopped = &link.runtime_handle[STOPPED_DISPATCH];
    stopped.is_string() && stopped == &link.runtime_handle["collaborationDispatchTaskId"]
}

// Only an explicit dispatch stop retires a manager's recoverable round.
// Cancelling one message must leave the coordinator and its members alone.
pub(in crate::runtime_work::handler) struct DispatchStop<'a> {
    dispatch: &'a str,
    pub(in crate::runtime_work::handler) recorded: bool,
    round: Option<(String, String)>,
}

fn changed() -> AppIpcError {
    AppIpcError::new("conflict", "The manager dispatch or round has changed")
}

impl<'a> DispatchStop<'a> {
    pub(in crate::runtime_work::handler) fn requested(
        handler: &RuntimeWorkRpcHandler,
        payload: &'a Value,
        task: &str,
        message: Option<&str>,
    ) -> Result<Option<Self>, AppIpcError> {
        let Some(value) = payload.get("stopDispatchTaskId") else {
            return Ok(None);
        };
        let dispatch = value
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(changed)?;
        if message.is_some() || task.strip_suffix("-manager-initial") != Some(dispatch) {
            return Err(changed());
        }
        handler
            .store
            .read_task(task, |link| {
                if link.runtime_handle["collaborationDispatchTaskId"] != dispatch {
                    return Err(changed());
                }
                let round = link
                    .runtime_handle
                    .get(CLOUD_COLLABORATION_ROUND_KEY)
                    .map(|round| {
                        if round["manager_runtime_task_id"] != task {
                            return Err(changed());
                        }
                        Ok((
                            round["dispatch_id"]
                                .as_str()
                                .ok_or_else(changed)?
                                .to_owned(),
                            round["round_id"].as_str().ok_or_else(changed)?.to_owned(),
                        ))
                    })
                    .transpose()?;
                Ok(Some(Self {
                    dispatch,
                    round,
                    recorded: dispatch_stopped(link),
                }))
            })
            .ok_or_else(changed)?
    }

    // A lost confirmation can be retried after the user has started unrelated
    // work in this conversation. Never interrupt that work to repeat a stop.
    pub(in crate::runtime_work::handler) fn receipt(
        &self,
        handler: &RuntimeWorkRpcHandler,
        task: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        handler
            .store
            .read_task(task, |link| {
                if !self.matches(link) {
                    return Err(changed());
                }
                if dispatch_stopped(link)
                    && link
                        .runtime_handle
                        .get(CLOUD_COLLABORATION_ROUND_KEY)
                        .is_none()
                {
                    let mut response = task_action_success(link);
                    response["cleanupPending"] = json!(false);
                    response["stoppedDispatchTaskId"] = json!(self.dispatch);
                    return Ok(Some(response));
                }
                if self.recorded {
                    return Err(changed());
                }
                Ok(None)
            })
            .ok_or_else(changed)?
    }

    fn matches(&self, link: &RuntimeTaskLink) -> bool {
        link.runtime_handle["collaborationDispatchTaskId"] == self.dispatch
            && link
                .runtime_handle
                .get(CLOUD_COLLABORATION_ROUND_KEY)
                .is_none_or(|round| {
                    self.round.as_ref().is_some_and(|(dispatch, id)| {
                        round["manager_runtime_task_id"] == link.local_task_id
                            && round["dispatch_id"] == *dispatch
                            && round["round_id"] == *id
                    })
                })
    }

    // Called with the task send gate held. The conditional write removes the
    // round from both recovery indexes and rejects late dispatch callbacks.
    pub(in crate::runtime_work::handler) fn confirm(
        self,
        handler: &RuntimeWorkRpcHandler,
        task: &str,
        response: &mut Value,
    ) -> Result<(), AppIpcError> {
        if response["cleanupPending"] != false || handler.is_busy_for_message_sequence(task) {
            return Ok(());
        }
        handler
            .store
            .try_update_task_metadata_when(
                task,
                |link| !link.running && link.status != "running" && self.matches(link),
                |link| {
                    if let Some(handle) = link.runtime_handle.as_object_mut() {
                        handle.remove(CLOUD_COLLABORATION_ROUND_KEY);
                        handle.insert(STOPPED_DISPATCH.to_owned(), json!(self.dispatch));
                    }
                },
            )
            .map_err(|_| AppIpcError::new("storage_error", "Unable to persist the manager stop"))?
            .ok_or_else(changed)?;
        response["stoppedDispatchTaskId"] = json!(self.dispatch);
        Ok(())
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn ensure_current_round(
        &self,
        command: &CloudCollaborationRoundCommand,
    ) -> Result<(), String> {
        match self
            .store
            .is_pending_collaboration_round(&command.manager_runtime_task_id, &command.round_id)
        {
            Ok(true) => Ok(()),
            Ok(false) => Err("Collaboration round is no longer active".to_owned()),
            Err(error) => Err(error.to_string()),
        }
    }

    pub(super) async fn wait_for_server_round(
        &self,
        command: &CloudCollaborationRoundCommand,
    ) -> Result<Vec<Value>, String> {
        let query = json!({
            "loop_item_id": command.item_id,
            "human_assignment_ids": command.human_assignment_ids,
            "dispatch_id": command.dispatch_id,
            "round_id": command.round_id,
            "defer_results": true,
            "execution_ids": command.assignments.iter().filter_map(|a| a["execution_id"].as_i64()).collect::<Vec<_>>(),
        });
        let mut failures = 0;
        let mut interval = CLOUD_COLLABORATION_POLL_INTERVAL;
        loop {
            let response = {
                let _permit = ROUND_REQUESTS.acquire().await.map_err(|e| e.to_string())?;
                self.ensure_current_round(command)?;
                self.backend_assignment_outcomes(&command.project_id, &query)
                    .await
            };
            match response {
                Ok(outcomes) if cloud_collaboration_round_is_complete(command, &outcomes) => {
                    return Ok(outcomes);
                }
                Ok(outcomes) => {
                    failures = 0;
                    if !outcomes.iter().any(|o| o["status"] == "waiting_for_reply") {
                        interval = CLOUD_COLLABORATION_POLL_INTERVAL;
                    } else {
                        sleep(interval).await;
                        interval = (interval * 2).min(Duration::from_secs(30));
                        continue;
                    }
                }
                Err(error) => {
                    if !error.retryable {
                        return Err(error.message);
                    }
                    log_executor_event(
                        "cloud collaboration status unavailable",
                        &[
                            ("round_id", command.round_id.clone()),
                            ("error", error.message),
                        ],
                    );
                    self.delay_round_retry(command, Stage::Outcomes, &mut failures)
                        .await;
                    continue;
                }
            }
            sleep(CLOUD_COLLABORATION_POLL_INTERVAL).await;
        }
    }

    // A failed attempt may contain private model configuration or an HTTP body.
    // Never copy it to the public Issue. The local log keeps the diagnostic.
    pub(super) fn report_round_blocked(
        &self,
        command: &CloudCollaborationRoundCommand,
        stage: Stage,
        retrying: bool,
    ) {
        let task = &command.manager_runtime_task_id;
        let key = format!(
            "{:x}",
            Sha256::digest(
                json!([
                    "coordination-blocked",
                    command.dispatch_id,
                    command.round_id,
                    stage.message(),
                    retrying
                ])
                .to_string()
                .as_bytes()
            )
        );
        let action = if retrying {
            "本轮已保留，将自动重试。无需重新派工。"
        } else {
            "本轮已保留。请检查执行设备、会话权限和协作配置，修复后重新连接执行器以继续原轮次。"
        };
        let result = self.store.try_update_task(task, |link| {
            let round = &link.runtime_handle[CLOUD_COLLABORATION_ROUND_KEY];
            if link.status == "archived"
                || round["round_id"] != command.round_id
                || round["dispatch_id"] != command.dispatch_id
            {
                return;
            }
            let origin = json!({"type":"issue_dispatch","dispatchRole":"manager",
                "dispatchId":command.dispatch_id,"cloudProjectId":command.project_id,
                "loopItemId":command.item_id});
            let report = json!({"origin":origin, "body":format!("{}{}",stage.message(),action),
                "messageId":key, "publicTurn":{}});
            issue_publications::update(
                &mut link.runtime_handle,
                PUBLIC_REPLIES,
                &key,
                Some(report),
                true,
            );
        });
        if matches!(result, Ok(Some(_))) {
            self.sync_public_issue_replies(task);
        } else {
            log_executor_event(
                "collaboration failure notice unavailable",
                &[
                    ("manager_task_id", task.clone()),
                    ("round_id", command.round_id.clone()),
                ],
            );
        }
    }

    pub(super) async fn delay_round_retry(
        &self,
        command: &CloudCollaborationRoundCommand,
        stage: Stage,
        failures: &mut u32,
    ) {
        *failures = failures.saturating_add(1);
        if *failures == CLOUD_COLLABORATION_LAUNCH_MAX_ATTEMPTS {
            self.report_round_blocked(command, stage, true);
        }
        let delay = CLOUD_COLLABORATION_LAUNCH_RETRY_INTERVAL * (1 << (*failures - 1).min(5));
        let jitter = u64::from(Sha256::digest(command.round_id.as_bytes())[0]);
        sleep(delay + Duration::from_millis(jitter)).await;
    }
}
