//! Reconcile private instance results through the same durable, owner-bound
//! inbox as Issue feedback. A run identifier is scoped to the exact recipient.
use super::*;

fn key(row: &Value) -> Option<(&str, i64, &str)> {
    Some((
        row["issue_id"].as_str()?,
        row["team_id"].as_i64()?,
        row["run_id"].as_str()?,
    ))
}

fn result_delivery(subscription: &Value, receipt: &Value) -> Option<Value> {
    let source = &subscription["source"];
    let (issue, _, run) = key(&source["run"])?;
    let status = receipt["status"].as_str()?;
    if source["id"] != issue
        || key(&source["run"]) != key(receipt)
        || !source["instance"].is_string()
        || source["instance"] != receipt["instance_id"]
        || !matches!(status, "completed" | "failed" | "cancelled")
    {
        return None;
    }
    Some(json!({
        "taskId":subscription["taskId"],"roleId":subscription["roleId"],
        "reason":"agent_result","priority":4,"aggregate":false,"notBefore":0,
        "event":{"commentId":format!("agent-result:{run}"),"issueId":issue,
            "projectId":null,"projectStore":"independent",
            "body":format!("Private agent run {run} ended with status {status}. Verify the result before sharing an authorized summary.\n{}",receipt["output"].as_str().unwrap_or_default())}
    }))
}

impl RuntimeWorkRpcHandler {
    pub(super) fn schedule_agent_receipts(&self, user: i64, runs: Vec<Value>) {
        // One in-flight sweep per account, independent of ordinary inbox
        // processing. A slow service never accumulates more scheduled sweeps.
        let gate = self.task_send_gate(&format!("instance-receipts:{user}"));
        let Ok(guard) = gate.try_lock_owned() else {
            return;
        };
        let handler = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            let Ok(store) = handler.issue_store_pool.open(&handler.task_store_path) else {
                log_executor_event("Agent receipt store unavailable", &[]);
                return;
            };
            for chunk in runs.chunks(FEED_BATCH) {
                if let Err(error) = handler.collect_agent_receipts(&store, user, chunk).await {
                    log_executor_event(
                        "Agent receipt collection deferred",
                        &[("code", error.code)],
                    );
                    break;
                }
            }
        });
    }

    async fn collect_agent_receipts(
        &self,
        store: &LocalTaskStore,
        user: i64,
        batch: &[Value],
    ) -> Result<(), AppIpcError> {
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != user {
            return Err(denied("The receiving account changed"));
        }
        let runs = batch
            .iter()
            .map(|s| &s["source"]["run"])
            .collect::<Vec<_>>();
        let response = Self::runtime_http_on(
            &connection,
            reqwest::Method::POST,
            "/v1/personal-issues/agent-run-receipts",
            Some(&json!({"runs":runs})),
        )
        .await?;
        if self
            .backend_connection_snapshot()?
            .as_ref()
            .is_none_or(|current| {
                super::super::runtime_owner::connection_owner_key(current)
                    != super::super::runtime_owner::connection_owner_key(&connection)
            })
        {
            return Err(denied("The receiving account changed"));
        }
        let results = response["runs"]
            .as_array()
            .ok_or_else(|| invalid("Invalid receipt page"))?
            .iter()
            .filter_map(|row| Some((key(row)?, row)))
            .collect::<BTreeMap<_, _>>();
        for subscription in batch {
            let Some(receipt) = key(&subscription["source"]["run"]).and_then(|id| results.get(&id))
            else {
                continue;
            };
            if receipt["status"] == "unavailable" {
                store
                    .settle_issue_comment_subscription(subscription, "revoked")
                    .map_err(settings_error)?;
            } else if let Some(delivery) = result_delivery(subscription, receipt) {
                store
                    .queue_issue_feedback(subscription, &delivery)
                    .map_err(settings_error)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn only_the_original_address_can_complete_the_wait() {
    let run = json!({"issue_id":"issue","team_id":7,"run_id":"r"});
    let subscription = json!({"source":{"id":"issue","instance":"original","run":run}});
    let mut receipt = run;
    receipt["instance_id"] = json!("original");
    receipt["status"] = json!("running");
    assert!(result_delivery(&subscription, &receipt).is_none());
    receipt["status"] = json!("completed");
    assert!(result_delivery(&subscription, &receipt).is_some());
    for field in ["instance_id", "issue_id", "team_id", "run_id"] {
        let mut stale = receipt.clone();
        stale[field] = json!("other");
        assert!(result_delivery(&subscription, &stale).is_none());
    }
}
