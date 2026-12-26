//! Host-bound traversal of authorized connection history for the active memory review.
use super::stand_in::settings_error;
use super::stand_in_ingress::message_time;
use super::*;
use crate::runtime_work::automations::AutomationRun;
use crate::task_runtime::mcp::StandInMcpIdentity;
use crate::task_runtime::personal_stand_in::ISSUE_COMMENTS_PROVIDER;
use std::collections::BTreeMap;

pub(super) const SOURCE_PREFIX: &str = "training-source:";
const LIST_PREFIX: &str = "training-list:";
const FIRST_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
const PREFLIGHT_BUDGET: Duration = Duration::from_secs(40);
const SOURCE_AUTH_TIMEOUT: Duration = Duration::from_secs(4);
const SOURCE_CONCURRENCY: usize = 8;

#[derive(Clone, Default)]
pub(super) struct TrainingPreflight {
    // Only snapshot identifiers and error codes are cached, never provider text.
    pages: BTreeMap<String, String>,
    unavailable: BTreeMap<String, String>,
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Training evidence is not available for this review",
    )
}

fn source_id(binding: &Value) -> String {
    LocalTaskStore::training_source_id(
        binding["roleId"].as_str().unwrap_or_default(),
        &binding["source"],
    )
}

fn training_read_timeout() -> AppIpcError {
    AppIpcError::new(
        "request_timeout",
        "Memory review source exceeded its read budget",
    )
}

fn log_training_stage(run: &str, binding: &Value, stage: &str, outcome: &str, started: Instant) {
    log_executor_event(
        "stand-in memory connection",
        &[
            ("run", run.to_owned()),
            (
                "role",
                binding["roleId"].as_str().unwrap_or_default().to_owned(),
            ),
            ("source", source_id(binding)),
            (
                "provider",
                binding["source"]["providerId"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_owned(),
            ),
            (
                "kind",
                binding["source"]["kind"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_owned(),
            ),
            ("stage", stage.to_owned()),
            ("outcome", outcome.to_owned()),
            ("elapsed_ms", started.elapsed().as_millis().to_string()),
        ],
    );
}

fn coverage_since(
    binding: &Value,
    since: i64,
    through: i64,
    page: &Value,
) -> Result<Option<i64>, AppIpcError> {
    let source = &binding["source"];
    let complete = page["reviewCoverage"] == "complete"
        && page["coverageGap"].is_null()
        && page["priorContextPartial"] != true
        && page["priorContextUnavailable"].is_null()
        && page["messages"].as_array().is_some_and(|messages| {
            messages.iter().all(|message| {
                matches!(
                    message["author"].as_str(),
                    Some("assistant" | "owner" | "participant")
                ) && message["truncated"] != true
            })
        });
    let start = since.max(message_time(&source["enabledAfter"])?);
    Ok((complete && start < through).then_some(start))
}

fn window_start(through: i64, state: &Value) -> i64 {
    state["completedThrough"]
        .as_i64()
        .filter(|time| *time > 0)
        .unwrap_or_else(|| through.saturating_sub(FIRST_WINDOW_MS).max(0))
}

fn next_cursor<'a>(
    page: &'a Value,
    previous: Option<&Value>,
) -> Result<Option<&'a Value>, AppIpcError> {
    if page["hasMore"] != true {
        return Ok(None);
    }
    let cursor = &page["nextCursor"];
    if cursor
        .as_str()
        .or_else(|| cursor["collectedEvents"].as_str())
        .is_some_and(|token| !token.is_empty())
        && Some(cursor) != previous
    {
        Ok(Some(cursor))
    } else {
        Err(AppIpcError::new(
            "incomplete_history",
            "Connection page did not advance",
        ))
    }
}

