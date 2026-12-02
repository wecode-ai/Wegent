use super::*;
use std::collections::BTreeMap;

impl RuntimeWorkRpcHandler {
    pub(super) fn stand_in_feedback_attention(
        &self,
        store: &LocalTaskStore,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        self.verify_local_stand_in_owner(user)?;
        let subscriptions = store
            .issue_comment_subscriptions(user, &self.device_id)
            .unwrap_or_else(|error| {
                log_executor_event(
                    "Issue feedback attention unavailable",
                    &[("code", settings_error(error).code)],
                );
                Vec::new()
            });
        let mut issue_gaps = BTreeMap::new();
        for subscription in subscriptions
            .iter()
            .filter(|record| record["status"] == "active" && !record["retentionGap"].is_null())
        {
            if let Some(role) = subscription["roleId"].as_str() {
                *issue_gaps.entry(role.to_owned()).or_insert(0usize) += 1;
            }
        }
        let issue_counts = match self.deleted_issue_feedback_counts(store, user, &subscriptions) {
            Ok(counts) => counts,
            Err(error) => {
                log_executor_event(
                    "Issue feedback attention unavailable",
                    &[("code", error.code)],
                );
                BTreeMap::new()
            }
        };
        let dingtalk = self
            .dingtalk_pending_feedback_attention(user)
            .unwrap_or_else(|error| {
                log_executor_event(
                    "DingTalk feedback attention unavailable",
                    &[("code", error.code)],
                );
                Value::Null
            });
        Ok(
            json!({"issueDeletedByRole":issue_counts,"issueRetentionGapsByRole":issue_gaps,
            "dingTalkAmbiguousCount":dingtalk["ambiguousCount"].as_u64().unwrap_or(0),
            "dingTalkDeletedCount":dingtalk["deletedCount"].as_u64().unwrap_or(0)}),
        )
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
