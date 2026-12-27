//! One durable collector per exact provider/account/resource, with independent consumers.
use super::*;
use futures_util::{stream, StreamExt};
use wegent_protocol::connection_events::{canonical_json, event_identity, observation_identity};

pub(super) fn validate_observation(observation: &Value) -> Result<(), AppIpcError> {
    if !observation.is_object()
        || !observation["source"].is_object()
        || !observation["checkpoint"].is_object()
        || !observation["events"].is_array()
        || observation["sequence"].as_u64().is_none()
    {
        return Err(AppIpcError::new(
            "control_storage_failed",
            "Invalid observation source journal",
        ));
    }
    Ok(())
}

pub(super) fn has_captured_status(record: &Value) -> bool {
    // A pending timeout has no observation. A retry keeps its access error
    // until reauthorization. For event waits require the captured sequence.
    if record["wake_reason"] == "timeout" || record["pending_wakeup"] != true {
        return true;
    }
    let (Some(start), Some(after), Some(observed)) = (
        record["initial_sequence"].as_u64(),
        record["after_sequence"].as_u64(),
        record["observed_events"].as_u64(),
    ) else {
        return false;
    };
    after > start && observed >= after - start
}

// Keep the public status and the captured wakeup in the same journal write.
// A busy turn can defer delivery without reopening the shared observation.
pub(super) fn project_observation(record: &mut Value, observation: &Value, retained: &[Value]) {
    record["last_collected_at"] = observation["last_collected_at"].clone();
    record["resource_states"] = observation["resource_states"].clone();
    record["observed_events"] = json!(observation["sequence"]
        .as_u64()
        .unwrap_or_default()
        .saturating_sub(record["initial_sequence"].as_u64().unwrap_or_default()));
    if record["error_code"] != "observation_history_gap" {
        record["error_code"] = observation["error_code"].clone();
        record["retry_pending"] = observation["retry_pending"].clone();
    }
    if !record["error_code"].is_null() && record["status"] == "armed" {
        return;
    }
    let events: Vec<_> = retained.iter().rev()
        .filter(|entry| resource_delivery::active_observed_event(record, entry))
        .take(64)
        .map(|entry| {
            let event = &entry["event"];
            let external = &event["external"];
            json!({"key":entry["key"],"topicId":event["topicId"],"external":{
                "headSha":external["headSha"],"objectKind":external["objectKind"],
                "conclusion":external["payload"]["conclusion"],"status":external["payload"]["status"]
            }})
        })
        .collect();
    record["resource_events"] = Value::Array(events);
}

