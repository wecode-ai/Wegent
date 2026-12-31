//! Deterministic reply-prediction sample capture, in-memory cache, scheduling, and RPCs.
//! Distillation and holdout A/B blind judging live in `reply_prediction_learning_distill`.
use super::reply_prediction_learning_distill::MANUAL_MIN_SAMPLES;
use super::*;
use chrono::{DateTime, Utc};
use std::collections::BTreeMap;
use wegent_local_task_store::store::reply_prediction_learning::{
    ReplyPredictionLearningStateToken, DEFAULT_LEARNING_INTERVAL_HOURS,
};

const PENDING_PREDICTION_CAPACITY: usize = 200;
const PENDING_PREDICTION_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const RAW_ASSISTANT_TAIL_WINDOW_CHARS: usize = 2400;
const MAX_ASSISTANT_TAIL_CHARS: usize = 800;
const MAX_PREDICTED_CHARS: usize = 400;
const MAX_ACTUAL_CHARS: usize = 400;
const MAX_ACTUAL_LINES: usize = 10;
const EDITED_SIMILARITY_THRESHOLD: f64 = 0.45;
const SCHEDULED_MIN_NEW_SAMPLES: i64 = 12;
const SCHEDULED_MIN_NEW_FEEDBACK: i64 = 4;
const SCHEDULED_FAILURE_BACKOFF_SECONDS: [u64; 3] = [15 * 60, 60 * 60, 6 * 60 * 60];

#[derive(Clone, Debug)]
pub(super) struct EffectiveReplyPredictionStyle {
    pub(super) guidance: String,
    pub(super) profile_version: i64,
    pub(super) sample_epoch: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PendingFollowupAction {
    Sample {
        actual_text: String,
        accepted_hint: Option<bool>,
    },
    InvalidateOnly,
}

#[derive(Clone, Debug)]
pub(super) struct PendingReplyPrediction {
    pub(super) seq: u64,
    pub(super) expected_turn_id: Option<String>,
    pub(super) suggestion: String,
    pub(super) assistant_tail: String,
    pub(super) task_kind: String,
    pub(super) style_version: i64,
    pub(super) sample_epoch: i64,
    pub(super) predicted_at: Instant,
}

/// Bounded O(log k) pending-prediction index (zero linear scans).
#[derive(Default)]
pub(super) struct PendingReplyPredictions {
    entries: HashMap<String, PendingReplyPrediction>,
    order: BTreeMap<u64, String>,
    next_seq: u64,
}

impl PendingReplyPredictions {
    pub(super) fn record(&mut self, local_task_id: String, mut entry: PendingReplyPrediction) {
        if let Some(previous) = self.entries.remove(&local_task_id) {
            self.order.remove(&previous.seq);
        }
        self.next_seq = self.next_seq.wrapping_add(1);
        entry.seq = self.next_seq;
        self.order.insert(entry.seq, local_task_id.clone());
        self.entries.insert(local_task_id, entry);
        while self.entries.len() > PENDING_PREDICTION_CAPACITY {
            if let Some((&oldest_seq, _)) = self.order.iter().next() {
                if let Some(oldest_id) = self.order.remove(&oldest_seq) {
                    self.entries.remove(&oldest_id);
                }
            } else {
                break;
            }
        }
    }

