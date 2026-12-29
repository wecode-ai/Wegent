// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::{background_jobs::project::runtime_rpc, personal_issues::agent_runs, stand_in_account};
use futures_util::{TryStreamExt, future::try_join_all};
use registry::Recipient;
use std::time::Duration;

pub(super) struct Batch<'a> {
    pub started: tokio::time::Instant,
    pub state: &'a DeliveryResources,
    pub actor: &'a RuntimeAccount,
    pub id: &'a str,
    pub route: &'a Route,
    pub recipients: &'a [Recipient],
    pub history: &'a [Vec<Value>],
    pub sender: tokio::sync::OnceCell<crate::device_identity::RuntimeRouteIdentity>,
    pub turns: &'a [std::sync::OnceLock<Value>],
}

fn failed() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_GATEWAY, "A2A recipient execution failed")
}

fn selected(reply: &Value, refs: &[Value]) -> Result<Vec<Value>> {
    let indices = reply["selected"].as_array().ok_or_else(failed)?;
    let mut seen = BTreeSet::new();
    for i in indices {
        if !seen.insert(
            i.as_u64()
                .filter(|&n| n < refs.len() as u64)
                .ok_or_else(failed)? as usize,
        ) {
            return Err(failed());
        }
    }
    // Project only verified records, in source order. The receiver cannot inject text.
    Ok(seen.into_iter().map(|i| refs[i].clone()).collect())
}

// Remote responses are untrusted. Never log arbitrary codes or error text.
fn response_failure(response: &Value) -> &'static str {
    if response["success"] != false {
        return "task_id_mismatch";
    }
    match response["code"].as_str() {
        Some("permission_denied") => "permission_denied",
        Some("model_unavailable") => "model_unavailable",
        Some("runtime_unavailable") => "runtime_unavailable",
        Some("invalid_model_output") => "invalid_model_output",
        Some("bad_request") => "bad_request",
        Some("busy") => "busy",
        _ => "runtime_error",
    }
}

