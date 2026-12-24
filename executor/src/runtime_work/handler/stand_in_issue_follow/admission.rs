//! An accepted automatic message remains bound to its current follow grant.
use super::*;

fn binding_id(request: &ExecutionRequest) -> Result<&str, AppIpcError> {
    request
        .extra
        .get("issueFeedbackId")
        .and_then(Value::as_str)
        .ok_or_else(|| denied("Missing Issue feedback receipt"))
}

pub(super) fn active_feedback_witnesses(
    store: &LocalTaskStore,
    record: &Value,
) -> Result<Vec<Value>, AppIpcError> {
    let mut subscriptions = Vec::new();
    for witness in record["subscriptions"].as_array().into_iter().flatten() {
        let Some(id) = witness["id"].as_str() else {
            continue;
        };
        if let Some(subscription) = store
            .issue_comment_subscription(id)
            .map_err(settings_error)?
            .filter(|subscription| {
                subscription["status"] == "active"
                    && subscription["activation"] == witness["activation"]
                    && subscription["userId"] == record["userId"]
                    && subscription["deviceId"] == record["deviceId"]
                    && subscription["roleId"] == record["roleId"]
            })
        {
            subscriptions.push(subscription);
        }
    }
    subscriptions.sort_by_key(|subscription| subscription["scope"] != "explicit");
    Ok(subscriptions)
}

type FeedbackGrants = Vec<(Value, Vec<Value>)>;

pub(super) fn needs_participant(role: &Value, source: &Value, subscription: &Value) -> bool {
    let scope = subscription["scope"].as_str().unwrap_or_default();
    scope.starts_with("participating_")
        || (scope == "passive_following"
            && source["store"] != "independent"
            && crate::task_runtime::personal_stand_in::role_receives_participating_issues(role))
}