    pub(super) fn take_fresh(&mut self, local_task_id: &str) -> Option<PendingReplyPrediction> {
        let entry = self.entries.remove(local_task_id)?;
        self.order.remove(&entry.seq);
        if entry.predicted_at.elapsed() > PENDING_PREDICTION_TTL {
            return None;
        }
        Some(entry)
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
    }

    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Compact in-memory projection of learning settings/profile so hot paths and
/// 30-second scheduler ticks do zero SQLite I/O when disabled or not due.
/// Monotonic `(settings_version, sample_epoch, profile_version)` rejects stale snapshots.
#[derive(Default, Clone)]
pub(super) struct ReplyPredictionLearningCache {
    pub(super) loaded: bool,
    pub(super) settings_version: i64,
    pub(super) sample_epoch: i64,
    pub(super) enabled: bool,
    pub(super) interval_hours: i64,
    pub(super) last_evaluated_at: Option<DateTime<Utc>>,
    pub(super) last_evaluated_sample_at: Option<String>,
    pub(super) style_guidance: String,
    pub(super) profile_version: i64,
    pub(super) samples_written_seq: u64,
    pub(super) last_below_threshold_seq: Option<u64>,
    pub(super) consecutive_failures: u32,
    pub(super) next_scheduled_attempt_at: Option<Instant>,
}

impl ReplyPredictionLearningCache {
    pub(super) fn update_from(&mut self, settings: &Value, profile: &Value) -> bool {
        let token = ReplyPredictionLearningStateToken::from_snapshot(settings, profile);
        if self.loaded
            && (token.settings_version < self.settings_version
                || token.sample_epoch < self.sample_epoch
                || token.profile_version < self.profile_version)
        {
            return false;
        }
        self.loaded = true;
        self.settings_version = token.settings_version;
        self.sample_epoch = token.sample_epoch;
        self.last_below_threshold_seq = None;
        self.enabled = settings["enabled"].as_bool().unwrap_or(false);
        self.interval_hours = settings["intervalHours"]
            .as_i64()
            .unwrap_or(DEFAULT_LEARNING_INTERVAL_HOURS)
            .max(1);
        self.last_evaluated_at = profile["lastEvaluatedAt"]
            .as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&Utc));
        self.last_evaluated_sample_at = profile["lastEvaluatedSampleAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        self.profile_version = token.profile_version;
        let custom = profile["customInstructions"]
            .as_str()
            .unwrap_or_default()
            .trim();
        let learned = profile["content"].as_str().unwrap_or_default().trim();
        let mut sections = Vec::new();
        if !custom.is_empty() {
            sections.push(format!("Explicit user preferences:\n{custom}"));
        }
        if !learned.is_empty() {
            sections.push(format!("Observed reply style habits:\n{learned}"));
        }
        self.style_guidance = sections.join("\n\n");
        true
    }

    pub(super) fn reset_failure_backoff(&mut self) {
        self.consecutive_failures = 0;
        self.next_scheduled_attempt_at = None;
    }