impl RuntimeWorkRpcHandler {
    async fn authorize_training_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        run: &str,
        binding: &Value,
    ) -> Result<(), AppIpcError> {
        if binding["source"]["providerId"] != ISSUE_COMMENTS_PROVIDER {
            return Ok(());
        }
        let started = Instant::now();
        let result = tokio::time::timeout(
            SOURCE_AUTH_TIMEOUT,
            self.authorize_issue_training_source(
                store,
                user,
                binding["roleId"].as_str().ok_or_else(denied)?,
                &binding["source"],
            ),
        )
        .await
        .unwrap_or_else(|_| Err(training_read_timeout()));
        if let Err(error) = &result {
            log_training_stage(run, binding, "authorize", &error.code, started);
        }
        result
    }

    async fn current_training_binding(
        &self,
        store: &LocalTaskStore,
        user: i64,
        run: &str,
        source: &str,
    ) -> Result<Value, AppIpcError> {
        let binding = self
            .training_connection_sources(store, user)?
            .into_iter()
            .find(|binding| source_id(binding) == source)
            .ok_or_else(denied)?;
        self.authorize_training_binding(store, user, run, &binding)
            .await?;
        Ok(binding)
    }

    fn training_page_directory(&self) -> PathBuf {
        // All reviews share the TTL cleanup directory; the immutable envelope binds access.
        super::super::transcript_transport::snapshot_directory(
            self.store.index_path().parent().unwrap(),
            &json!({"taskId":"@stand-in-training-pages","threadId":"@connection-evidence"}),
        )
    }

    async fn fetch_training_page(
        &self,
        store: &LocalTaskStore,
        user: i64,
        binding: &Value,
        window: std::ops::Range<i64>,
        cursor: Option<&Value>,
        (run, stage): (&str, &str),
    ) -> Result<Value, AppIpcError> {
        let role = binding["roleId"].as_str().ok_or_else(denied)?;
        let started = Instant::now();
        log_training_stage(run, binding, stage, "started", started);
        let result = self
            .training_connection_page(store, user, role, &binding["source"], window, cursor)
            .await;
        let outcome = match &result {
            Ok(page) if page["reviewCoverage"] == "partial" => "partial",
            Ok(page) if page["messages"].as_array().is_some_and(Vec::is_empty) => "empty",
            Ok(_) => "read",
            Err(error) => &error.code,
        };
        log_training_stage(run, binding, stage, outcome, started);
        result
    }

    // Both discovery and pagination capture fresh evidence here. Replaying a
    // snapshot never writes cases or moves the source completion watermark.
    async fn capture_training_page(
        &self,
        store: &LocalTaskStore,
        user: i64,
        binding: &Value,
        run: &str,
        through: i64,
        page: Value,
    ) -> Result<(Value, String), AppIpcError> {
        let source = source_id(binding);
        self.validate_training_run(user, run, through)?;
        self.save_quoted_owner_demonstrations(store, user, binding, &source, &page)?;
        let directory = self.training_page_directory();
        let mut envelope = json!({"run":run,"source":source});
        envelope["page"] = page;
        super::super::transcript_work::run(move |cancel| {
            let token = super::super::transcript_transport::store_native_page(
                &directory, &envelope, cancel,
            )?;
            Ok((envelope["page"].take(), token))
        })
        .await
    }

    async fn add_preceding_context(
        &self,
        store: &LocalTaskStore,
        user: i64,
        binding: &Value,
        run: &str,
        since: i64,
        page: &mut Value,
    ) {
        // A reply just after the watermark may refer to a request in the prior window.
        let earlier = self
            .fetch_training_page(
                store,
                user,
                binding,
                since.saturating_sub(FIRST_WINDOW_MS)..since,
                None,
                (run, "prior-context"),
            )
            .await;
        match earlier {
            Ok(mut earlier) => {
                page["priorContextPartial"] = json!(
                    earlier["hasMore"] == true
                        || earlier["coverageGap"].is_object()
                        || earlier["reviewCoverage"] != "complete"
                );
                if let (Some(prior), Some(current)) = (
                    earlier["messages"].as_array_mut(),
                    page["messages"].as_array_mut(),
                ) {
                    for message in prior.iter_mut() {
                        message["contextOnly"] = json!(true);
                    }
                    current.append(prior);
                }
            }
            Err(error) => page["priorContextUnavailable"] = json!(error.code),
        }
    }

    async fn cached_training_page(
        &self,
        run: &str,
        source: &str,
        token: &str,
    ) -> Result<Value, AppIpcError> {
        let directory = self.training_page_directory();
        let token = token.to_owned();
        let mut envelope = super::super::transcript_work::run(move |cancel| {
            super::super::transcript_transport::read_native_page(&directory, &token, cancel)
        })
        .await?;
        if envelope["run"] != run || envelope["source"] != source {
            return Err(denied());
        }
        Ok(envelope["page"].take())
    }

    fn validate_training_run(&self, user: i64, run: &str, through: i64) -> Result<(), AppIpcError> {
        self.verify_local_stand_in_owner(user)?;
        let current = self
            .automation_store
            .get_run(run)
            .filter(|item| {
                super::stand_in_arrangements::active(item)
                    && item.scheduled_for.timestamp_millis() == through
                    && item
                        .coordination
                        .as_ref()
                        .is_some_and(|binding| binding.user_id == user)
            })
            .ok_or_else(denied)?;
        let entry = self.current_arrangement(&current)?;
        if !super::stand_in_arrangements::memory_review(&entry) {
            return Err(denied());
        }
        Ok(())
    }

    async fn preflight_training_source(
        &self,
        store: &LocalTaskStore,
        user: i64,
        run: &str,
        through: i64,
        binding: &Value,
    ) -> Result<Option<String>, AppIpcError> {
        let source = source_id(binding);
        let gate = self.task_send_gate(&format!("memory-source:{user}:{source}"));
        let _guard = gate.lock().await;
        let state = store
            .memory_review_progress(user, &source)
            .map_err(settings_error)?;
        let since = window_start(through, &state);
        if since >= through {
            return Ok(None);
        }
        let started = Instant::now();
        let mut cursor = None;
        let mut visited = HashSet::new();
        let mut gap = Value::Null;
        let mut complete = true;
        loop {
            let mut page = self
                .fetch_training_page(
                    store,
                    user,
                    binding,
                    since..through,
                    cursor.as_ref(),
                    (run, "preflight-page"),
                )
                .await?;
            complete &= page["reviewCoverage"] == "complete";
            if page["coverageGap"].is_object() {
                gap = page["coverageGap"].clone();
            }
            let next = next_cursor(&page, cursor.as_ref())?.cloned();
            if next
                .as_ref()
                .is_some_and(|next| !visited.insert(next.clone()))
            {
                return Err(AppIpcError::new(
                    "incomplete_history",
                    "Connection pagination repeated a cursor",
                ));
            }
            if page["messages"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
                || (next.is_some() && started.elapsed() >= PREFLIGHT_BUDGET)
            {
                if !complete {
                    page["reviewCoverage"] = json!("partial");
                }
                if !gap.is_null() {
                    page["coverageGap"] = gap;
                }
                if state["completedThrough"].as_i64().is_some_and(|at| at > 0) {
                    self.add_preceding_context(store, user, binding, run, since, &mut page)
                        .await;
                }
                let (_, token) = self
                    .capture_training_page(store, user, binding, run, through, page)
                    .await?;
                return Ok(Some(token));
            }
            match next {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        self.current_training_binding(store, user, run, &source)
            .await?;
        self.validate_training_run(user, run, through)?;
        let recorded = store
            .record_memory_review_page(
                user,
                &source,
                run,
                through,
                state["version"].as_i64().unwrap_or(0),
                json!([]),
                coverage_since(
                    binding,
                    since,
                    through,
                    &json!({"messages":[],"coverageGap":gap,"reviewCoverage":if complete {"complete"} else {"partial"}}),
                )?,
            )
            .map_err(settings_error)?;
        store
            .complete_memory_review_source(
                user,
                &source,
                run,
                recorded["version"].as_i64().unwrap_or(0),
                true,
            )
            .map_err(settings_error)?;
        if !gap.is_null() {
            return Err(AppIpcError::new(
                "connection_history_expired",
                "Earlier connection history exceeded the provider read window",
            ));
        }
        Ok(None)
    }

    async fn scan_training_sources(
        &self,
        store: &LocalTaskStore,
        user: i64,
        run: &str,
        through: i64,
        sources: Vec<Value>,
    ) {
        let mut result = TrainingPreflight::default();
        let mut checks = stream::iter(sources.into_iter().map(|binding| async move {
            let started = Instant::now();
            let result = self
                .preflight_training_source(store, user, run, through, &binding)
                .await;
            let outcome = match &result {
                Ok(Some(_)) => "ready",
                Ok(None) => "empty",
                Err(error) => &error.code,
            };
            log_training_stage(run, &binding, "preflight", outcome, started);
            (source_id(&binding), result)
        }))
        .buffer_unordered(crate::local::app_ipc::MAX_CONCURRENT_CONNECTION_READS);
        while let Some((id, checked)) = checks.next().await {
            match checked {
                Ok(Some(token)) => {
                    result.pages.insert(id, token);
                }
                Ok(None) => {}
                Err(error) => {
                    result.unavailable.insert(id, error.code);
                }
            }
        }
        let mut cache = self
            .training_preflights
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        cache.retain(|id, _| {
            self.automation_store
                .get_run(id)
                .as_ref()
                .is_some_and(super::stand_in_arrangements::active)
        });
        cache.insert(run.to_owned(), result);
    }

    pub(super) fn unfinished_training_connections(
        &self,
        store: &LocalTaskStore,
        user: i64,
        through: i64,
    ) -> Result<usize, AppIpcError> {
        let mut unfinished = 0;
        for binding in self.training_connection_sources(store, user)? {
            if message_time(&binding["source"]["enabledAfter"])? >= through {
                continue;
            }
            let progress = store
                .memory_review_progress(user, &source_id(&binding))
                .map_err(settings_error)?;
            if window_start(through, &progress) < through {
                unfinished += 1;
            }
        }
        Ok(unfinished)
    }

    pub(super) fn connection_training_due(
        &self,
        store: &LocalTaskStore,
        user: i64,
        run: &AutomationRun,
        local_work: impl Fn() -> Result<bool, AppIpcError>,
    ) -> Result<bool, AppIpcError> {
        // Provider I/O must never hold the per-account routing and settings gate.
        let gate = self.task_send_gate(&format!("training-preflight:{}", run.id));
        let Ok(guard) = gate.try_lock_owned() else {
            return Ok(false);
        };
        let scan = self
            .training_preflights
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&run.id)
            .cloned();
        let Some(scan) = scan else {
            match self.training_connection_sources(store, user) {
                Ok(sources) if sources.is_empty() => {
                    if local_work()? {
                        return Ok(true);
                    }
                    self.settle_arrangement(run, AutomationRunStatus::Succeeded, None, None)?
                }
                Ok(sources) => {
                    let handler = self.clone();
                    let store = store.clone();
                    let run = run.clone();
                    tokio::spawn(async move {
                        let _guard = guard;
                        handler
                            .scan_training_sources(
                                &store,
                                user,
                                &run.id,
                                run.scheduled_for.timestamp_millis(),
                                sources,
                            )
                            .await;
                    });
                }
                Err(_) if local_work()? => return Ok(true),
                Err(error) => self.settle_arrangement(
                    run,
                    AutomationRunStatus::NeedsAttention,
                    None,
                    Some(error.code),
                )?,
            }
            return Ok(false);
        };
        let grants = self
            .training_connection_sources(store, user)?
            .into_iter()
            .map(|binding| source_id(&binding))
            .collect::<HashSet<_>>();
        if scan.pages.keys().any(|id| grants.contains(id)) || local_work()? {
            return Ok(true);
        }
        let mut codes = scan
            .unavailable
            .into_iter()
            .filter(|(id, _)| grants.contains(id))
            .map(|(_, code)| code)
            .collect::<Vec<_>>();
        if codes.is_empty() {
            self.settle_arrangement(run, AutomationRunStatus::Succeeded, None, None)?;
        } else {
            let count = codes.len();
            codes.sort_unstable();
            codes.dedup();
            self.settle_arrangement(
                run,
                AutomationRunStatus::NeedsAttention,
                None,
                Some(format!(
                    "Unable to read {count} connection histories: {}",
                    codes.join(", ")
                )),
            )?;
        }
        Ok(false)
    }

    pub(super) fn is_training_list_cursor(args: &Value) -> bool {
        args["cursor"]
            .as_str()
            .is_some_and(|cursor| cursor.starts_with(LIST_PREFIX))
    }

    pub(super) async fn append_training_sources(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        args: &Value,
        mut page: Value,
    ) -> Result<Value, AppIpcError> {
        if page["hasMore"] == true {
            return Ok(page);
        }
        if page["items"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        {
            page["hasMore"] = json!(true);
            page["nextCursor"] = json!(LIST_PREFIX);
            return Ok(page);
        }
        let continuation = args["cursor"]
            .as_str()
            .and_then(|cursor| cursor.strip_prefix(LIST_PREFIX));
        let (run, through) = self.memory_review_window(store, identity)?;
        let started = Instant::now();
        log_executor_event(
            "stand-in memory connection inventory started",
            &[
                ("run", run.clone()),
                (
                    "continued",
                    continuation
                        .is_some_and(|cursor| !cursor.is_empty())
                        .to_string(),
                ),
            ],
        );
        let scan = self
            .training_preflights
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&run)
            .cloned();
        let grants: BTreeMap<_, _> = self
            .training_connection_sources(store, identity.user)?
            .into_iter()
            .map(|binding| (source_id(&binding), binding))
            .collect();
        let mut unavailable: Vec<_> = scan
            .iter()
            .flat_map(|scan| &scan.unavailable)
            .filter(|(id, _)| grants.contains_key(*id))
            .map(|(id, code)| json!({"taskId":id,"code":code}))
            .collect();
        let limit = args["limit"].as_u64().unwrap_or(50) as usize;
        if !(1..=50).contains(&limit) {
            return Err(AppIpcError::new("bad_request", "limit must be 1-50"));
        }
        let mut candidates = Vec::new();
        for (id, binding) in grants.range(continuation.unwrap_or("").to_owned()..) {
            if id == continuation.unwrap_or("")
                || scan
                    .as_ref()
                    .is_some_and(|scan| !scan.pages.contains_key(id))
            {
                continue;
            }
            let state = store
                .memory_review_progress(identity.user, id)
                .map_err(settings_error)?;
            if state["completedThrough"].as_i64().unwrap_or(0) >= through {
                continue;
            }
            candidates.push((id.clone(), binding.clone()));
            if candidates.len() > limit {
                break;
            }
        }
        let next =
            (candidates.len() > limit).then(|| format!("{LIST_PREFIX}{}", candidates[limit - 1].0));
        let checks = stream::iter(candidates.into_iter().take(limit).map(|(id, binding)| {
            let run = &run;
            async move {
                self.authorize_training_binding(store, identity.user, run, &binding)
                    .await
                    .map(|()| json!({"taskId":id, "kind":"connection", "trainingEligible":true,
                        "roleId":binding["roleId"], "source":binding["source"], "canContinue":false}))
                    .map_err(|error| json!({"taskId":id,"code":error.code}))
            }
        }))
        .buffered(SOURCE_CONCURRENCY);
        let mut items = Vec::new();
        for checked in checks.collect::<Vec<_>>().await {
            match checked {
                Ok(item) => items.push(item),
                Err(error) => unavailable.push(error),
            }
        }
        self.memory_review_window(store, identity)?;
        let current_grants: HashSet<_> = self
            .training_connection_sources(store, identity.user)?
            .iter()
            .map(source_id)
            .collect();
        let still_granted = |item: &Value| {
            item["taskId"]
                .as_str()
                .is_some_and(|id| current_grants.contains(id))
        };
        items.retain(still_granted);
        unavailable.retain(still_granted);
        log_executor_event(
            "stand-in memory connection inventory finished",
            &[
                ("run", run),
                ("listed", items.len().to_string()),
                ("unavailable", unavailable.len().to_string()),
                ("has_more", next.is_some().to_string()),
                ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ],
        );
        page["items"] = Value::Array(items);
        page["unavailableConnections"] = json!(unavailable);
        page["hasMore"] = json!(next.is_some());
        page["nextCursor"] = json!(next);
        Ok(page)
    }

    pub(super) async fn training_progress_operation(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        source: &str,
    ) -> Result<Value, AppIpcError> {
        let (run, through) = self.memory_review_window(store, identity)?;
        let binding = self
            .current_training_binding(store, identity.user, &run, source)
            .await?;
        let state = store
            .memory_review_progress(identity.user, source)
            .map_err(settings_error)?;
        let version = state["version"].as_i64().unwrap_or(0);
        if name == "complete_memory_source" {
            return store
                .complete_memory_review_source(
                    identity.user,
                    source,
                    &run,
                    version,
                    args["reworkReviewComplete"] == true,
                )
                .map_err(settings_error);
        }
        let since = window_start(through, &state);
        if since >= through {
            return Err(AppIpcError::new(
                "source_completed",
                "Connection history already completed",
            ));
        }
        let state = if args["restart"] == true {
            store
                .restart_memory_review_read(identity.user, source, &run, version)
                .map_err(settings_error)?
        } else {
            state
        };
        let version = state["version"].as_i64().unwrap_or(0);
        let continuing = state["runId"] == run && state["readStarted"] == true;
        let pending = state["pending"]
            .as_array()
            .and_then(|pending| pending.first());
        if continuing && pending.is_none() {
            let writes = state["pendingWrites"].as_array().map_or(0, Vec::len);
            return Ok(
                json!({"taskId":source,"historyReadComplete":true,"readyToComplete":writes==0,"pendingWriteCount":writes,"version":version}),
            );
        }
        let cursor = if continuing { pending } else { None };
        let cached =
            if cursor.is_none() && !(state["runId"] == run && state["freshReadRequired"] == true) {
                self.training_preflights
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .get(&run)
                    .and_then(|scan| scan.pages.get(source))
                    .cloned()
            } else {
                None
            };
        let (page, token) = if let Some(token) = cached {
            (
                self.cached_training_page(&run, source, &token).await?,
                token,
            )
        } else {
            let mut page = self
                .fetch_training_page(
                    store,
                    identity.user,
                    &binding,
                    since..through,
                    cursor,
                    (&run, "history-page"),
                )
                .await?;
            if cursor.is_none()
                && state["completedThrough"].as_i64().is_some_and(|at| at > 0)
                && (page["hasMore"] == true
                    || page["messages"]
                        .as_array()
                        .is_some_and(|messages| !messages.is_empty()))
            {
                self.add_preceding_context(store, identity.user, &binding, &run, since, &mut page)
                    .await;
            }
            next_cursor(&page, cursor)?;
            self.memory_review_window(store, identity)?;
            self.capture_training_page(store, identity.user, &binding, &run, through, page)
                .await?
        };
        self.memory_review_window(store, identity)?;
        self.current_training_binding(store, identity.user, &run, source)
            .await?;
        let next = next_cursor(&page, cursor)?;
        let state = store
            .record_memory_review_page(
                identity.user,
                source,
                &run,
                through,
                version,
                json!(next.into_iter().collect::<Vec<_>>()),
                coverage_since(&binding, since, through, &page)?,
            )
            .map_err(|error| match error {
                crate::task_runtime::TaskRuntimeError::Invalid(message) => {
                    AppIpcError::new("incomplete_history", message)
                }
                error => settings_error(error),
            })?;
        let writes = state["pendingWrites"].as_array().map_or(0, Vec::len);
        Ok(
            json!({"page":page,"readArguments":{"taskId":source,"pageToken":token},"version":state["version"],"pendingWriteCount":writes,
            "historyReadComplete":next.is_none(),"readyToComplete":next.is_none() && writes==0}),
        )
    }

    pub(super) async fn verified_connection_training_message(
        &self,
        identity: &StandInMcpIdentity,
        task_id: &str,
        reference: &Value,
    ) -> Result<(Value, Value), AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let (run, _) = self.memory_review_window(&store, identity)?;
        self.current_training_binding(&store, identity.user, &run, task_id)
            .await?;
        let args = &reference["readArguments"];
        if args["taskId"] != task_id {
            return Err(denied());
        }
        let token = args["pageToken"].as_str().ok_or_else(denied)?;
        let page = self.cached_training_page(&run, task_id, token).await?;
        let id = reference["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(denied)?;
        let excerpt = reference["excerpt"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 2000)
            .ok_or_else(denied)?;
        let mut matching = page["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|message| message["id"] == id);
        let message = matching.next().cloned().ok_or_else(denied)?;
        if matching.next().is_some()
            || !message["content"]
                .as_str()
                .is_some_and(|text| text.contains(excerpt))
        {
            return Err(denied());
        }
        self.memory_review_window(&store, identity)?;
        let binding = self
            .current_training_binding(&store, identity.user, &run, task_id)
            .await?;
        Ok((binding, message))
    }
}

#[cfg(test)]
#[path = "stand_in_training_progress_tests.rs"]
mod tests;