pub(super) fn capture_consumers(state: &mut Value, id: &str, observation: &Value) -> bool {
    let mut wakeup = false;
    let retained = observation["events"].as_array().unwrap();
    for record in state["operations"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .filter(|record| {
            record["observation_id"] == id
                && record["status"] == "armed"
                && record["cloud_subscription"].is_null()
        })
    {
        let after = record["after_sequence"].as_u64().unwrap_or_default();
        if retained
            .first()
            .and_then(|entry| entry["sequence"].as_u64())
            .is_some_and(|first| after.saturating_add(1) < first)
        {
            record["error_code"] = json!("observation_history_gap");
            record["retry_pending"] = json!(false);
            continue;
        }
        let deadline = subscription_deadline(record);
        let matching: Vec<_> = retained
            .iter()
            .filter(|entry| entry["sequence"].as_u64().unwrap_or_default() > after)
            .filter(|entry| resource_delivery::active_observed_event(record, entry))
            .filter(|entry| {
                deadline.is_none_or(|end| {
                    super::super::super::stand_in_ingress::message_time(&entry["event"]["at"])
                        .is_ok_and(|at| at < end)
                })
            })
            .filter(|entry| matches_event(&record["match"], &entry["event"]))
            .take(1000)
            .collect();
        let events: Vec<_> = matching
            .iter()
            .map(|entry| entry["event"].clone())
            .collect();
        let keys: Vec<_> = matching.iter().map(|entry| entry["key"].clone()).collect();
        record["after_sequence"] = observation["sequence"].clone();
        if !events.is_empty() {
            record["events"] = json!(events);
            record["resource_event_keys"] = json!(keys);
            record["status"] = json!("pending");
            record["pending_wakeup"] = json!(true);
            if local_ci_pending(record) {
                project_observation(record, observation, retained);
            }
            wakeup = true;
        }
    }
    wakeup
}

impl RuntimeWorkRpcHandler {
    pub(super) fn reclaim_event_observations(&self) -> Result<(), AppIpcError> {
        let Ok(_activation) = self.connection_observation_activations.try_write() else {
            return Ok(());
        };
        for id in event_store::unreferenced(&self.event_subscription_path())? {
            let source_gate = self.task_send_gate(&format!("connection-observation:{id}"));
            let Ok(_source) = source_gate.try_lock() else {
                continue;
            };
            event_store::remove_unreferenced(&self.event_subscription_path(), &id)?;
        }
        Ok(())
    }

    pub(super) async fn attach_event_observation(
        &self,
        source: &mut Value,
        scope: Option<&str>,
    ) -> Result<(String, u64, Value), AppIpcError> {
        source
            .as_object_mut()
            .ok_or_else(|| invalid("Invalid observation source"))?
            .remove("boundary");
        let initialized = call_scoped(
            "initializeObservation",
            source["providerId"].as_str(),
            source.clone(),
            scope,
        )
        .await?;
        let checkpoint = &initialized["checkpoint"];
        let expected = wegent_protocol::connection_events::initialized_source(source, &initialized)
            .map_err(|_| invalid("Provider returned an invalid observation activation"))?;
        *source = expected;
        let identity = observation_identity(source);
        let identity = match scope {
            Some(scope) => json!([scope, identity]),
            None => identity,
        };
        let id = format!("{:x}", Sha256::digest(canonical_json(&identity)));
        let gate = self.task_send_gate(&format!("connection-observation:{id}"));
        let _guard = gate.lock().await;
        let existing = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("observations", &id),
            |state| Ok(state["observations"][&id].clone()),
        )?;
        if existing.is_object() {
            if !existing["events"].is_array() || existing["sequence"].as_u64().is_none() {
                return Err(AppIpcError::new(
                    "control_storage_failed",
                    "Invalid observation source journal",
                ));
            }
            return Ok((
                id,
                wegent_protocol::connection_events::activation_sequence(
                    source,
                    &existing,
                    |value| {
                        wegent_local_task_store::store::connection_message_millis(value.as_str()?)
                    },
                ),
                checkpoint.clone(),
            ));
        }
        event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::Row("observations", &id),
            |state| {
                if !state["observations"].is_object() {
                    state["observations"] = json!({});
                }
                state["observations"][&id] =
                    json!({"source":source,"checkpoint":checkpoint,"sequence":0,"events":[]});
                Ok(())
            },
        )?;
        Ok((id, 0, checkpoint.clone()))
    }

    pub(in crate::runtime_work::handler) async fn poll_connection_observation_sources(
        &self,
    ) -> Result<(), AppIpcError> {
        let sources = event_store::due_local_observations(
            &self.event_subscription_path(),
            now_ms(),
            |user| self.verify_local_stand_in_owner(user).is_ok(),
        )?;
        let cycle = uuid::Uuid::new_v4().to_string();
        let mut collection = stream::iter(sources)
            .map(|(source, task)| {
                let cycle = cycle.clone();
                async move {
                    self.read_event_observation(
                        &json!({"observation_id":source,"task_id":task}),
                        &cycle,
                        false,
                    )
                    .await
                }
            })
            .buffer_unordered(4);
        while let Some(result) = collection.next().await {
            if let Err(error) = result {
                log_executor_event(
                    "Connection observation source deferred",
                    &[("code", error.code)],
                );
            }
        }
        Ok(())
    }

    pub(super) fn stored_event_observation(&self, id: &str) -> Result<Value, AppIpcError> {
        let observation = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("observations", id),
            |state| Ok(state["observations"][id].clone()),
        )?;
        validate_observation(&observation)?;
        Ok(observation)
    }

    pub(super) async fn read_event_observation(
        &self,
        record: &Value,
        tick: &str,
        force: bool,
    ) -> Result<Value, AppIpcError> {
        let id = record["observation_id"]
            .as_str()
            .ok_or_else(|| invalid("Missing observation identity"))?;
        let gate = self.task_send_gate(&format!("connection-observation:{id}"));
        let _guard = gate.lock().await;
        let mut observation = self.stored_event_observation(id)?;
        if observation["collection_cycle"] != tick
            && (force || observation["next_poll_at"].as_i64().unwrap_or_default() <= now_ms())
        {
            let source = observation["source"].clone();
            let review_feedback_since =
                if wegent_protocol::connection_events::is_git_status_observation(&source) {
                    event_store::read(
                        &self.event_subscription_path(),
                        event_store::Scope::SourceConsumers(id),
                        |state| {
                            Ok(state["operations"]
                                .as_object()
                                .unwrap()
                                .values()
                                .filter(|record| {
                                    record["status"] == "armed"
                                    && wegent_protocol::connection_events::requests_review_feedback(
                                        &record["match"],
                                    )
                                })
                                .filter_map(|record| {
                                    let at = record["source"]["enabledAfter"].as_str()?;
                                    let parsed = chrono::DateTime::parse_from_rfc3339(at).ok()?;
                                    Some((parsed, at.to_owned()))
                                })
                                .min_by_key(|(at, _)| *at)
                                .map(|(_, raw)| raw))
                        },
                    )?
                } else {
                    None
                };
            let previous_error = observation["error_code"].as_str().map(str::to_owned);
            let scope = source["providerId"]
                .as_str()
                .filter(|id| is_temporary_provider(id))
                .and_then(|_| record["task_id"].as_str())
                .map(task_scope);
            let result = call_scoped(
                    "collectObservation",
                    source["providerId"].as_str(),
                    {
                        let mut input = json!({"observationId":id,"source":source,"checkpoint":observation["checkpoint"],"force":force});
                        if let Some(since) = review_feedback_since { input["includeReviewFeedback"] = json!(true); input["reviewFeedbackSince"] = json!(since); }
                        input
                    },
                    scope.as_deref(),
                )
                .await
                .and_then(|page| {
                    if !page["events"].is_array() || !page["nextCheckpoint"].is_object() {
                        return Err(invalid("Provider returned an invalid observation page"));
                    }
                    Ok(page)
                });
            let attempted_at = now_ms();
            let default_poll_at = attempted_at + super::poll_schedule::INTERVAL_MS;
            observation["attempted_at"] = json!(attempted_at);
            observation["next_poll_at"] = json!(default_poll_at);
            observation["collection_cycle"] = json!(tick);
            let retry_after_ms = match &result {
                Ok(page) => page["retryAfterMs"].as_u64(),
                Err(error) => error.retry_after_ms.or_else(|| {
                    crate::runtime_work::connection_host::collection_runtime_retry_after_ms(
                        &error.code,
                    )
                }),
            };
            let retry_after_ms = retry_after_ms.filter(|delay| (1..=3_600_000).contains(delay));
            if let Some(delay) = retry_after_ms {
                observation["next_poll_at"] =
                    json!(default_poll_at.max(attempted_at + delay as i64));
            }
            let collected = result.is_ok();
            match result {
                Ok(page) => {
                    // An explicit deadline starts another cycle only after this page is committed.
                    if wegent_protocol::connection_events::is_git_status_observation(&source)
                        && page["errorCode"].is_null()
                    {
                        if let Some(deadline) = page["nextPollAt"].as_i64() {
                            observation["next_poll_at"] =
                                json!(deadline.clamp(attempted_at, default_poll_at));
                        }
                    }
                    let events = page["events"].as_array().unwrap();
                    let mut retained = observation["events"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    let mut seen: HashSet<_> = retained
                        .iter()
                        .map(|entry| canonical_json(&event_identity(&source, &entry["event"])))
                        .collect();
                    let mut sequence = observation["sequence"].as_u64().unwrap_or_default();
                    for event in events {
                        let identity = canonical_json(&event_identity(&source, event));
                        if !seen.insert(identity.clone()) {
                            continue;
                        }
                        sequence += 1;
                        let key = format!("{:x}", Sha256::digest(identity));
                        retained.push(json!({"sequence":sequence,"key":key,"event":event}));
                    }
                    observation["events"] = json!(retained);
                    observation["sequence"] = json!(sequence);
                    observation["checkpoint"] = page["nextCheckpoint"].clone();
                    if page["resourceStates"].is_array() {
                        observation["resource_states"] = page["resourceStates"].clone();
                    }
                    // A partial page can contain fresh resource states and matched events.
                    observation["last_collected_at"] = json!(now_ms());
                    observation["error_code"] =
                        page.get("errorCode").cloned().unwrap_or(Value::Null);
                }
                Err(error) => observation["error_code"] = json!(error.code),
            }
            observation["retry_pending"] =
                json!(observation["error_code"].is_string() && retry_after_ms.is_some());
            let wakeup = event_store::update(
                &self.event_subscription_path(),
                event_store::Scope::Source(id),
                |state| {
                    let mut wakeup = false;
                    inquiries::update_collection_health(state, id, &observation["error_code"]);
                    if collected {
                        // Capture every consumer before compacting shared history in this commit.
                        wakeup = capture_consumers(state, id, &observation);
                        wakeup |= inquiries::capture_inquiries(state, id, &observation);
                        let retained = observation["events"].as_array_mut().unwrap();
                        if retained.len() > 1000 {
                            retained.drain(..retained.len() - 1000);
                        }
                    }
                    state["observations"][id] = observation.clone();
                    Ok(wakeup)
                },
            )?;
            let error = observation["error_code"].as_str();
            if error != previous_error.as_deref() {
                log_executor_event(
                    "Connection observation health changed",
                    &[
                        ("observation_id", id.to_owned()),
                        (
                            "provider",
                            source["providerId"].as_str().unwrap_or_default().to_owned(),
                        ),
                        ("previous_code", previous_error.unwrap_or_default()),
                        ("code", error.unwrap_or_default().to_owned()),
                    ],
                );
            }
            if wakeup {
                self.connection_observation_wakeup.notify_one();
            }
        }
        Ok(observation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    mod merge_readiness;

    #[test]
    fn github_ci_deadlines_publish_status_and_wake_only_on_completion() {
        use crate::runtime_work::handler::control::tests::EnvGuard;
        use futures_util::FutureExt;

        let _guard = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
        let app = axum::Router::new().route(
            "/wework/connections/v1/rpc",
            axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                assert_eq!(body["method"], "collectObservation");
                let step = body["input"]["checkpoint"]["step"].as_u64().unwrap();
                let at = chrono::Utc::now().to_rfc3339();
                let status = if step < 2 { "PENDING" } else { "SUCCESS" };
                let events = if step == 1 {
                    json!([])
                } else {
                    json!([{"id":format!("status-{step}"),"at":at,
                        "external":{"eventType":"tracked.status",
                            "payload":{"statusCheckRollup":{"state":status}}}}])
                };
                axum::Json(json!({"ok":true,"result":{
                    "events":events,"nextCheckpoint":{"step":step+1},
                    "nextPollAt":if step == 0 {json!(now_ms())} else if step == 1 {json!(now_ms()+15_000)} else {Value::Null},
                    "resourceStates":[{"data":{"statusCheckRollup":{"state":status}}}]
                }}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        handler.configure_connection_host(json!({"url":format!("http://{address}/wework/connections/v1/rpc"),"token":"a".repeat(64)})).unwrap();
        let path = handler.event_subscription_path();
        let source = json!({"providerId":"@wegent/dsh-connection-git/github",
            "kind":"repository","transport":"cli",
            "observeCurrentStatus":true,"enabledAfter":chrono::Utc::now().to_rfc3339()});
        handler
            .save_event_subscription(
                "wait",
                &json!({
                    "observation_id":"pr","status":"armed","source":source,"task_id":"task",
                    "initial_sequence":0,"after_sequence":0,
                    "match":{"/external/payload/statusCheckRollup/state":"SUCCESS"}
                }),
            )
            .unwrap();
        event_store::transact(&path, |state| {
            state["observations"]["pr"] =
                json!({"source":source,"checkpoint":{"step":0},"sequence":0,"events":[]});
            Ok(())
        })
        .unwrap();

        handler.poll_connection_observation_sources().await.unwrap();
        let pending = handler.stored_event_observation("pr").unwrap();
        assert_eq!(
            pending["resource_states"][0]["data"]["statusCheckRollup"]["state"],
            "PENDING"
        );
        assert_eq!(pending["next_poll_at"], pending["attempted_at"]);
        handler.poll_connection_observation_sources().await.unwrap();
        let checks = handler.stored_event_observation("pr").unwrap();
        assert_eq!(checks["checkpoint"]["step"], 2);
        assert!(handler
            .connection_observation_wakeup
            .notified()
            .now_or_never()
            .is_none());
        handler.poll_connection_observation_sources().await.unwrap();
        assert_eq!(handler.stored_event_observation("pr").unwrap(), checks);

        event_store::transact(&path, |state| {
            state["observations"]["pr"]["next_poll_at"] = json!(now_ms());
            Ok(())
        })
        .unwrap();
        handler.poll_connection_observation_sources().await.unwrap();
        let done = handler.stored_event_observation("pr").unwrap();
        assert_eq!(
            done["resource_states"][0]["data"]["statusCheckRollup"]["state"],
            "SUCCESS"
        );
        assert!(handler
            .connection_observation_wakeup
            .notified()
            .now_or_never()
            .is_some());
        event_store::transact(&path, |state| {
            assert_eq!(state["operations"]["wait"]["status"], "pending");
            assert_eq!(state["operations"]["wait"]["events"][0]["id"], "status-2");
            Ok(())
        })
        .unwrap();
        server.abort();
            });
    }

    #[test]
    fn retained_completion_inside_activation_window_is_captured_once() {
        let source = json!({"providerId":"github","enabledAfter":"2026-11-15T00:00:00Z"});
        let observation = json!({"sequence":2,"events":[{"sequence":1,"key":"old","event":{"id":"old","at":"2026-11-14T00:00:00Z","state":"completed"}},{"sequence":2,"key":"completion","event":{"id":"completion","at":"2026-11-15T00:00:01Z","state":"completed"}}]});
        let baseline =
            wegent_protocol::connection_events::activation_sequence(&source, &observation, |v| {
                chrono::DateTime::parse_from_rfc3339(v.as_str()?)
                    .ok()
                    .map(|v| v.timestamp_millis())
            });
        let record = json!({"observation_id":"shared","source":source,"status":"armed","initial_sequence":baseline,"after_sequence":baseline,"match":{"/state":"completed"}});
        let mut state = json!({"operations":{"waiting":record}});
        assert!(capture_consumers(&mut state, "shared", &observation));
        assert_eq!(
            state["operations"]["waiting"]["resource_event_keys"],
            json!(["completion"])
        );
        assert_eq!(state["operations"]["waiting"]["status"], "pending");
        let captured = state.clone();
        assert!(!capture_consumers(&mut state, "shared", &observation));
        assert_eq!(state, captured);
    }

    #[test]
    fn same_second_review_feedback_reaches_the_local_waiting_consumer_once() {
        let source = json!({"providerId":"@wegent/dsh-connection-git/github","enabledAfter":"2026-11-15T00:00:01.500Z"});
        let external = json!({"eventType":"tracked.review_feedback","timestampPrecision":"second"});
        let observation = json!({"sequence":2,"events":[
            {"sequence":1,"key":"old","event":{"id":"old","at":"2026-11-15T00:00:00Z","external":external}},
            {"sequence":2,"key":"comment","event":{"id":"comment","at":"2026-11-15T00:00:01Z","external":external}}
        ]});
        let baseline =
            wegent_protocol::connection_events::activation_sequence(&source, &observation, |v| {
                chrono::DateTime::parse_from_rfc3339(v.as_str()?)
                    .ok()
                    .map(|v| v.timestamp_millis())
            });
        assert_eq!(baseline, 1);
        let mut state = json!({"operations":{"waiting":{"observation_id":"shared","source":source,
            "status":"armed","initial_sequence":baseline,"after_sequence":baseline,
            "match":{"/external/eventType":"tracked.review_feedback"}}}});
        assert!(capture_consumers(&mut state, "shared", &observation));
        assert_eq!(
            state["operations"]["waiting"]["resource_event_keys"],
            json!(["comment"])
        );
        assert_eq!(state["operations"]["waiting"]["status"], "pending");
        assert!(!capture_consumers(&mut state, "shared", &observation));
    }

    #[test]
    fn every_consumer_captures_before_shared_history_is_compacted() {
        let source = json!({"providerId":"documents","enabledAfter":"2026-11-15T00:00:00Z"});
        let record = json!({"observation_id":"shared","status":"armed","source":source,"after_sequence":0,"initial_sequence":0,"match":{"/version":1}});
        let mut state = json!({"operations":{"first":record,"second":record,"cancelled":record,"pending":record,"other":record,"cloud":record}});
        state["operations"]["cancelled"]["status"] = json!("cancelled");
        state["operations"]["pending"]["status"] = json!("pending");
        state["operations"]["pending"]["events"] = json!([{"id":"original"}]);
        state["operations"]["other"]["observation_id"] = json!("other-source");
        state["operations"]["cloud"]["cloud_subscription"] = json!({"id":"cloud"});
        let protected: Vec<_> = ["cancelled", "pending", "other", "cloud"]
            .iter()
            .map(|id| state["operations"][id].clone())
            .collect();
        let events: Vec<_> = (1..=1001).map(|sequence| json!({"sequence":sequence,"key":format!("key-{sequence}"),"event":{"id":format!("event-{sequence}"),"version":sequence,"at":"2026-11-15T00:00:01Z"}})).collect();
        let mut observation = json!({"sequence":1001,"events":events});
        capture_consumers(&mut state, "shared", &observation);
        observation["events"].as_array_mut().unwrap().remove(0);
        assert_eq!(observation["events"].as_array().unwrap().len(), 1000);
        for id in ["first", "second"] {
            assert_eq!(state["operations"][id]["status"], "pending");
            assert_eq!(state["operations"][id]["events"][0]["id"], "event-1");
            assert_eq!(
                state["operations"][id]["resource_event_keys"],
                json!(["key-1"])
            );
            assert_eq!(state["operations"][id]["after_sequence"], 1001);
        }
        for (id, original) in ["cancelled", "pending", "other", "cloud"]
            .iter()
            .zip(protected)
        {
            assert_eq!(state["operations"][id], original);
        }
        let captured = state.clone();
        capture_consumers(&mut state, "shared", &observation);
        assert_eq!(state, captured);
    }

    #[test]
    fn stale_health_save_cannot_replace_a_captured_batch() {
        use crate::runtime_work::handler::control::tests::EnvGuard;
        let _guard = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _env = EnvGuard::home(root.path().to_str().unwrap());
        let handler = RuntimeWorkRpcHandler::new("device", "/bin/false");
        let armed = json!({"status":"armed","task_id":"task","after_sequence":0});
        handler.save_event_subscription("consumer", &armed).unwrap();
        let mut pending = armed.clone();
        pending["status"] = json!("pending");
        pending["events"] = json!([{"id":"captured"}]);
        pending["after_sequence"] = json!(1001);
        handler
            .save_event_subscription("consumer", &pending)
            .unwrap();
        handler.save_event_subscription("consumer", &armed).unwrap();
        let read = || {
            event_store::transact(&handler.event_subscription_path(), |state| {
                Ok(state["operations"]["consumer"].clone())
            })
            .unwrap()
        };
        assert_eq!(read(), pending);
        let mut cancelled = pending;
        cancelled["status"] = json!("cancelled");
        handler
            .save_event_subscription("consumer", &cancelled)
            .unwrap();
        assert!(handler.save_event_subscription("consumer", &armed).is_err());
        assert_eq!(read()["status"], "cancelled");
    }
}