    pub(super) fn record_scheduled_failure(&mut self) {
        let index =
            (self.consecutive_failures as usize).min(SCHEDULED_FAILURE_BACKOFF_SECONDS.len() - 1);
        let backoff = Duration::from_secs(SCHEDULED_FAILURE_BACKOFF_SECONDS[index]);
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.next_scheduled_attempt_at = Some(Instant::now() + backoff);
    }
}

/// O(max_chars) reverse suffix truncation (never scans the whole string).
fn truncate_tail_chars(text: &str, max_chars: usize) -> String {
    crate::runtime_work::runtime_handle_messages::truncate_tail_chars(text, max_chars)
}

pub(super) fn truncate_head_chars(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

pub(super) fn normalize_for_match(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn char_bigram_similarity(left: &str, right: &str) -> f64 {
    let a: Vec<char> = left.chars().collect();
    let b: Vec<char> = right.chars().collect();
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    if a.len() == 1 || b.len() == 1 {
        return if a.iter().any(|ch| b.contains(ch)) {
            0.5
        } else {
            0.0
        };
    }
    let mut counts: HashMap<(char, char), usize> = HashMap::new();
    for pair in a.windows(2) {
        *counts.entry((pair[0], pair[1])).or_insert(0) += 1;
    }
    let mut overlap = 0usize;
    for pair in b.windows(2) {
        if let Some(count) = counts.get_mut(&(pair[0], pair[1])) {
            if *count > 0 {
                *count -= 1;
                overlap += 1;
            }
        }
    }
    (2.0 * overlap as f64) / ((a.len() - 1 + b.len() - 1) as f64)
}

pub(super) fn classify_prediction_outcome(
    predicted: &str,
    actual: &str,
    accepted_hint: Option<bool>,
) -> &'static str {
    let norm_pred = normalize_for_match(predicted);
    let norm_actual = normalize_for_match(actual);
    if !norm_pred.is_empty() && norm_pred == norm_actual {
        return "accepted_exact";
    }
    if accepted_hint == Some(true)
        || char_bigram_similarity(&norm_pred, &norm_actual) >= EDITED_SIMILARITY_THRESHOLD
    {
        return "accepted_edited";
    }
    "ignored"
}

fn extract_assistant_message_text(message: &Value) -> Option<&str> {
    crate::runtime_work::runtime_handle_messages::extract_assistant_message_text(message)
}

fn copy_tail_from_messages(messages: &[Value]) -> Option<String> {
    for message in messages.iter().rev() {
        if let Some(text) = extract_assistant_message_text(message) {
            return Some(truncate_tail_chars(text, RAW_ASSISTANT_TAIL_WINDOW_CHARS));
        }
    }
    None
}

fn copy_tail_from_completed_messages(
    messages: &[Value],
    compacted_message_id: Option<&str>,
    recorded_tail: Option<&str>,
) -> Option<String> {
    for message in messages.iter().rev() {
        if let Some(text) = extract_assistant_message_text(message) {
            return Some(truncate_tail_chars(text, RAW_ASSISTANT_TAIL_WINDOW_CHARS));
        }
        // When the latest assistant message had its oversized text removed by
        // pinned-message compaction, use its saved tail instead of falling back
        // to an older assistant message earlier in `completedTranscriptMessages`.
        if compacted_message_id.is_some()
            && message.get("id").and_then(Value::as_str) == compacted_message_id
        {
            if let Some(tail) = recorded_tail {
                return Some(truncate_tail_chars(tail, RAW_ASSISTANT_TAIL_WINDOW_CHARS));
            }
        }
    }
    None
}

/// Copies only a bounded suffix window in O(window) while holding the index lock;
/// regex redaction runs later outside the lock.
/// Checks settled native `completedTranscriptMessages` first (normal Codex turns clear `messages`),
/// then platform-history `messages`, then matching `transcriptSnapshotMessages`.
pub(super) fn copy_raw_assistant_tail_window(source: &RuntimeTaskLink) -> String {
    use crate::runtime_work::runtime_handle_messages::{
        COMPLETED_TRANSCRIPT_ASSISTANT_TAIL, COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST,
        COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID, PROVIDER_HISTORY_THREAD_ID,
    };

    let thread_id = source.thread_id.as_deref();
    let matching_history_thread =
        thread_id.is_some_and(|tid| source.runtime_handle[PROVIDER_HISTORY_THREAD_ID] == tid);
    let recorded_tail = matching_history_thread
        .then(|| {
            source.runtime_handle[COMPLETED_TRANSCRIPT_ASSISTANT_TAIL]
                .as_str()
                .filter(|tail| !tail.is_empty())
        })
        .flatten();
    let compacted_message_id = matching_history_thread
        .then(|| {
            source.runtime_handle[COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_MESSAGE_ID]
                .as_str()
                .filter(|id| !id.is_empty())
        })
        .flatten();
    // If a newer ordinary reply was evicted (or compacted) while only older
    // pinned messages remain in `completedTranscriptMessages`, prefer the
    // newer saved tail directly instead of reading an older pinned message.
    if matching_history_thread
        && source.runtime_handle[COMPLETED_TRANSCRIPT_ASSISTANT_TAIL_IS_LATEST].as_bool()
            == Some(true)
    {
        if let Some(tail) = recorded_tail {
            return truncate_tail_chars(tail, RAW_ASSISTANT_TAIL_WINDOW_CHARS);
        }
    }

    if let Some(tid) = thread_id {
        if source.runtime_handle["completedTranscriptThreadId"].as_str() == Some(tid) {
            if let Some(messages) = source.runtime_handle["completedTranscriptMessages"].as_array()
            {
                if let Some(tail) =
                    copy_tail_from_completed_messages(messages, compacted_message_id, recorded_tail)
                {
                    return tail;
                }
            }
        }
    }
    if let Some(messages) = source.runtime_handle["messages"].as_array() {
        if let Some(tail) = copy_tail_from_messages(messages) {
            return tail;
        }
    }
    if let Some(tid) = thread_id {
        if source.runtime_handle["transcriptSnapshotThreadId"].as_str() == Some(tid) {
            if let Some(messages) = source.runtime_handle["transcriptSnapshotMessages"].as_array() {
                if let Some(tail) = copy_tail_from_messages(messages) {
                    return tail;
                }
            }
        }
        if let Some(tail) = recorded_tail {
            return truncate_tail_chars(tail, RAW_ASSISTANT_TAIL_WINDOW_CHARS);
        }
    }
    String::new()
}

pub(super) fn finalize_assistant_tail(raw_window: &str) -> String {
    if raw_window.is_empty() {
        return String::new();
    }
    let redacted = super::diagnostics_logs::redact_diagnostic_text(raw_window);
    truncate_tail_chars(&redacted, MAX_ASSISTANT_TAIL_CHARS)
}

pub(super) fn infer_prediction_task_kind(source: &RuntimeTaskLink) -> String {
    let origin = &source.runtime_handle["origin"];
    if origin["type"].as_str() == Some("stand_in_identity") {
        return "assistant".to_owned();
    }
    if origin["cloudProjectId"].is_string() || origin["workId"].is_string() {
        return "issue".to_owned();
    }
    if source.runtime_handle["workspaceKind"].as_str() == Some("chat") {
        return "chat".to_owned();
    }
    "code".to_owned()
}

fn extract_user_message_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // O(1) short-circuit rejects large pasted logs/code dumps without scanning the full string.
    if trimmed.len() > MAX_ACTUAL_CHARS * 4
        || trimmed.chars().nth(MAX_ACTUAL_CHARS).is_some()
        || trimmed.lines().nth(MAX_ACTUAL_LINES).is_some()
    {
        return None;
    }
    Some(trimmed.to_owned())
}

impl RuntimeWorkRpcHandler {
    fn open_learning_store(&self) -> Result<LocalTaskStore, AppIpcError> {
        self.issue_store_pool
            .open(self.task_store_path.as_ref())
            .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
    }