impl RuntimeWorkRpcHandler {
    fn issue_feedback_binding(
        &self,
        request: &ExecutionRequest,
    ) -> Result<(LocalTaskStore, Value, FeedbackGrants), AppIpcError> {
        let id = binding_id(request)?;
        let user = request
            .extra
            .get("user_id")
            .and_then(Value::as_i64)
            .filter(|user| *user >= 0)
            .ok_or_else(|| denied("Missing Issue feedback owner"))?;
        self.verify_local_stand_in_owner(user)?;
        let origin = request.extra.get("origin").unwrap_or(&Value::Null);
        let role_id = origin["standInId"].as_str().unwrap_or("@primary");
        let task = request
            .extra
            .get("runtimeLocalTaskId")
            .and_then(Value::as_str)
            .or_else(|| origin["runtimeTaskId"].as_str())
            .unwrap_or(&request.task_id);
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let batch = store.issue_feedback_batch(id).map_err(settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        if !settings["lifecycle"]["status"].is_null() {
            return Err(denied("The assistant is stopped"));
        }
        let role = stand_in_identities(&settings)
            .into_iter()
            .find(|role| {
                role["id"] == role_id
                    && role["enabled"] == true
                    && self.stand_in_role_runs_here(role)
            })
            .ok_or_else(|| denied("The assistant is disabled or moved"))?;
        let mut grants = Vec::new();
        let records = store.issue_feedback_records(id).map_err(settings_error)?;
        let mut source = None;
        for record in records {
            if record["userId"] != user
                || record["deviceId"] != self.device_id
                || record["roleId"] != role_id
                || !matches!(record["status"].as_str(), Some("pending" | "delivered"))
            {
                return Err(denied("Issue feedback is no longer available"));
            }
            let recorded = record["taskId"].as_str().unwrap_or_default();
            let event = &record["event"];
            let current = event_source(event);
            if batch.as_ref().is_some_and(|batch| {
                batch["source"] != current
                    || batch["canonical"] != canonical_source(origin, &current)
                    || batch["commandTask"] != task
                    || record["aggregate"] != true
                    || record["priority"]
                        .as_i64()
                        .is_none_or(|priority| priority > 2)
            }) {
                return Err(denied("Issue feedback batch source or delivery changed"));
            }
            if source.as_ref().is_some_and(|source| *source != current) {
                return Err(denied("Issue feedback contains multiple sources"));
            }
            source = Some(current);
            if recorded != task {
                let config = json!({"userId":user,"id":role_id,"projectStore":event["projectStore"],"projectId":event["projectId"]});
                let issue = json!({"id":event["issueId"]});
                let identity = super::super::stand_in::stand_in_issue_identity(&config, &issue);
                if recorded != identity
                    || self.store.issue_conversation(&identity).as_deref() != Some(task)
                {
                    return Err(denied("Issue feedback belongs to another conversation"));
                }
            }
            let subscriptions = active_feedback_witnesses(&store, &record)?;
            if subscriptions.is_empty() {
                return Err(denied("Issue feedback was cancelled before execution"));
            }
            grants.push((record, subscriptions));
        }
        if grants.is_empty() {
            return Err(denied("Issue feedback is no longer available"));
        }
        Ok((store, role, grants))
    }

    /// Persist evidence of a definite rejection at a gate before native input.
    fn record_feedback_rejection(&self, request: &ExecutionRequest) {
        if let Ok(id) = binding_id(request) {
            if let Ok(store) = LocalTaskStore::open(self.task_store_path.as_ref()) {
                let _ = store.reject_issue_feedback_batch(id);
            }
        }
    }

    pub(in crate::runtime_work::handler) fn validate_issue_feedback_binding(
        &self,
        request: &ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let result = self.issue_feedback_binding(request).map(|_| ());
        if result.is_err() {
            self.record_feedback_rejection(request);
        }
        result
    }

    pub(in crate::runtime_work::handler) async fn validate_issue_feedback_admission(
        &self,
        request: &ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let result = self.validate_feedback_admission_grants(request).await;
        if result.is_err() {
            self.record_feedback_rejection(request);
        }
        result
    }

    async fn validate_feedback_admission_grants(
        &self,
        request: &ExecutionRequest,
    ) -> Result<(), AppIpcError> {
        let (store, role, grants) = self.issue_feedback_binding(request)?;
        let first = &grants[0].0;
        let user = first["userId"].as_i64().unwrap_or_default();
        let source = event_source(&first["event"]);
        let issue = self.read_feedback_issue(&store, user, &source).await?;
        let origin = request.extra.get("origin").unwrap_or(&Value::Null);
        let mut participant = None;
        let context = IssueFeedbackContext {
            user,
            role: &role,
            issue: &issue,
        };
        for (feedback, subscriptions) in grants {
            if self
                .feedback_grant(
                    &store,
                    context,
                    origin,
                    &feedback,
                    &subscriptions,
                    &mut participant,
                )
                .await?
                .is_none()
            {
                return Err(denied("Issue comment scope is no longer enabled"));
            }
        }
        Ok(())
    }

    pub(super) async fn feedback_grant(
        &self,
        store: &LocalTaskStore,
        context: IssueFeedbackContext<'_>,
        origin: &Value,
        feedback: &Value,
        subscriptions: &[Value],
        participant: &mut Option<bool>,
    ) -> Result<Option<Value>, AppIpcError> {
        let IssueFeedbackContext { user, role, issue } = context;
        if !current_outcome(feedback, issue) {
            return Ok(None);
        }
        let source = event_source(&feedback["event"]);
        let canonical = canonical_source(origin, &source);
        if canonical && source["store"] == "cloud" && issue["permissions"]["execute"] != true {
            return Err(denied("Issue execution permission is unavailable"));
        }
        let mut needs_lookup = Vec::new();
        for subscription in subscriptions {
            if subscription["scope"] == "explicit" {
                if self.close_terminal_issue_follow(store, subscription, &issue["status"])? {
                    continue;
                }
                if origin.is_null()
                    || subscription["taskId"] != feedback["taskId"]
                    || !self
                        .authorized_agent_result(user, subscription, feedback)
                        .await?
                {
                    continue;
                }
                if matches!(
                    origin["type"].as_str(),
                    Some("connection_work" | "dingtalk_work")
                ) {
                    let task = feedback["taskId"].as_str().unwrap_or_default();
                    let Some(link) = self.local_task_link(task) else {
                        continue;
                    };
                    self.validate_followup_role(store, user, role, &link)
                        .await?;
                }
                return Ok(Some(subscription.clone()));
            }
            if needs_participant(role, &source, subscription) {
                needs_lookup.push(subscription);
                continue;
            }
            if self.valid_passive_feedback_with_participant(
                user,
                role,
                subscription,
                feedback,
                issue,
                false,
            ) {
                return Ok(Some(subscription.clone()));
            }
        }
        if needs_lookup.is_empty() {
            return Ok(None);
        }
        let is_participant = match *participant {
            Some(cached) => cached,
            None => {
                let value = self.is_comment_participant(store, user, &source).await?;
                *participant = Some(value);
                value
            }
        };
        for subscription in needs_lookup {
            if self.valid_passive_feedback_with_participant(
                user,
                role,
                subscription,
                feedback,
                issue,
                is_participant,
            ) {
                return Ok(Some(subscription.clone()));
            }
        }
        Ok(None)
    }
}