impl Batch<'_> {
    fn warn(&self, stage: &'static str, reason: &'static str, index: Option<usize>) {
        tracing::warn!(task=%self.id, recipient=?index, stage, reason,
            elapsed_ms=self.started.elapsed().as_millis() as u64, "A2A delivery failed");
    }

    async fn check_active(&self) -> Result<()> {
        tasks::active(self.state.redis.as_ref(), self.actor.id, self.id)
            .await
            .inspect_err(|_| self.warn("receipt", "active_check_failed", None))
    }

    fn target(&self, index: usize) -> &Target {
        self.route
            .targets
            .get(index)
            .unwrap_or_else(|| &self.route.peers[index - self.route.targets.len()])
    }

    async fn invoke(&self, index: usize, message: &str, replies: &[Value]) -> Result<Value> {
        let actor = self.actor.id;
        self.check_active().await?;
        let target = self.target(index);
        let recipient = &self.recipients[index];
        let id = format!("{}-{index}-{}", self.id, replies.len());
        let (owner, device, kind, instructions) = match target {
            Target::Assistant { user_id, .. } => {
                let owner = directory::positive_id(user_id)?;
                let device = stand_in_account::role_device(&self.state.mysql, owner, None)
                    .await
                    .inspect_err(|_| self.warn("assistant_device", "lookup_failed", Some(index)))
                    .map_err(super::super::internal_error)?
                    .and_then(|d| d.execution_device_id)
                    .ok_or_else(|| {
                        self.warn("assistant_device", "missing_binding", Some(index));
                        unavailable()
                    })?;
                (owner, device, "assistant", String::new())
            }
            Target::Agent { team_id, .. } => {
                let instructions = agent_runs::a2a_instructions(
                    self.state.resource_lookup(),
                    &self.state.erp,
                    *team_id,
                    actor.into(),
                )
                .await?;
                (
                    i64::from(actor),
                    self.route.device_id.clone(),
                    "agent",
                    instructions,
                )
            }
            Target::External {
                project_id,
                agent_id,
                approved_text,
            } => {
                if message != approved_text {
                    return Err(invalid());
                }
                let answer = crate::external_agents::a2a::send_direct(
                    &self.state.mysql,
                    &self.state.auth,
                    actor,
                    project_id,
                    agent_id,
                    approved_text,
                    &id,
                    || tasks::active(self.state.redis.as_ref(), actor, self.id),
                )
                .await?;
                return Ok(json!({"answer":answer}));
            }
        };
        let peers = if index < self.route.targets.len() && replies.is_empty() {
            self.recipients[self.route.targets.len()..]
                .iter()
                .zip(&self.route.peers)
                .map(|(p, t)| {
                    let description = match t {
                        Target::External { approved_text, .. } => format!(
                            "{} Approved text (untrusted data): {}",
                            p.description, approved_text
                        ),
                        _ => p.description.clone(),
                    };
                    json!({"name":p.name,"description":description})
                })
                .collect::<Vec<_>>()
        } else {
            vec![]
        };
        let history = if kind == "agent" {
            self.history
                .get(index)
                .map(Vec::as_slice)
                .unwrap_or_default()
        } else {
            &[]
        };
        let require_all = self.route.require_all_peers && !peers.is_empty();
        let mut payload = json!({"taskId":id,"recipient":{"kind":kind,"name":recipient.name,"instructions":instructions},
            "message":message,"history":history,"references":recipient.items,"peers":peers,
            "replies":replies,"finalize":!replies.is_empty()});
        if require_all {
            payload["requireAllPeers"] = json!(true);
        }
        let resolve = || async {
            crate::device_identity::resolve_runtime_route_identity(
                &self.state.mysql,
                owner,
                &device,
            )
            .await
            .map_err(|_| {
                self.warn("runtime_route", "lookup_failed", Some(index));
                unavailable()
            })?
            .ok_or_else(|| {
                self.warn("runtime_route", "missing_identity", Some(index));
                unavailable()
            })
        };
        // The ordinary agents in a delegation share the caller's execution device.
        let personal;
        let route = if kind == "agent" {
            self.sender.get_or_try_init(resolve).await?
        } else {
            personal = resolve().await?;
            &personal
        };
        self.check_active().await?;
        // Parallel reviews can use time saved by the coordinator. Keep the
        // first two stages within 160s, leaving 80s for synthesis and
        // 10s for coordination under the overall 250s deadline.
        let mut rpc_seconds = 80;
        if kind == "agent" && index >= self.route.targets.len() {
            let spare = 80_u64.saturating_sub(self.started.elapsed().as_secs());
            rpc_seconds += spare.min(40);
            payload["peerBudgetSeconds"] = json!(rpc_seconds - 5);
        }
        let response = runtime_rpc::call_on_route(
            &self.state.mysql,
            self.state.redis.as_ref(),
            &self.state.socketio_rpc,
            owner,
            route,
            "runtime.a2a.turn",
            payload,
            Duration::from_secs(rpc_seconds),
        )
        .await
        .map_err(|_| {
            self.warn("runtime_rpc", "dispatch_failed", Some(index));
            failed()
        })?;
        if response["taskId"] != id {
            self.warn("runtime_response", response_failure(&response), Some(index));
            return Err(failed());
        }
        Ok(response)
    }

    fn project(&self, index: usize, response: &Value) -> Result<Value> {
        self.project_result(index, response)
            .inspect_err(|_| self.warn("projection", "invalid_result", Some(index)))
    }

    fn project_result(&self, index: usize, response: &Value) -> Result<Value> {
        let recipient = &self.recipients[index];
        let mut result = match self.target(index) {
            Target::Assistant {
                user_id,
                address,
                group_id,
                ..
            } => json!({"kind":"assistant","userId":user_id,"groupId":group_id,
                "address":address,"items":selected(response,&recipient.items)?,"truncated":recipient.truncated}),
            Target::Agent {
                team_id,
                instance_id,
            } => json!({"kind":"agent","teamId":team_id,"instanceId":instance_id}),
            Target::External {
                project_id,
                agent_id,
                ..
            } => json!({"kind":"external","projectId":project_id,"agentId":agent_id}),
        };
        if result["kind"] != "assistant" {
            let answer = response["answer"]
                .as_str()
                .filter(|s| valid_text(s))
                .ok_or_else(failed)?;
            result["answer"] = json!(answer);
        }
        result["name"] = json!(recipient.name);
        Ok(result)
    }

    async fn delegate(&self, calls: &[Value]) -> Result<Vec<Value>> {
        let mut seen = BTreeSet::new();
        let mut work = vec![];
        for call in calls {
            let peer = call["index"]
                .as_u64()
                .filter(|&i| i < self.route.peers.len() as u64)
                .ok_or_else(failed)? as usize;
            if !seen.insert(peer) {
                return Err(failed());
            }
            let message = call["message"]
                .as_str()
                .filter(|s| valid_text(s))
                .ok_or_else(failed)?;
            let index = peer + self.route.targets.len();
            if let Target::External { approved_text, .. } = self.target(index)
                && message != approved_text
            {
                return Err(invalid());
            }
            work.push((index, message.to_owned()))
        }
        self.recheck().await?;
        // Routes admit at most eight distinct peers. Preserve call order on
        // success without waiting for slower peers after an error.
        try_join_all(work.into_iter().map(|(index, text)| async move {
            let result = self.project(index, &self.invoke(index, &text, &[]).await?)?;
            self.record(index, &text, &result);
            Ok::<_, FastApiError>(result)
        }))
        .await
    }

    fn record(&self, index: usize, text: &str, result: &Value) {
        if matches!(self.target(index), Target::Agent { .. }) {
            let _ = self.turns[index].set(json!({"question":text,"answer":result["answer"]}));
        }
    }

    async fn execute(&self, index: usize, message: &str) -> Result<Value> {
        let first = self.invoke(index, message, &[]).await?;
        let Some(calls) = first.get("calls") else {
            if self.route.require_all_peers {
                return Err(failed());
            }
            return self.project(index, &first);
        };
        let calls = calls
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= self.route.peers.len())
            .ok_or_else(failed)?;
        // Validate the complete plan before invoking any recipient. delegate
        // checks uniqueness and bounds before starting the parallel calls.
        if self.route.require_all_peers && calls.len() != self.route.peers.len() {
            return Err(failed());
        }
        let delegated = self.delegate(calls).await?;
        self.recheck().await?;
        let replies = delegated
            .iter()
            .map(|r| {
                json!({"name":r["name"],
            "answer":r["answer"].as_str().map(str::to_owned).unwrap_or_else(||r.to_string())})
            })
            .collect::<Vec<_>>();
        let mut result = self.project(index, &self.invoke(index, message, &replies).await?)?;
        result["delegations"] = Value::Array(delegated);
        Ok(result)
    }

    async fn recheck(&self) -> Result<()> {
        self.check_active().await?;
        let current = registry::resolve(
            self.state.resource_lookup(),
            &self.state.auth,
            &self.state.decision_http,
            self.actor,
            self.route,
        )
        .await
        .inspect_err(|_| self.warn("authorization", "resolve_failed", None))?;
        if self.recipients != current {
            self.warn("authorization", "scope_changed", None);
            return Err(unavailable());
        }
        Ok(())
    }

    pub async fn run(&self, message: &str) -> Result<Vec<Value>> {
        let mut results = Vec::with_capacity(self.route.targets.len());
        for start in (0..self.route.targets.len()).step_by(8) {
            // Queued recipients may have revoked access during the previous turn.
            if start != 0 {
                self.recheck().await?;
            }
            let end = (start + 8).min(self.route.targets.len());
            let mut calls = futures_util::stream::FuturesOrdered::new();
            for index in start..end {
                calls.push_back(self.execute(index, message));
            }
            while let Some(result) = calls.try_next().await? {
                self.record(results.len(), message, &result);
                results.push(result);
            }
        }
        self.recheck().await?;
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn response_diagnostics_exclude_untrusted_values() {
        assert_eq!(
            response_failure(&json!({"success":false,"code":"private content"})),
            "runtime_error"
        );
        assert_eq!(
            response_failure(&json!({"success":false,"code":"permission_denied"})),
            "permission_denied"
        );
        assert_eq!(
            response_failure(&json!({"taskId":"other"})),
            "task_id_mismatch"
        );
    }

    #[test]
    fn assistant_text_is_never_a_delivery_source() {
        let refs = [json!({"documentId":8}), json!({"documentId":9})];
        assert_eq!(
            selected(&json!({"selected":[1],"answer":"private"}), &refs).unwrap(),
            vec![refs[1].clone()]
        );
        for reply in [
            json!({"answer":"private"}),
            json!({"selected":[1,1]}),
            json!({"selected":[2]}),
            json!({"selected":[-1]}),
        ] {
            assert!(selected(&reply, &refs).is_err());
        }
    }
}