    pub(super) async fn run_learning_store_blocking<T, F>(&self, op: F) -> Result<T, AppIpcError>
    where
        T: Send + 'static,
        F: FnOnce(&LocalTaskStore) -> Result<T, AppIpcError> + Send + 'static,
    {
        let handler = self.clone();
        tokio::task::spawn_blocking(move || {
            let store = handler.open_learning_store()?;
            op(&store)
        })
        .await
        .map_err(|e| AppIpcError::new("internal_error", e.to_string()))?
    }

    fn update_learning_cache_from_report(&self, report: &Value, reset_backoff: bool) {
        if let Ok(mut cache) = self.reply_prediction_learning_cache.lock() {
            if cache.update_from(&report["settings"], &report["profile"]) && reset_backoff {
                cache.reset_failure_backoff();
            }
        }
    }

    async fn ensure_learning_cache_loaded(&self) -> ReplyPredictionLearningCache {
        if let Ok(cache) = self.reply_prediction_learning_cache.lock() {
            if cache.loaded {
                return cache.clone();
            }
        }
        let loaded = self
            .run_learning_store_blocking(|store| {
                store
                    .reply_prediction_learning_cache_snapshot()
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
            })
            .await;
        if let Ok((settings, profile)) = loaded {
            if let Ok(mut cache) = self.reply_prediction_learning_cache.lock() {
                cache.update_from(&settings, &profile);
                return cache.clone();
            }
        }
        ReplyPredictionLearningCache::default()
    }

    pub(super) async fn effective_reply_prediction_style_guidance(
        &self,
    ) -> Option<EffectiveReplyPredictionStyle> {
        let cache = self.ensure_learning_cache_loaded().await;
        if !cache.enabled {
            return None;
        }
        Some(EffectiveReplyPredictionStyle {
            guidance: cache.style_guidance,
            profile_version: cache.profile_version,
            sample_epoch: cache.sample_epoch,
        })
    }

    pub(super) fn has_pending_reply_predictions(&self) -> bool {
        self.pending_reply_prediction_count.load(Ordering::Relaxed) > 0
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn record_pending_reply_prediction(
        &self,
        local_task_id: &str,
        expected_turn_id: Option<String>,
        suggestion: &str,
        raw_assistant_tail_window: String,
        task_kind: String,
        style_version: i64,
        sample_epoch: i64,
    ) {
        let trimmed = suggestion.trim();
        if trimmed.is_empty() {
            return;
        }
        let assistant_tail = finalize_assistant_tail(&raw_assistant_tail_window);
        let suggestion_window = truncate_head_chars(trimmed, MAX_PREDICTED_CHARS * 4);
        let redacted_suggestion = truncate_head_chars(
            &super::diagnostics_logs::redact_diagnostic_text(&suggestion_window),
            MAX_PREDICTED_CHARS,
        );
        let Ok(mut pending) = self.pending_reply_predictions.lock() else {
            return;
        };
        pending.record(
            local_task_id.to_owned(),
            PendingReplyPrediction {
                seq: 0,
                expected_turn_id,
                suggestion: redacted_suggestion,
                assistant_tail,
                task_kind,
                style_version,
                sample_epoch,
                predicted_at: Instant::now(),
            },
        );
        self.pending_reply_prediction_count
            .store(pending.len(), Ordering::Relaxed);
    }

    pub(super) fn extract_followup_hint_if_pending(
        &self,
        payload: &Value,
        is_direct_owner: bool,
    ) -> Option<PendingFollowupAction> {
        if !is_direct_owner || !self.has_pending_reply_predictions() {
            return None;
        }
        let raw = payload
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| payload.get("prompt").and_then(Value::as_str))
            .or_else(|| {
                payload
                    .pointer("/executionRequest/prompt")
                    .and_then(Value::as_str)
            });
        let Some(actual_text) = raw.and_then(extract_user_message_text) else {
            return Some(PendingFollowupAction::InvalidateOnly);
        };
        let accepted_hint = payload.get("predictionAccepted").and_then(Value::as_bool);
        Some(PendingFollowupAction::Sample {
            actual_text,
            accepted_hint,
        })
    }

