//! Reconcile private instance results through the same durable, owner-bound
//! inbox as Issue feedback. A run identifier is scoped to the exact recipient.
use super::*;

pub(super) fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

// One unusable reference must not prevent unrelated receipts from advancing.
pub(super) fn valid_reference(source: &Value) -> bool {
    let run = &source["run"];
    key(run).is_some_and(|(issue, team, request)| {
        !issue.is_empty()
            && issue.len() <= 64
            && source["id"] == issue
            && team > 0
            && valid_key(request)
            && run["instance_id"] == source["instance"]
            && run["instance_id"].as_str().is_some_and(valid_key)
    })
}

fn key(row: &Value) -> Option<(&str, i64, &str)> {
    Some((
        row["issue_id"].as_str()?,
        row["team_id"].as_i64()?,
        row["request_id"].as_str()?,
    ))
}

fn result_delivery(subscription: &Value, receipt: &Value) -> Option<Value> {
    let source = &subscription["source"];
    let (issue, _, _) = key(&source["run"])?;
    let run = receipt["run_id"].as_str()?;
    let status = receipt["status"].as_str()?;
    if source["id"] != issue
        || key(&source["run"]) != key(receipt)
        || !source["instance"].is_string()
        || source["instance"] != receipt["instance_id"]
        || !matches!(status, "completed" | "failed" | "cancelled")
    {
        return None;
    }
    let note = if receipt["output_truncated"] == true {
        " Excerpt only. Open the original result to verify it."
    } else {
        ""
    };
    Some(json!({
        "taskId":subscription["taskId"],"roleId":subscription["roleId"],
        "reason":"agent_result","priority":4,"aggregate":false,"notBefore":0,
        "event":{"commentId":format!("agent-result:{run}"),"issueId":issue,
            "projectId":null,"projectStore":"independent",
            "body":format!("Private agent run {run} ended with status {status}.{note} Verify the result before sharing an authorized summary.\n{}",receipt["output"].as_str().unwrap_or_default())}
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

    async fn read_agent_receipts(&self, user: i64, batch: &[Value]) -> Result<Value, AppIpcError> {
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
        Ok(response)
    }

    // Called lazily after command reconciliation. Remember decisions only for
    // this window. Model admission independently checks live authority again.
    pub(super) async fn check_pending_results(
        &self,
        user: i64,
        pending: &[Value],
        subscriptions: &HashMap<String, Value>,
    ) -> HashMap<String, Option<bool>> {
        let mut decisions = HashMap::new();
        let mut entries = Vec::new();
        let mut batch = Vec::new();
        for feedback in pending
            .iter()
            .filter(|f| f["reason"] == "agent_result")
            .take(FEED_BATCH)
        {
            let Some(id) = feedback["id"].as_str() else {
                continue;
            };
            let witness = &feedback["subscriptions"][0];
            let Some(sub) = witness["id"]
                .as_str()
                .and_then(|id| subscriptions.get(id))
                .filter(|s| {
                    witness_key(s) == witness_key(witness)
                        && receipts::valid_reference(&s["source"])
                })
            else {
                decisions.insert(id.to_owned(), Some(false));
                continue;
            };
            entries.push((id, feedback));
            batch.push(sub.clone());
        }
        if !batch.is_empty() {
            let response = self.read_agent_receipts(user, &batch).await;
            for (index, (id, feedback)) in entries.into_iter().enumerate() {
                let decision = response
                    .as_ref()
                    .ok()
                    .and_then(|r| r["runs"].get(index))
                    .map(|row| {
                        result_delivery(&batch[index], row)
                            .is_some_and(|current| current["event"] == feedback["event"])
                    });
                decisions.insert(id.to_owned(), decision);
            }
        }
        decisions
    }

    pub(super) async fn authorized_agent_result(
        &self,
        user: i64,
        subscription: &Value,
        feedback: &Value,
    ) -> Result<bool, AppIpcError> {
        if feedback["reason"] != "agent_result" {
            return Ok(true);
        }
        let response = self
            .read_agent_receipts(user, std::slice::from_ref(subscription))
            .await?;
        Ok(result_delivery(subscription, &response["runs"][0])
            .is_some_and(|current| current["event"] == feedback["event"]))
    }

    async fn collect_agent_receipts(
        &self,
        store: &LocalTaskStore,
        user: i64,
        batch: &[Value],
    ) -> Result<(), AppIpcError> {
        let response = self.read_agent_receipts(user, batch).await?;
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
            if receipt["status"] == "pending"
                && subscription["activation"]
                    .as_str()
                    .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                    .is_some_and(|t| chrono::Utc::now().signed_duration_since(t).num_minutes() >= 6)
            {
                store
                    .settle_issue_comment_subscription(subscription, "expired")
                    .map_err(settings_error)?;
            } else if receipt["status"] == "unavailable" {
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
    let run =
        json!({"issue_id":"issue","team_id":7,"request_id":"request","instance_id":"original"});
    let subscription = json!({"source":{"id":"issue","instance":"original","run":run}});
    assert!(valid_reference(&subscription["source"]));
    let mut invalid = subscription["source"].clone();
    invalid["id"] = json!("x".repeat(65));
    invalid["run"]["issue_id"] = invalid["id"].clone();
    assert!(!valid_reference(&invalid));
    let mut receipt = run;
    receipt["run_id"] = json!("r");
    receipt["instance_id"] = json!("original");
    receipt["status"] = json!("running");
    assert!(result_delivery(&subscription, &receipt).is_none());
    receipt["status"] = json!("completed");
    assert!(result_delivery(&subscription, &receipt).is_some());
    for field in ["instance_id", "issue_id", "team_id", "request_id"] {
        let mut stale = receipt.clone();
        stale[field] = json!("other");
        assert!(result_delivery(&subscription, &stale).is_none());
    }
}
