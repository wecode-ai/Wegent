//! Validate and attach one durable wait to the current conversation.
use super::*;
use workbench_control::event_arguments::Step::Subscribe;

/// Cloud registrations are immutable. A reused client key must not transfer
/// an old decision to a different manager turn or an unprivileged session.
pub(super) fn successor_key(
    key: &str,
    previous: Option<&Value>,
    binding: Option<&Value>,
) -> Result<Option<String>, AppIpcError> {
    let Some(previous) = previous else {
        return Ok(None);
    };
    if previous.get("manager_binding") == binding {
        return Ok(None);
    }
    let binding = binding.ok_or_else(|| invalid("Subscription belongs to a manager decision"))?;
    let digest = Sha256::digest(wegent_protocol::connection_events::canonical_json(&json!(
        [key, binding]
    )));
    Ok(Some(format!("manager-wait:{digest:x}")))
}

#[test]
fn subscription_reuse_is_scoped_to_the_original_manager_turn() {
    let old = json!({"manager_binding":{"event_turn":"first"}});
    let next = json!({"event_turn":"second"});
    assert_eq!(
        successor_key("ci", Some(&old), old.get("manager_binding")).unwrap(),
        None
    );
    assert!(successor_key("ci", Some(&old), None).is_err());
    let key = successor_key("ci", Some(&old), Some(&next))
        .unwrap()
        .unwrap();
    assert_ne!(key, "ci");
    assert_eq!(
        successor_key("ci", Some(&old), Some(&next)).unwrap(),
        Some(key)
    );
    assert!(successor_key("ci", Some(&json!({})), Some(&next))
        .unwrap()
        .is_some());
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn prepare_comment_subscription(
        &self,
        link: &RuntimeTaskLink,
        context: &ControlContext,
        args: &Value,
    ) -> Result<SubscriptionGuard, AppIpcError> {
        let task = &link.local_task_id;
        let turn = &context.request.subtask_id;
        if !turn.starts_with(&format!("{task}-execution-")) {
            return Ok(None);
        }
        let Some(binding) = super::super::super::manager_event::binding(link, &context.request)
        else {
            return Ok(None);
        };
        let key = args["subscription_key"]
            .as_str()
            .filter(|k| k.len() <= 256)
            .ok_or_else(|| invalid("Invalid subscription key"))?;
        let filter = conditions::resolve(args)?;
        validate_filter(&filter)?;
        if args["source"]["providerId"] == timer::ID {
            timer::duration(args, &filter)?;
        }
        session::binding(link)?;
        // Serialize identical registrations, without blocking cancellation or listing.
        let guard = self
            .task_send_gate(&format!("manager-registration:{turn}"))
            .lock_owned()
            .await;
        let previous = |key: &str| {
            let id = self.subscription_id(task, key);
            event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &id),
                |state| Ok(state["operations"].get(&id).cloned()),
            )
        };
        let mut record = previous(key)?;
        if let Some(next) = successor_key(key, record.as_ref(), Some(&binding))? {
            record = previous(&next)?;
        }
        if record.is_none() {
            self.register_comment_wait(link, &binding).await?;
        }
        Ok(Some(guard))
    }

    pub(super) async fn arm_event_subscription(
        &self,
        context: &ControlContext,
        link: &RuntimeTaskLink,
        records: &serde_json::Map<String, Value>,
        args: &Value,
        key: &str,
        mut filter: Value,
    ) -> Result<Value, AppIpcError> {
        let task = &link.local_task_id;
        let id = self.subscription_id(task, key);
        let timer = args["source"]["providerId"] == timer::ID;
        let ci_binding = (!timer).then(|| ci::binding(link)).flatten();
        let manager = super::super::super::manager_event::binding(link, &context.request);
        let same_manager = |record: &Value| record.get("manager_binding") == manager.as_ref();
        let renewal = if args["git_wait"] == "merge" {
            merge_failure::renew(
                self,
                link,
                ci_binding.as_ref(),
                manager.as_ref(),
                &args["source"],
                &mut filter,
            )?
        } else {
            None
        };
        validate_filter(&filter)?;
        let mut intent = json!({"source":args["source"],"match":filter,
            "continuation":args["continuation"],"wait_for_event":args["wait_for_event"].as_bool().unwrap_or(false)});
        let seconds = if timer {
            timer::duration(args, &intent["match"])?
        } else {
            wait_seconds(args)
                .ok_or_else(|| invalid("timeout_seconds must be a positive 32-bit integer"))?
        };
        if seconds != DEFAULT_WAIT_SECONDS {
            intent["timeout_seconds"] = json!(seconds);
        }
        let previous_intent = intent.clone();
        if matches!(args["git_wait"].as_str(), Some("checks" | "merge")) {
            intent["source"]["observeCurrentStatus"] = json!(true);
        } else if intent["source"].get("observeCurrentStatus").is_some() {
            return Err(Subscribe.error(
                "source.observeCurrentStatus",
                "omit this field, set git_wait on the subscription",
            ));
        }
        let mut migrated_key = None;
        let merge = args["git_wait"] == "merge";
        if let Some(record) = records.get(&id) {
            if !same_manager(record) {
                return Err(invalid("Subscription belongs to another manager decision"));
            }
            let same_intent = record["intent"] == intent || record["intent"] == previous_intent;
            if !same_intent
                && (!merge
                    || !conditions::legacy_merge_retry(
                        &record["intent"],
                        &intent,
                        &previous_intent,
                    ))
            {
                return Err(Subscribe.error(
                    "subscription_key",
                    "already bound to different arguments, use a fresh key for a new wait",
                ));
            }
            session::validate(record, link)?;
            if !merge || record["wake_reason"] == "timeout" {
                return Ok(public_subscription(record));
            }
            // Cloud registrations are immutable. Reuse the active compatible intent, or
            // derive a successor from the current wait so multiple SHA changes can be applied.
            let active = records
                .iter()
                .filter(|(_, candidate)| {
                    same_manager(candidate)
                        && candidate.get("ci_binding") == ci_binding.as_ref()
                        && conditions::same_merge_wait(candidate, &intent, &record["session"])
                })
                .max_by_key(|(_, candidate)| {
                    candidate["intent"] == intent || candidate["intent"] == previous_intent
                });

            let Some((active_id, active)) = active else {
                return Ok(public_subscription(record));
            };
            if active["intent"] == intent || active["intent"] == previous_intent {
                session::validate(active, link)?;
                return Ok(public_subscription(active));
            }
            let digest = format!(
                "{:x}",
                Sha256::digest(wegent_protocol::connection_events::canonical_json(&intent))
            );
            let replacement = format!("merge-wait-v2:{active_id}:{digest}");
            // The derived key may already be terminal and outside the active set.
            let replacement_id = self.subscription_id(task, &replacement);
            let prior = event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Row("operations", &replacement_id),
                |state| Ok(state["operations"].get(&replacement_id).cloned()),
            )?;
            if let Some(migrated) = prior.as_ref() {
                if !same_manager(migrated) || migrated["intent"] != intent {
                    return Err(invalid("Merge wait replacement key already exists"));
                }
                session::validate(migrated, link)?;
                return Ok(public_subscription(migrated));
            }
            migrated_key = Some(replacement);
        }
        let key = migrated_key.as_deref().unwrap_or(key);
        let id = self.subscription_id(task, key);
        if args["continuation"].as_str().unwrap().len() > 16_384 {
            return Err(Subscribe.error("continuation", "expected at most 16384 bytes"));
        }
        let session = session::binding(link)?;
        let mut source = intent["source"].clone();
        for field in ["providerId", "profile", "kind", "id", "name"] {
            if source[field].as_str().is_none_or(|v| v.trim().is_empty()) {
                return Err(Subscribe.error(
                    &format!("source.{field}"),
                    "expected the non-empty string from discovery",
                ));
            }
        }
        let merge_waits: Vec<_> = records
            .iter()
            .filter(|(_, record)| {
                merge
                    && same_manager(record)
                    && record.get("ci_binding") == ci_binding.as_ref()
                    && conditions::same_merge_wait(record, &intent, &session)
            })
            .collect();
        let wants_goal_wait = intent["wait_for_event"] == true;
        let goal = if wants_goal_wait
            || merge_waits
                .iter()
                .any(|(_, record)| !record["waiting_goal"].is_null())
        {
            let response = self.get_task_goal(json!({"taskId":task})).await?;
            if response["accepted"] != true {
                return Err(invalid("Cannot read the current Goal"));
            }
            response["goal"].clone()
        } else {
            Value::Null
        };
        let identity = goal_identity(&goal);
        let already_waiting = goal["status"] == "blocked"
            && event_store::read(
                &self.event_subscription_path(),
                event_store::Scope::Waiting(task),
                |state| {
                    Ok(state["operations"]
                        .as_object()
                        .unwrap()
                        .values()
                        .any(|record| {
                            record["task_id"] == *task
                                && record["waiting_goal"] == identity
                                && matches!(
                                    record["status"].as_str(),
                                    Some("preparing" | "armed" | "pending")
                                )
                        }))
                },
            )?;
        let inherits_goal_wait = already_waiting
            && merge_waits
                .iter()
                .any(|(_, record)| record["waiting_goal"] == identity);
        let waiting_goal = (inherits_goal_wait
            || (wants_goal_wait && (goal["status"] == "active" || already_waiting)))
            .then_some(identity);
        let mut superseded = Vec::new();
        for (old_id, record) in merge_waits {
            if migrated_key.is_none()
                && record["intent"]["timeout_seconds"] == intent["timeout_seconds"]
                && record["match"] == intent["match"]
                && record["continuation"] == intent["continuation"]
                && record["waiting_goal"] == json!(waiting_goal)
                && (!wants_goal_wait || record["wait_for_event"] == true)
            {
                if ci_binding.is_some() {
                    Box::pin(self.authorize_ci_task(context, link)).await?;
                }
                return Ok(public_subscription(record));
            }
            superseded.push(old_id.as_str());
        }
        if ci_binding.is_some() {
            ci::verify_discovery(task, &args["source"]).await?;
            self.check_current_ci_binding(link)?;
        }
        source["enabledAfter"] = json!(chrono::Utc::now().to_rfc3339());
        source["policy"] = json!({"automatic":false,"askBeforeAct":true});
        let provider = source["providerId"].as_str().unwrap().to_owned();
        let scope = is_temporary_provider(&provider).then(|| task_scope(task));
        // Timers need only the durable deadline. External sources hold the activation
        // guard until their consumer is visible to collector maintenance.
        let (_activation, observation_id, after_sequence, initial_checkpoint) = if timer {
            (None, None, 0, Value::Null)
        } else {
            call_scoped(
                "validate",
                Some(&provider),
                source.clone(),
                scope.as_deref(),
            )
            .await?;
            let guard = self.connection_observation_activations.read().await;
            let (id, sequence, checkpoint) = self
                .attach_event_observation(&mut source, scope.as_deref())
                .await?;
            (Some(guard), Some(id), sequence, checkpoint)
        };
        let mut record = json!({"subscription_key":key,"task_id":task,"device_id":self.device_id,"session":session,
            "intent":intent,"source":source,"match":intent["match"],"continuation":intent["continuation"],
            "wait_for_event":intent["wait_for_event"],"observation_id":observation_id,"after_sequence":after_sequence,"initial_sequence":after_sequence,"status":if waiting_goal.is_some() { "preparing" } else { "armed" },
            "waiting_goal":waiting_goal});
        if let Some(binding) = manager {
            record["manager_binding"] = binding;
        }
        if timer && link.runtime == "acp" {
            if let Some(turn) = timer::acp_generation(link) {
                record["timer_turn"] = turn;
            }
        }
        if let Some(binding) = ci_binding {
            record["ci_binding"] = binding;
            // Discovery and activation may outlive the Issue assignment.
            Box::pin(self.authorize_ci_task(context, link)).await?;
        }
        if !timer && scope.is_none() && self.cloud_connection_observations.load(Ordering::Acquire) {
            let owner = Self::local_connection_user(&self.require_runtime_connection()?)?;
            let device = self.cloud_device_id()?;
            let cloud_id = format!(
                "{:x}",
                Sha256::digest(wegent_protocol::connection_events::canonical_json(&json!(
                    [device, task, key]
                )))
            );
            record["cloud_registration"] = json!({"owner_id":owner,"device_id":device,"subscription_id":cloud_id,"initial_checkpoint":initial_checkpoint});
            record["status"] = json!("preparing");
        }
        self.save_event_subscription_replacing(&id, &record, &superseded)?;
        drop(renewal);
        for old_id in superseded {
            self.remove_queued_event_continuation(old_id, &records[old_id])
                .await?;
        }
        if record["status"] == "preparing" {
            if let Err(error) = self.prepare_event_subscription(&id, &mut record).await {
                record["error_code"] = json!(error.code);
                self.save_event_subscription(&id, &record)?;
                return Err(error);
            }
        }
        // Capture the activation window before returning, without another collection.
        if let Some(observation_id) = observation_id
            .filter(|_| record["status"] == "armed" && record["cloud_subscription"].is_null())
        {
            record = event_store::update(
                &self.event_subscription_path(),
                event_store::Scope::Activation(&observation_id, &id),
                |state| {
                    // Preserve the full capture, including provider status and collection time.
                    // Move it out temporarily instead of copying the entire event history.
                    let observation = state["observations"][&observation_id].take();
                    observations::validate_observation(&observation)?;
                    observations::capture_consumers(state, &observation_id, &observation);
                    state["observations"][&observation_id] = observation;
                    state["operations"]
                        .get(&id)
                        .cloned()
                        .ok_or_else(|| invalid("Subscription no longer exists"))
                },
            )?;
            self.save_event_subscription(&id, &record)?;
            if record["status"] == "pending" {
                self.connection_observation_wakeup.notify_one();
            }
        }
        Ok(public_subscription(&record))
    }
}