    pub(super) fn observe_reply_prediction_followup(
        &self,
        local_task_id: &str,
        action: PendingFollowupAction,
    ) {
        let pending = {
            let Ok(mut map) = self.pending_reply_predictions.lock() else {
                return;
            };
            let entry = map.take_fresh(local_task_id);
            self.pending_reply_prediction_count
                .store(map.len(), Ordering::Relaxed);
            entry
        };
        let Some(pending) = pending else {
            return;
        };
        let PendingFollowupAction::Sample {
            actual_text,
            accepted_hint,
        } = action
        else {
            return;
        };
        let task_id = local_task_id.to_owned();
        let handler = self.clone();
        // Run regex redaction, similarity scoring, and epoch-fenced SQLite write off the send hot path.
        let persist = move || {
            let cache_state = handler
                .reply_prediction_learning_cache
                .lock()
                .ok()
                .filter(|c| c.loaded)
                .map(|c| (c.enabled, c.sample_epoch));
            if let Some((enabled, live_epoch)) = cache_state {
                if !enabled || live_epoch != pending.sample_epoch {
                    return;
                }
            }
            let Ok(store) = handler.open_learning_store() else {
                return;
            };
            let actual = truncate_head_chars(
                &super::diagnostics_logs::redact_diagnostic_text(&actual_text),
                MAX_ACTUAL_CHARS,
            );
            let outcome = classify_prediction_outcome(&pending.suggestion, &actual, accepted_hint);
            let sample = json!({
                "taskId": task_id,
                "turnId": pending.expected_turn_id,
                "taskKind": pending.task_kind,
                "assistantTail": pending.assistant_tail,
                "predicted": pending.suggestion,
                "actual": actual,
                "outcome": outcome,
                "styleVersion": pending.style_version,
            });
            match store.record_reply_prediction_sample_if_current(&sample, pending.sample_epoch) {
                Ok(Some(_)) => {
                    if let Ok(mut cache) = handler.reply_prediction_learning_cache.lock() {
                        cache.samples_written_seq = cache.samples_written_seq.wrapping_add(1);
                        cache.last_below_threshold_seq = None;
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    log_executor_event(
                        "reply prediction sample capture failed",
                        &[("error", error.to_string())],
                    );
                }
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(persist);
        } else {
            persist();
        }
    }

    pub(super) async fn commit_learning_round(
        &self,
        round: Value,
        apply_profile_content: Option<String>,
        newest_sample_at: Option<String>,
        expected_state: ReplyPredictionLearningStateToken,
    ) -> Result<(), AppIpcError> {
        let updated = self
            .run_learning_store_blocking(move |store| {
                let committed = store
                    .record_reply_prediction_learning_round_if_current(
                        &round,
                        apply_profile_content.as_deref(),
                        newest_sample_at.as_deref(),
                        expected_state,
                    )
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))?;
                if committed.is_none() {
                    return Ok(None);
                }
                let snapshot = store
                    .reply_prediction_learning_cache_snapshot()
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))?;
                Ok(Some(snapshot))
            })
            .await?;
        if let Some((settings, profile)) = updated {
            if let Ok(mut cache) = self.reply_prediction_learning_cache.lock() {
                if cache.update_from(&settings, &profile) {
                    cache.reset_failure_backoff();
                }
            }
        }
        Ok(())
    }

    pub(super) async fn record_learning_failure(
        &self,
        error: &AppIpcError,
        expected_state: ReplyPredictionLearningStateToken,
    ) {
        let code = error.code.clone();
        let message = error.message.clone();
        let updated = self
            .run_learning_store_blocking(move |store| {
                let recorded = store
                    .record_reply_prediction_learning_failure_if_current(
                        &code,
                        &message,
                        expected_state,
                    )
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))?;
                if !recorded {
                    return Ok(None);
                }
                let snapshot = store
                    .reply_prediction_learning_cache_snapshot()
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))?;
                Ok(Some(snapshot))
            })
            .await;
        if let Ok(Some((settings, profile))) = updated {
            if let Ok(mut cache) = self.reply_prediction_learning_cache.lock() {
                cache.update_from(&settings, &profile);
            }
        }
    }

    pub(super) async fn get_reply_prediction_learning(&self) -> Result<Value, AppIpcError> {
        let report = self
            .run_learning_store_blocking(|store| {
                store
                    .reply_prediction_learning_report()
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
            })
            .await?;
        self.update_learning_cache_from_report(&report, false);
        Ok(report)
    }

    pub(super) async fn save_reply_prediction_learning(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let disabling = payload.get("enabled").and_then(Value::as_bool) == Some(false);
        let report = self
            .run_learning_store_blocking(move |store| {
                store
                    .save_reply_prediction_learning_and_report(&payload)
                    .map_err(|e| AppIpcError::new("bad_request", e.to_string()))
            })
            .await?;
        self.update_learning_cache_from_report(&report, true);
        if disabling {
            if let Ok(mut pending) = self.pending_reply_predictions.lock() {
                pending.clear();
                self.pending_reply_prediction_count
                    .store(0, Ordering::Relaxed);
            }
        }
        Ok(report)
    }

    pub(super) async fn undo_reply_prediction_learning(&self) -> Result<Value, AppIpcError> {
        let report = self
            .run_learning_store_blocking(|store| {
                store
                    .undo_reply_prediction_style_and_report()
                    .map_err(|e| AppIpcError::new("bad_request", e.to_string()))
            })
            .await?;
        self.update_learning_cache_from_report(&report, false);
        Ok(report)
    }

    pub(super) async fn clear_reply_prediction_learning(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let clear_samples = payload
            .get("clearSamples")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let clear_profile = payload
            .get("clearProfile")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let report = self
            .run_learning_store_blocking(move |store| {
                store
                    .clear_reply_prediction_learning_and_report(clear_samples, clear_profile)
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
            })
            .await?;
        self.update_learning_cache_from_report(&report, true);
        if clear_samples {
            if let Ok(mut pending) = self.pending_reply_predictions.lock() {
                pending.clear();
                self.pending_reply_prediction_count
                    .store(0, Ordering::Relaxed);
            }
        }
        Ok(report)
    }

    pub(super) async fn run_reply_prediction_learning(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let report = self
            .run_learning_store_blocking(|store| {
                store
                    .reply_prediction_learning_report()
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
            })
            .await?;
        self.update_learning_cache_from_report(&report, true);
        if report["settings"]["enabled"].as_bool() != Some(true) {
            return Ok(json!({"status": "disabled", "report": report}));
        }
        let total = report["stats"]["totalSamples"].as_u64().unwrap_or(0) as usize;
        if total < MANUAL_MIN_SAMPLES {
            return Ok(json!({"status": "insufficient", "report": report}));
        }
        let gate = self.task_send_gate("reply-prediction-learning");
        let Ok(guard) = gate.try_lock_owned() else {
            return Ok(json!({"status": "busy", "report": report}));
        };
        let explicit_model_config = payload
            .get("modelConfig")
            .filter(|v| v.is_object())
            .cloned();
        let handler = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            if let Err(error) = handler
                .execute_reply_prediction_distillation(explicit_model_config)
                .await
            {
                log_executor_event(
                    "manual reply prediction style learning failed",
                    &[("code", error.code), ("message", error.message)],
                );
            }
        });
        Ok(json!({"status": "started", "report": report}))
    }

    pub(super) async fn maybe_run_scheduled_reply_prediction_learning(&self) {
        let cache = self.ensure_learning_cache_loaded().await;
        if !cache.enabled {
            return;
        }
        if let Some(next_attempt) = cache.next_scheduled_attempt_at {
            if Instant::now() < next_attempt {
                return;
            }
        }
        if let Some(last) = cache.last_evaluated_at {
            let elapsed = Utc::now().signed_duration_since(last);
            if elapsed.num_seconds() < cache.interval_hours * 3600 {
                return;
            }
        }
        if cache.last_below_threshold_seq == Some(cache.samples_written_seq) {
            return;
        }
        let observed_seq = cache.samples_written_seq;
        let watermark = cache.last_evaluated_sample_at.clone();
        let counts = self
            .run_learning_store_blocking(move |store| {
                store
                    .reply_prediction_learning_due_counts(watermark.as_deref())
                    .map_err(|e| AppIpcError::new("storage_error", e.to_string()))
            })
            .await;
        let Ok((new_samples, new_feedback)) = counts else {
            return;
        };
        if new_samples < SCHEDULED_MIN_NEW_SAMPLES || new_feedback < SCHEDULED_MIN_NEW_FEEDBACK {
            if let Ok(mut c) = self.reply_prediction_learning_cache.lock() {
                if c.samples_written_seq == observed_seq {
                    c.last_below_threshold_seq = Some(observed_seq);
                }
            }
            return;
        }
        let gate = self.task_send_gate("reply-prediction-learning");
        let Ok(guard) = gate.try_lock_owned() else {
            return;
        };
        let handler = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            match handler.execute_reply_prediction_distillation(None).await {
                Ok(()) => {
                    if let Ok(mut c) = handler.reply_prediction_learning_cache.lock() {
                        c.reset_failure_backoff();
                    }
                }
                Err(error) => {
                    if let Ok(mut c) = handler.reply_prediction_learning_cache.lock() {
                        c.record_scheduled_failure();
                    }
                    log_executor_event(
                        "scheduled reply prediction style learning failed",
                        &[("code", error.code), ("message", error.message)],
                    );
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_link(thread_id: Option<&str>, runtime_handle: Value) -> RuntimeTaskLink {
        RuntimeTaskLink {
            local_task_id: "task-test".into(),
            runtime: "codex".into(),
            thread_id: thread_id.map(str::to_owned),
            status: "idle".into(),
            running: false,
            updated_at: 0,
            runtime_handle,
            ..RuntimeTaskLink::default()
        }
    }

    #[test]
    fn reads_assistant_tail_from_completed_transcript_messages_when_messages_cleared() {
        let link = test_link(
            Some("thread-1"),
            json!({
                "completedTranscriptThreadId": "thread-1",
                "completedTranscriptMessages": [
                    {"role": "user", "content": "修一下 bug"},
                    {"role": "assistant", "content": "已修复完成，要跑测试吗？"}
                ]
            }),
        );
        assert_eq!(
            copy_raw_assistant_tail_window(&link),
            "已修复完成，要跑测试吗？"
        );

        // Stale transcript from another thread must be ignored.
        let mismatched = test_link(
            Some("thread-2"),
            json!({
                "completedTranscriptThreadId": "thread-1",
                "completedTranscriptMessages": [
                    {"role": "assistant", "content": "stale thread text"}
                ]
            }),
        );
        assert_eq!(copy_raw_assistant_tail_window(&mismatched), "");

        // When the latest assistant message was compacted (its oversized text removed
        // and its tail stored in `completedTranscriptAssistantTail`), reply prediction
        // must return that saved tail instead of falling back to an earlier reply.
        let compacted_latest = test_link(
            Some("thread-compacted"),
            json!({
                "completedTranscriptThreadId": "thread-compacted",
                "providerHistoryThreadId": "thread-compacted",
                "completedTranscriptAssistantTail": "最新长回复的尾部摘要",
                "completedTranscriptAssistantTailMessageId": "assistant-latest",
                "completedTranscriptMessages": [
                    {"id": "assistant-older", "role": "assistant", "content": "更早的旧回复"},
                    {"id": "assistant-latest", "role": "assistant", "blocks": []}
                ]
            }),
        );
        assert_eq!(
            copy_raw_assistant_tail_window(&compacted_latest),
            "最新长回复的尾部摘要"
        );

        // When a newer ordinary reply was evicted while an older pinned message
        // stayed in `completedTranscriptMessages`, `completedTranscriptAssistantTailIsLatest`
        // takes precedence over the older pinned message.
        let newer_evicted = test_link(
            Some("thread-newer-evicted"),
            json!({
                "completedTranscriptThreadId": "thread-newer-evicted",
                "providerHistoryThreadId": "thread-newer-evicted",
                "completedTranscriptAssistantTail": "较新但已被淘汰的普通回复",
                "completedTranscriptAssistantTailIsLatest": true,
                "completedTranscriptMessages": [
                    {"id": "assistant-pinned-older", "role": "assistant", "content": "旧的固定消息正文"}
                ]
            }),
        );
        assert_eq!(
            copy_raw_assistant_tail_window(&newer_evicted),
            "较新但已被淘汰的普通回复"
        );

        // Falls back to platform `messages` and `transcriptSnapshotMessages` when present.
        let snapshot = test_link(
            Some("thread-3"),
            json!({
                "transcriptSnapshotThreadId": "thread-3",
                "transcriptSnapshotMessages": [
                    {"role": "assistant", "blocks": [{"type": "text", "content": "快照尾段内容"}]}
                ]
            }),
        );
        assert_eq!(copy_raw_assistant_tail_window(&snapshot), "快照尾段内容");
    }

    #[test]
    fn stale_cache_snapshot_cannot_overwrite_newer_disable_or_clear() {
        let mut cache = ReplyPredictionLearningCache::default();
        let enabled_v1 =
            json!({"enabled": true, "intervalHours": 6, "version": 1, "sampleEpoch": 0});
        let disabled_v2 =
            json!({"enabled": false, "intervalHours": 6, "version": 2, "sampleEpoch": 0});
        let profile_v0 = json!({"content": "concise", "customInstructions": "", "version": 0});

        assert!(cache.update_from(&enabled_v1, &profile_v0));
        assert!(cache.enabled);
        assert!(cache.update_from(&disabled_v2, &profile_v0));
        assert!(!cache.enabled);
        // Out-of-order stale `get` response must be rejected.
        assert!(!cache.update_from(&enabled_v1, &profile_v0));
        assert!(!cache.enabled);
        assert_eq!(cache.settings_version, 2);
    }

    #[test]
    fn excluded_long_reply_invalidates_pending_prediction() {
        let mut pending = PendingReplyPredictions::default();
        pending.record(
            "task-1".into(),
            PendingReplyPrediction {
                seq: 0,
                expected_turn_id: Some("turn-1".into()),
                suggestion: "继续".into(),
                assistant_tail: "完成".into(),
                task_kind: "code".into(),
                style_version: 1,
                sample_epoch: 0,
                predicted_at: Instant::now(),
            },
        );
        // Long pasted log yields InvalidateOnly; consuming pending prevents later mismatch.
        let long_paste = "x".repeat(MAX_ACTUAL_CHARS + 20);
        assert!(extract_user_message_text(&long_paste).is_none());
        assert!(pending.take_fresh("task-1").is_some());
        assert!(pending.take_fresh("task-1").is_none());
    }

    #[test]
    fn classifies_exact_edited_and_ignored_outcomes() {
        assert_eq!(
            classify_prediction_outcome("请继续修复单测", "  请继续修复单测  ", None),
            "accepted_exact"
        );
        assert_eq!(
            classify_prediction_outcome("请继续修复单测", "请继续修复单测并跑 lint", Some(true)),
            "accepted_edited"
        );
        assert_eq!(
            classify_prediction_outcome("请继续修复单测", "请继续修复单测和构建", None),
            "accepted_edited"
        );
        assert_eq!(
            classify_prediction_outcome("好的，继续吧", "先别改代码，查一下日志", None),
            "ignored"
        );
    }

    #[test]
    fn skips_long_pasted_dumps_as_reply_samples() {
        let long_paste = "a".repeat(MAX_ACTUAL_CHARS + 10);
        assert!(extract_user_message_text(&long_paste).is_none());
        let multiline_log = (0..12)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(extract_user_message_text(&multiline_log).is_none());
        assert_eq!(
            extract_user_message_text("  跑下测试  ").as_deref(),
            Some("跑下测试")
        );
    }

    #[test]
    fn pending_predictions_evict_in_lru_order_without_scans() {
        let mut pending = PendingReplyPredictions::default();
        for i in 0..(PENDING_PREDICTION_CAPACITY + 5) {
            pending.record(
                format!("task-{i}"),
                PendingReplyPrediction {
                    seq: 0,
                    expected_turn_id: None,
                    suggestion: "ok".into(),
                    assistant_tail: String::new(),
                    task_kind: "code".into(),
                    style_version: 0,
                    sample_epoch: 0,
                    predicted_at: Instant::now(),
                },
            );
        }
        assert_eq!(pending.len(), PENDING_PREDICTION_CAPACITY);
        assert!(pending.take_fresh("task-0").is_none());
        assert!(pending
            .take_fresh(&format!("task-{}", PENDING_PREDICTION_CAPACITY + 4))
            .is_some());
    }

    #[test]
    fn scheduled_failure_backoff_scales_and_resets() {
        let mut cache = ReplyPredictionLearningCache::default();
        cache.record_scheduled_failure();
        assert_eq!(cache.consecutive_failures, 1);
        assert!(cache.next_scheduled_attempt_at.is_some());
        cache.record_scheduled_failure();
        assert_eq!(cache.consecutive_failures, 2);
        cache.reset_failure_backoff();
        assert_eq!(cache.consecutive_failures, 0);
        assert!(cache.next_scheduled_attempt_at.is_none());
    }
}
