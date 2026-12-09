use super::*;
use std::collections::BTreeMap;

impl RuntimeWorkRpcHandler {
    pub(super) fn stand_in_feedback_attention(
        &self,
        store: &LocalTaskStore,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        self.verify_local_stand_in_owner(user)?;
        let mut attention = json!({});
        let mut errors = json!({});
        match store.issue_comment_subscriptions(user, &self.device_id) {
            Ok(subscriptions) => {
                let mut issue_gaps = BTreeMap::new();
                for subscription in subscriptions.iter().filter(|record| {
                    record["status"] == "active" && !record["retentionGap"].is_null()
                }) {
                    if let Some(role) = subscription["roleId"].as_str() {
                        *issue_gaps.entry(role.to_owned()).or_insert(0usize) += 1;
                    }
                }
                attention["issueRetentionGapsByRole"] = json!(issue_gaps);
                match self.deleted_issue_feedback_counts(store, user, &subscriptions) {
                    Ok(counts) => attention["issueDeletedByRole"] = json!(counts),
                    Err(error) => {
                        log_executor_event(
                            "Issue feedback attention unavailable",
                            &[("code", error.code.clone())],
                        );
                        errors["issueDeleted"] = json!(error.code);
                    }
                }
            }
            Err(error) => {
                let code = settings_error(error).code;
                log_executor_event(
                    "Issue feedback attention unavailable",
                    &[("code", code.clone())],
                );
                errors["issueDeleted"] = json!(code);
                errors["issueRetentionGaps"] = json!(code);
            }
        }
        match self.dingtalk_pending_feedback_attention(user) {
            Ok(dingtalk) => {
                attention["dingTalkAmbiguousCount"] = dingtalk["ambiguousCount"].clone();
                attention["dingTalkDeletedCount"] = dingtalk["deletedCount"].clone();
            }
            // The DingTalk reader repeats the ownership check. If authority
            // changed during the earlier Issue reads, expose no stale counts.
            Err(error)
                if matches!(
                    error.code.as_str(),
                    "permission_denied" | "backend_connection_unavailable"
                ) =>
            {
                return Err(error);
            }
            Err(error) => {
                log_executor_event(
                    "DingTalk feedback attention unavailable",
                    &[("code", error.code.clone())],
                );
                errors["dingTalk"] = json!(error.code);
            }
        }
        if errors.as_object().is_some_and(|errors| !errors.is_empty()) {
            attention["errors"] = errors;
        }
        Ok(attention)
    }

    fn deleted_issue_feedback_counts(
        &self,
        store: &LocalTaskStore,
        user: i64,
        subscriptions: &[Value],
    ) -> Result<BTreeMap<String, usize>, AppIpcError> {
        let deleted: BTreeMap<_, _> = subscriptions
            .iter()
            .filter(|record| {
                record["scope"] == "explicit"
                    && record["status"] == "active"
                    && record["taskId"].as_str().is_some_and(|task| {
                        self.store.is_deleted_archived_task_id(task)
                            || (!record["orphanedAt"].is_null()
                                && self.local_task_link(task).is_none())
                    })
            })
            .filter_map(|record| {
                Some((
                    record["id"].as_str()?.to_owned(),
                    record["activation"].clone(),
                ))
            })
            .collect();
        let mut counts = BTreeMap::new();
        if deleted.is_empty() {
            return Ok(counts);
        }
        for feedback in store
            .pending_issue_feedback(user, &self.device_id)
            .map_err(settings_error)?
        {
            if let Some(role) = feedback["roleId"].as_str().filter(|_| {
                feedback["subscriptions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|witness| {
                        witness["id"].as_str().and_then(|id| deleted.get(id))
                            == Some(&witness["activation"])
                    })
            }) {
                *counts.entry(role.to_owned()).or_default() += 1;
            }
        }
        Ok(counts)
    }
}
