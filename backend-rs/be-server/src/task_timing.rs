// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/tasks/:task_id/timing` — task time triage and detailed spans.

use std::collections::{BTreeMap, HashMap};

use brz_http_server::{EphemeralBytesArena, IntoHttpError, Response, StatusCode};
use brz_mysql::FromMysqlRow;
use serde::Serialize;
use serde_json::Value;

use crate::state::AppState;
use crate::task_pipeline_stage_info_repo as task_repo;
use crate::task_routing::ByTaskId;

#[brz_http_server::get("/api/tasks/:task_id/timing")]
async fn get_task_timing(
    #[inject(state)] state: &AppState,
    task_id: i64,
    #[auth] current_user: crate::auth::SessionUser,
) -> Result<TaskTimingResponse, ApiError> {
    let task = load_accessible_task(state, task_id, &current_user).await?;
    let repo_task = task.repo_row();
    let task_status = repo_task.status.clone().unwrap_or_default();
    let session = SessionBoundaries::from_task_row(repo_task);
    let owner_user_id = task.user_id();
    let spans = load_spans(state, task_id).await?;
    let turn_boundaries = load_turn_boundaries(state, task_id).await?;
    let now_at_ms = chrono::Utc::now().timestamp_millis();
    Ok(aggregate(
        task_id,
        owner_user_id,
        &task_status,
        session,
        spans,
        turn_boundaries,
        now_at_ms,
    ))
}

#[derive(Debug, Clone, brz_mysql::FromMysqlRow)]
struct TimingSpanRow {
    id: i64,
    subtask_id: Option<i64>,
    parent_span_id: String,
    span_id: String,
    kind: String,
    actor_id: String,
    actor_type: String,
    actor_label: String,
    status: String,
    start_at_ms: Option<i64>,
    end_at_ms: Option<i64>,
    duration_ms: Option<i64>,
    clock: String,
    source: String,
    metadata: brz_mysql::Json<Value>,
}

#[derive(Debug, Serialize)]
struct TaskTimingResponse {
    task_id: i64,
    owner_user_id: i64,
    task_status: String,
    wall_time_ms: Option<i64>,
    observed_ms: Option<i64>,
    unobserved_ms: Option<i64>,
    session_start_at_ms: Option<i64>,
    session_end_at_ms: Option<i64>,
    triage: Vec<TimingCategory>,
    coverage: Vec<TimingCategory>,
    contributors: Vec<TimingContributor>,
    actors: Vec<TimingActor>,
    insights: Vec<TimingInsight>,
    spans: Vec<SpanView>,
    has_spans: bool,
}

#[derive(Debug, Clone, FromMysqlRow)]
struct TurnBoundaryRow {
    id: i64,
    role: String,
    created_at: Option<chrono::NaiveDateTime>,
    completed_at: Option<chrono::NaiveDateTime>,
}

#[derive(Debug, Serialize)]
struct TimingCategory {
    kind: &'static str,
    duration_ms: i64,
    sample_count: usize,
    observed: bool,
}

#[derive(Debug, Clone, Serialize)]
struct TimingContributor {
    category: &'static str,
    label: String,
    actor_id: String,
    actor_type: String,
    status: String,
    duration_ms: i64,
    share_percent: f64,
    span_count: usize,
    rank: usize,
}

#[derive(Debug, Clone, Serialize)]
struct TimingActor {
    actor_id: String,
    actor_type: String,
    label: String,
    role: &'static str,
    status: String,
    duration_ms: i64,
    share_percent: f64,
    span_count: usize,
    rank: usize,
    categories: Vec<TimingActorCategory>,
}

#[derive(Debug, Clone, Serialize)]
struct TimingActorCategory {
    kind: &'static str,
    duration_ms: i64,
    span_count: usize,
}

#[derive(Debug, Clone, Serialize)]
struct TimingInsight {
    category: &'static str,
    label: String,
    detail: String,
    /// i18n key suffix under timing.suggestions resolved by the frontend.
    suggestion: &'static str,
    rank: usize,
}

#[derive(Debug, Clone, Serialize)]
struct SpanView {
    id: i64,
    subtask_id: Option<i64>,
    parent_span_id: String,
    span_id: String,
    kind: String,
    actor_id: String,
    actor_type: String,
    actor_label: String,
    status: String,
    start_at_ms: Option<i64>,
    end_at_ms: Option<i64>,
    duration_ms: Option<i64>,
    clock: String,
    source: String,
    metadata: Value,
}

struct ApiError {
    status: StatusCode,
    detail: String,
}

impl IntoHttpError for ApiError {
    fn into_http_error(self, arena: &EphemeralBytesArena) -> Response {
        crate::http_compat::FastApiError::detail(self.status, self.detail).into_http_error(arena)
    }
}

struct AccessibleTask {
    task: task_repo::TaskRow,
}

impl AccessibleTask {
    fn repo_row(&self) -> &task_repo::TaskRow {
        &self.task
    }

    fn user_id(&self) -> i64 {
        self.task.user_id
    }
}

#[derive(Clone)]
struct SessionBoundaries {
    start_at_ms: Option<i64>,
    end_at_ms: Option<i64>,
}

impl SessionBoundaries {
    fn from_task_row(task: &task_repo::TaskRow) -> Self {
        let timestamp = |value: Option<chrono::NaiveDateTime>| {
            value
                .and_then(|value| value.and_local_timezone(chrono::Local).single())
                .map(|value| value.timestamp_millis())
        };
        let end_at_ms = task
            .completed_at
            .as_deref()
            .and_then(crd_timestamp_ms)
            .or_else(|| {
                if !is_terminal_task_status(task.status.as_deref()) {
                    return None;
                }
                task.status_updated_at.as_deref().and_then(crd_timestamp_ms)
            });
        Self {
            start_at_ms: timestamp(task.created_at),
            end_at_ms,
        }
    }
}

fn is_terminal_task_status(status: Option<&str>) -> bool {
    matches!(
        status,
        Some("COMPLETED" | "FAILED" | "CANCELLED" | "DELETE")
    )
}

/// A CRD timestamp is a local ISO string; convert it explicitly so that task
/// boundaries stay comparable with executor Unix epoch milliseconds.
fn crd_timestamp_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .and_then(|value| value.and_local_timezone(chrono::Local).single())
                .map(|value| value.with_timezone(&chrono::FixedOffset::east_opt(0).unwrap()))
        })
        .map(|value| value.timestamp_millis())
}

async fn load_accessible_task(
    state: &AppState,
    task_id: i64,
    current_user: &crate::auth::SessionUser,
) -> Result<AccessibleTask, ApiError> {
    let Some(task) = task_repo::get_active_task(&*state.task_store, task_id)
        .await
        .map_err(|error| dependency("read task", error))?
    else {
        return Err(not_found());
    };
    let user_id = i64::from(current_user.id);
    if task.user_id == user_id {
        return Ok(AccessibleTask { task });
    }
    #[derive(brz_mysql::FromMysqlRow)]
    struct MemberRow {
        #[allow(dead_code)]
        id: i64,
    }
    let member: Option<MemberRow> = state
        .mysql
        .fetch_optional(
            "SELECT id FROM resource_members \
             WHERE resource_type='Task' AND resource_id=? \
             AND entity_type='user' AND entity_id=? \
             AND status='approved' AND copied_resource_id=0 LIMIT 1",
            (task_id, user_id.to_string()),
        )
        .await
        .map_err(|error| dependency("read task member", error))?;
    member
        .is_some()
        .then_some(AccessibleTask { task })
        .ok_or_else(not_found)
}

async fn load_spans(state: &AppState, task_id: i64) -> Result<Vec<TimingSpanRow>, ApiError> {
    state
        .mysql
        .fetch_all(
            "SELECT id, subtask_id, parent_span_id, span_id, kind, actor_id, \
             actor_type, actor_label, status, start_at_ms, end_at_ms, duration_ms, \
             clock, source, metadata FROM task_timing_spans WHERE task_id=? \
             ORDER BY COALESCE(start_at_ms, 0), id",
            (task_id,),
        )
        .await
        .map_err(|error| dependency("read timing spans", error))
}

async fn load_turn_boundaries(
    state: &AppState,
    task_id: i64,
) -> Result<Vec<TurnBoundaryRow>, ApiError> {
    let table = state.task_store.table_templates().subtasks;
    state
        .mysql
        .route(ByTaskId(task_id as u64))
        .fetch_all(turn_boundaries_statement(table), (task_id,))
        .await
        .map_err(|error| dependency("read turn boundaries", error))
}

fn turn_boundaries_statement(table: &str) -> String {
    format!(
        "SELECT id, `role`, created_at, completed_at FROM {table} WHERE task_id = ? AND status != 'DELETE' ORDER BY message_id ASC, created_at ASC, id ASC"
    )
}

fn aggregate(
    task_id: i64,
    owner_user_id: i64,
    task_status: &str,
    session: SessionBoundaries,
    rows: Vec<TimingSpanRow>,
    turn_rows: Vec<TurnBoundaryRow>,
    now_at_ms: i64,
) -> TaskTimingResponse {
    let spans: Vec<SpanView> = rows
        .iter()
        .map(|row| SpanView {
            id: row.id,
            subtask_id: row.subtask_id,
            parent_span_id: row.parent_span_id.clone(),
            span_id: row.span_id.clone(),
            kind: row.kind.clone(),
            actor_id: row.actor_id.clone(),
            actor_type: row.actor_type.clone(),
            actor_label: row.actor_label.clone(),
            status: row.status.clone(),
            start_at_ms: row.start_at_ms,
            end_at_ms: row.end_at_ms,
            duration_ms: row.duration_ms,
            clock: row.clock.clone(),
            source: row.source.clone(),
            metadata: row.metadata.0.clone(),
        })
        .collect();
    let window = session_window(&session, &rows, now_at_ms, task_status);
    let inferred_waiting_spans = inferred_waiting_user_spans(&turn_rows, &spans, window);
    let mut spans = spans;
    spans.extend(inferred_waiting_spans);

    let wall_time_ms = window.map(|(start, end)| (end - start).max(0));
    let observed_duration_ms = union_ms(&clip_intervals(
        observable_intervals(&spans, window),
        window,
    ));
    let observed_ms = window.map(|_| observed_duration_ms);
    let unobserved_ms = window
        .zip(observed_ms)
        .map(|((start, end), observed)| (end - start).max(0) - observed);
    let has_spans = !spans.is_empty();
    let intervals = category_intervals(&spans, window);
    let triage = triage_categories(&spans, &intervals, window);
    let coverage = coverage_categories(&spans, window);
    let actor_buckets = collect_actor_buckets(&spans, &intervals, window);
    let contributors = latency_contributors(&actor_buckets, observed_duration_ms);
    let actors = timing_actors(&actor_buckets, observed_duration_ms);
    let insights = latency_insights(&contributors, &triage, unobserved_ms, wall_time_ms);
    TaskTimingResponse {
        task_id,
        owner_user_id,
        task_status: task_status.to_owned(),
        wall_time_ms,
        observed_ms,
        unobserved_ms,
        session_start_at_ms: session.start_at_ms,
        session_end_at_ms: session.end_at_ms,
        triage,
        coverage,
        contributors,
        actors,
        insights,
        spans,
        has_spans,
    }
}

fn session_window(
    session: &SessionBoundaries,
    rows: &[TimingSpanRow],
    now_at_ms: i64,
    task_status: &str,
) -> Option<(i64, i64)> {
    let first = session
        .start_at_ms
        .or_else(|| rows.iter().filter_map(|row| row.start_at_ms).min())?;
    let observed_end = || {
        rows.iter()
            .filter_map(|row| row.end_at_ms.or(row.start_at_ms))
            .max()
    };
    // A terminal task without a persisted boundary must not grow on every
    // report request. Fall back to its last observed boundary instead.
    let fallback_end = if is_terminal_task_status(Some(task_status)) {
        observed_end().unwrap_or(first)
    } else {
        observed_end()
            .map(|end| end.max(now_at_ms))
            .unwrap_or(now_at_ms)
    };
    let last = session.end_at_ms.unwrap_or(fallback_end).max(first);
    Some((first, last))
}

fn inferred_waiting_user_spans(
    turn_rows: &[TurnBoundaryRow],
    spans: &[SpanView],
    window: Option<(i64, i64)>,
) -> Vec<SpanView> {
    // Infer one waiting-user interval from an assistant finish boundary and
    // the next user action. No interval is invented after the final assistant
    // response, so opening the timing report never extends the session.
    let mut result = Vec::new();
    let mut last_assistant: Option<&TurnBoundaryRow> = None;
    let mut synthetic_id: i64 = -1;
    for row in turn_rows {
        match row.role.as_str() {
            "ASSISTANT" => last_assistant = Some(row),
            "USER" => {
                let Some(assistant) = last_assistant else {
                    continue;
                };
                let Some(start) = assistant_end_ms(assistant, spans) else {
                    continue;
                };
                let Some(end) = row.created_at.and_then(local_naive_timestamp_ms) else {
                    continue;
                };
                if end <= start {
                    continue;
                }
                if persisted_waiting_overlaps(start, end, spans, window) {
                    continue;
                }
                result.push(SpanView {
                    id: synthetic_id,
                    subtask_id: Some(assistant.id),
                    parent_span_id: String::new(),
                    span_id: format!(
                        "task-assistant-{}-user-{}-inferred-waiting-user",
                        assistant.id, row.id
                    ),
                    kind: "waiting_user".to_string(),
                    actor_id: "user".to_string(),
                    actor_type: "user".to_string(),
                    actor_label: "Waiting for user".to_string(),
                    status: "completed".to_string(),
                    start_at_ms: Some(start),
                    end_at_ms: Some(end),
                    duration_ms: Some(end - start),
                    clock: "backend".to_string(),
                    source: "inferred-turn-boundary".to_string(),
                    metadata: serde_json::json!({
                        "reason": "next_user_message",
                        "quality": "inferred",
                        "assistantSubtaskId": assistant.id,
                        "userSubtaskId": row.id,
                    }),
                });
                synthetic_id -= 1;
            }
            _ => {}
        }
    }
    result
}

fn assistant_end_ms(row: &TurnBoundaryRow, spans: &[SpanView]) -> Option<i64> {
    spans
        .iter()
        .filter(|span| span.subtask_id == Some(row.id) && span.kind == "agent")
        .filter_map(|span| {
            let start = span.start_at_ms?;
            span.end_at_ms
                .or_else(|| span.duration_ms.map(|duration| start + duration))
        })
        .max()
        .or_else(|| row.completed_at.and_then(local_naive_timestamp_ms))
}

fn persisted_waiting_overlaps(
    start: i64,
    end: i64,
    spans: &[SpanView],
    window: Option<(i64, i64)>,
) -> bool {
    intervals_by_kinds(spans, &["waiting_user"], window)
        .iter()
        .any(|(wait_start, wait_end)| *wait_start < end && start < *wait_end)
}

fn local_naive_timestamp_ms(value: chrono::NaiveDateTime) -> Option<i64> {
    value
        .and_local_timezone(chrono::Local)
        .single()
        .map(|value| value.timestamp_millis())
}

#[cfg(test)]
mod timestamp_tests {
    use super::*;
    use chrono::NaiveDateTime;

    #[test]
    fn crd_completion_timestamps_are_local_iso_strings() {
        let completed =
            NaiveDateTime::parse_from_str("2026-11-20T12:00:00.123456", "%Y-%m-%dT%H:%M:%S%.f")
                .unwrap();
        let expected = completed
            .and_local_timezone(chrono::Local)
            .single()
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            crd_timestamp_ms("2026-11-20T12:00:00.123456"),
            Some(expected)
        );
    }
}

/// Exclusive interval sets behind each triage category. Both the category
/// summary and the latency contributor ranking share this one attribution.
struct CategoryIntervals {
    model: Vec<(i64, i64)>,
    tool: Vec<(i64, i64)>,
    subagent: Vec<(i64, i64)>,
    context_assembly: Vec<(i64, i64)>,
    agent: Vec<(i64, i64)>,
    waiting_user: Vec<(i64, i64)>,
    queue: Vec<(i64, i64)>,
    environment_setup: Vec<(i64, i64)>,
    other: Vec<(i64, i64)>,
}

fn category_intervals(spans: &[SpanView], window: Option<(i64, i64)>) -> CategoryIntervals {
    let tool_intervals = clip_intervals(intervals_by_kinds(spans, &["tool"], window), window);
    let model_intervals = clip_intervals(
        intervals_by_actor_types(spans, &["agent"], &["model"], window),
        window,
    );
    let context_assembly_intervals = clip_intervals(
        intervals_by_kinds(spans, &["context_assembly"], window),
        window,
    );
    let subagent_intervals =
        clip_intervals(intervals_by_kinds(spans, &["subagent"], window), window);
    let waiting_intervals =
        clip_intervals(intervals_by_kinds(spans, &["waiting_user"], window), window);
    let exclusive_subagent_intervals = subtract_intervals(&subagent_intervals, &tool_intervals);
    let child_intervals = merge_intervals(&tool_intervals, &exclusive_subagent_intervals);
    let child_intervals = merge_intervals(&child_intervals, &model_intervals);
    let child_intervals = merge_intervals(&child_intervals, &context_assembly_intervals);
    let agent_intervals = subtract_intervals(
        &clip_intervals(intervals_by_kinds(spans, &["agent"], window), window),
        &child_intervals,
    );
    let active_intervals = merge_intervals(&child_intervals, &agent_intervals);
    let exclusive_waiting_intervals = subtract_intervals(&waiting_intervals, &active_intervals);
    let queue_intervals = subtract_intervals(
        &clip_intervals(intervals_by_kinds(spans, &["queue"], window), window),
        &merge_intervals(&active_intervals, &exclusive_waiting_intervals),
    );
    let environment_intervals = subtract_intervals(
        &clip_intervals(intervals_by_kinds(spans, &["provision"], window), window),
        &merge_intervals(&active_intervals, &exclusive_waiting_intervals),
    );
    let attributed_intervals = merge_intervals(
        &merge_intervals(&active_intervals, &exclusive_waiting_intervals),
        &merge_intervals(&queue_intervals, &environment_intervals),
    );
    let exclusive_other_intervals = subtract_intervals(
        &clip_intervals(other_intervals(spans, window), window),
        &attributed_intervals,
    );
    CategoryIntervals {
        model: model_intervals,
        tool: tool_intervals,
        subagent: exclusive_subagent_intervals,
        context_assembly: context_assembly_intervals,
        agent: agent_intervals,
        waiting_user: exclusive_waiting_intervals,
        queue: queue_intervals,
        environment_setup: environment_intervals,
        other: exclusive_other_intervals,
    }
}

fn span_category(span: &SpanView) -> Option<&'static str> {
    if span.kind == "agent" && span.actor_type == "model" {
        return Some("model");
    }
    match span.kind.as_str() {
        "agent" => Some("agent"),
        "subagent" => Some("subagent"),
        "tool" => Some("tool"),
        "waiting_user" => Some("waiting_user"),
        "context_assembly" => Some("context_assembly"),
        "queue" => Some("queue"),
        "provision" => Some("environment_setup"),
        _ => is_other_kind(&span.kind).then_some("other"),
    }
}

fn span_interval(span: &SpanView, window: Option<(i64, i64)>) -> Option<(i64, i64)> {
    let start = span.start_at_ms?;
    let end = span
        .end_at_ms
        .filter(|end| *end >= start)
        .or_else(|| span.duration_ms.map(|duration| start + duration))
        .unwrap_or_else(|| window.map(|(_, end)| end).unwrap_or(start));
    Some((start, end))
}

fn overlap_ms(span: (i64, i64), intervals: &[(i64, i64)]) -> i64 {
    intervals
        .iter()
        .map(|&(start, end)| span.1.min(end) - span.0.max(start))
        .filter(|ms| *ms > 0)
        .sum()
}

const MAX_CONTRIBUTORS: usize = 6;

const MAX_INSIGHTS: usize = 4;

/// Exclusive category time attributed to one actor before cross-category
/// aggregation for the participant view.
struct ActorBucket {
    category: &'static str,
    actor_id: String,
    actor_type: String,
    label: String,
    status: String,
    duration_ms: i64,
    span_count: usize,
}

fn collect_actor_buckets(
    spans: &[SpanView],
    intervals: &CategoryIntervals,
    window: Option<(i64, i64)>,
) -> Vec<ActorBucket> {
    let mut buckets: Vec<ActorBucket> = Vec::new();
    let mut index: HashMap<(&'static str, &str, &str), usize> = HashMap::new();
    for span in spans {
        let Some(category) = span_category(span) else {
            continue;
        };
        let Some(interval) = span_interval(span, window) else {
            continue;
        };
        let clipped = clip_intervals(vec![interval], window);
        if clipped.is_empty() {
            continue;
        }
        let exclusive = category_exclusive_intervals(category, intervals);
        let attributed_ms: i64 = clipped
            .iter()
            .map(|&interval| overlap_ms(interval, exclusive))
            .sum();
        if attributed_ms <= 0 {
            continue;
        }
        let label = if span.actor_label.is_empty() {
            category.to_string()
        } else {
            span.actor_label.clone()
        };
        let key = (category, span.actor_id.as_str(), span.actor_type.as_str());
        if let Some(&position) = index.get(&key) {
            let bucket = &mut buckets[position];
            bucket.duration_ms += attributed_ms;
            bucket.span_count += 1;
            if bucket.label.is_empty() {
                bucket.label = label;
            }
            if bucket.status != "failed" && span.status == "failed" {
                bucket.status = span.status.clone();
            }
        } else {
            index.insert(key, buckets.len());
            buckets.push(ActorBucket {
                category,
                actor_id: span.actor_id.clone(),
                actor_type: span.actor_type.clone(),
                label,
                status: span.status.clone(),
                duration_ms: attributed_ms,
                span_count: 1,
            });
        }
    }
    buckets
}

fn category_exclusive_intervals<'a>(
    category: &str,
    intervals: &'a CategoryIntervals,
) -> &'a [(i64, i64)] {
    match category {
        "model" => &intervals.model,
        "tool" => &intervals.tool,
        "subagent" => &intervals.subagent,
        "context_assembly" => &intervals.context_assembly,
        "agent" => &intervals.agent,
        "waiting_user" => &intervals.waiting_user,
        "queue" => &intervals.queue,
        "environment_setup" => &intervals.environment_setup,
        _ => &intervals.other,
    }
}

fn round_share_percent(duration_ms: i64, observed_ms: i64) -> f64 {
    if observed_ms <= 0 {
        return 0.0;
    }
    ((duration_ms as f64 / observed_ms as f64) * 1000.0).round() / 10.0
}

/// Rank individual spans by their share of each category's exclusive time so
/// the top entries add up consistently with the triage summary.
fn latency_contributors(buckets: &[ActorBucket], observed_ms: i64) -> Vec<TimingContributor> {
    if observed_ms <= 0 {
        return Vec::new();
    }
    let mut ranked: Vec<&ActorBucket> = buckets.iter().collect();
    ranked.sort_by(|left, right| right.duration_ms.cmp(&left.duration_ms));
    ranked
        .into_iter()
        .take(MAX_CONTRIBUTORS)
        .enumerate()
        .map(|(rank, bucket)| TimingContributor {
            category: bucket.category,
            label: bucket.label.clone(),
            actor_id: bucket.actor_id.clone(),
            actor_type: bucket.actor_type.clone(),
            status: bucket.status.clone(),
            duration_ms: bucket.duration_ms,
            share_percent: round_share_percent(bucket.duration_ms, observed_ms),
            span_count: bucket.span_count,
            rank: rank + 1,
        })
        .collect()
}

fn is_actor_category(category: &str) -> bool {
    matches!(category, "agent" | "subagent" | "model" | "tool")
}

fn actor_role(category: &str) -> &'static str {
    match category {
        "agent" => "main_agent",
        "subagent" => "subagent",
        "model" => "model",
        "tool" => "tool",
        _ => "other",
    }
}

fn actor_category_rank(category: &str) -> u8 {
    match category {
        "agent" => 0,
        "subagent" => 1,
        "model" => 2,
        "tool" => 3,
        _ => 4,
    }
}

fn actor_role_rank(role: &str) -> u8 {
    match role {
        "main_agent" => 0,
        "subagent" => 1,
        "model" => 2,
        "tool" => 3,
        _ => 4,
    }
}

struct ActorAccumulator {
    actor_id: String,
    actor_type: String,
    label: String,
    status: String,
    duration_ms: i64,
    span_count: usize,
    categories: BTreeMap<&'static str, (i64, usize)>,
}

fn timing_actors(buckets: &[ActorBucket], observed_ms: i64) -> Vec<TimingActor> {
    if observed_ms <= 0 {
        return Vec::new();
    }
    let mut index: HashMap<(&str, &str), usize> = HashMap::new();
    let mut accumulators: Vec<ActorAccumulator> = Vec::new();
    for bucket in buckets
        .iter()
        .filter(|bucket| is_actor_category(bucket.category))
    {
        let key = (bucket.actor_id.as_str(), bucket.actor_type.as_str());
        if let Some(&position) = index.get(&key) {
            let actor = &mut accumulators[position];
            actor.duration_ms += bucket.duration_ms;
            actor.span_count += bucket.span_count;
            if actor.label.is_empty() {
                actor.label = bucket.label.clone();
            }
            if actor.status != "failed" && bucket.status == "failed" {
                actor.status = bucket.status.clone();
            }
            let category = actor.categories.entry(bucket.category).or_insert((0, 0));
            category.0 += bucket.duration_ms;
            category.1 += bucket.span_count;
        } else {
            let mut categories = BTreeMap::new();
            categories.insert(bucket.category, (bucket.duration_ms, bucket.span_count));
            index.insert(key, accumulators.len());
            accumulators.push(ActorAccumulator {
                actor_id: bucket.actor_id.clone(),
                actor_type: bucket.actor_type.clone(),
                label: bucket.label.clone(),
                status: bucket.status.clone(),
                duration_ms: bucket.duration_ms,
                span_count: bucket.span_count,
                categories,
            });
        }
    }
    let mut actors: Vec<TimingActor> = accumulators
        .into_iter()
        .map(|actor| {
            let mut categories: Vec<TimingActorCategory> = actor
                .categories
                .into_iter()
                .map(|(kind, (duration_ms, span_count))| TimingActorCategory {
                    kind,
                    duration_ms,
                    span_count,
                })
                .collect();
            categories.sort_by(|left, right| {
                right.duration_ms.cmp(&left.duration_ms).then_with(|| {
                    actor_category_rank(left.kind).cmp(&actor_category_rank(right.kind))
                })
            });
            let dominant = categories
                .first()
                .map(|category| category.kind)
                .unwrap_or("other");
            TimingActor {
                actor_id: actor.actor_id,
                actor_type: actor.actor_type,
                label: actor.label,
                role: actor_role(dominant),
                status: actor.status,
                duration_ms: actor.duration_ms,
                share_percent: round_share_percent(actor.duration_ms, observed_ms),
                span_count: actor.span_count,
                rank: 0,
                categories,
            }
        })
        .collect();
    actors.sort_by(|left, right| {
        right
            .duration_ms
            .cmp(&left.duration_ms)
            .then_with(|| actor_role_rank(left.role).cmp(&actor_role_rank(right.role)))
            .then_with(|| left.actor_id.cmp(&right.actor_id))
            .then_with(|| left.actor_type.cmp(&right.actor_type))
    });
    for (index, actor) in actors.iter_mut().enumerate() {
        actor.rank = index + 1;
    }
    actors
}

/// Heuristic bottleneck candidates with a concrete investigation hint. Only
/// categories with real samples produce insights; the thresholds are
/// percentage-of-observed-time gates so they scale with the session length.
fn latency_insights(
    contributors: &[TimingContributor],
    triage: &[TimingCategory],
    unobserved_ms: Option<i64>,
    wall_time_ms: Option<i64>,
) -> Vec<TimingInsight> {
    let category_ms = |kind: &str| {
        triage
            .iter()
            .find(|category| category.kind == kind)
            .map(|category| category.duration_ms)
            .unwrap_or(0)
    };
    let observed_ms = triage
        .iter()
        .filter(|category| category.kind != "gap")
        .map(|category| category.duration_ms)
        .sum::<i64>();
    let wall = wall_time_ms.unwrap_or(0);
    // Dominance heuristics are only meaningful when observed time covers a
    // reasonable part of the session; otherwise the unobserved-gap insight
    // is the actionable one.
    let dominance_meaningful =
        observed_ms > 0 && (wall <= 0 || observed_ms as f64 / wall as f64 >= 0.5);
    let mut insights: Vec<TimingInsight> = Vec::new();
    let unobserved = unobserved_ms.unwrap_or(0);
    if wall > 0 && unobserved > 0 && (unobserved as f64 / wall as f64) >= 0.3 {
        insights.push(TimingInsight {
            category: "gap",
            label: format!("{unobserved}ms without telemetry"),
            detail: format!(
                "{:.0}% of wall time has no span coverage",
                (unobserved as f64 / wall as f64) * 100.0
            ),
            suggestion: "unobserved_gap",
            rank: 0,
        });
    }
    if !dominance_meaningful {
        if insights.is_empty() {
            return Vec::new();
        }
        return finalize_insights(insights);
    }
    let share = |ms: i64| ms as f64 / observed_ms as f64;
    let top = contributors.first();
    if let Some(contributor) = top
        && contributor.duration_ms > 0
        && share(contributor.duration_ms) >= 0.3
    {
        let suggestion = match contributor.category {
            "model" => "model_dominates",
            "tool" => "tool_dominates",
            "context_assembly" => "context_assembly_dominates",
            "queue" => "queue_dominates",
            "environment_setup" => "environment_setup_dominates",
            "waiting_user" => "waiting_user_dominates",
            "subagent" => "subagent_dominates",
            _ => "agent_dominates",
        };
        insights.push(TimingInsight {
            category: contributor.category,
            label: contributor.label.clone(),
            detail: format!(
                "{}ms of exclusive time, {:.0}% of observed time",
                contributor.duration_ms, contributor.share_percent
            ),
            suggestion,
            rank: 0,
        });
    }
    let queue_ms = category_ms("queue");
    if queue_ms > 0 && share(queue_ms) >= 0.2 {
        insights.push(TimingInsight {
            category: "queue",
            label: format!("{queue_ms}ms queued before dispatch"),
            detail: "Queue time is a dispatch-side wait, not execution work".to_string(),
            suggestion: "queue_dominates",
            rank: 0,
        });
    }
    let context_ms = category_ms("context_assembly");
    if context_ms > 0 && share(context_ms) >= 0.25 {
        insights.push(TimingInsight {
            category: "context_assembly",
            label: format!("{context_ms}ms building context"),
            detail:
                "Context assembly covers attachment sync, message building, and agent construction"
                    .to_string(),
            suggestion: "context_assembly_dominates",
            rank: 0,
        });
    }
    finalize_insights(insights)
}

fn finalize_insights(mut insights: Vec<TimingInsight>) -> Vec<TimingInsight> {
    insights.truncate(MAX_INSIGHTS);
    insights
        .into_iter()
        .enumerate()
        .map(|(rank, mut insight)| {
            insight.rank = rank + 1;
            insight
        })
        .collect()
}

fn triage_categories(
    spans: &[SpanView],
    intervals: &CategoryIntervals,
    window: Option<(i64, i64)>,
) -> Vec<TimingCategory> {
    let mut categories = vec![
        category_with_samples(
            "model",
            union_ms(&intervals.model),
            model_sample_count(spans),
        ),
        category_with_samples(
            "tool",
            union_ms(&intervals.tool),
            sample_count(spans, &["tool"]),
        ),
        category_with_samples(
            "subagent",
            union_ms(&intervals.subagent),
            sample_count(spans, &["subagent"]),
        ),
        category_with_samples(
            "context_assembly",
            union_ms(&intervals.context_assembly),
            sample_count(spans, &["context_assembly"]),
        ),
        category_with_samples(
            "agent",
            union_ms(&intervals.agent),
            agent_self_sample_count(spans),
        ),
        category_with_samples(
            "waiting_user",
            union_ms(&intervals.waiting_user),
            sample_count(spans, &["waiting_user"]),
        ),
        category_with_samples(
            "queue",
            union_ms(&intervals.queue),
            sample_count(spans, &["queue"]),
        ),
        category_with_samples(
            "environment_setup",
            union_ms(&intervals.environment_setup),
            sample_count(spans, &["provision"]),
        ),
        category_with_samples(
            "other",
            union_ms(&intervals.other),
            other_sample_count(spans),
        ),
    ];
    let observed = union_ms(&clip_intervals(observable_intervals(spans, window), window));
    if let Some((start, end)) = window {
        let wall_time_ms = (end - start).max(0);
        categories.push(category("gap", (wall_time_ms - observed).max(0)));
    }
    categories
}

fn coverage_categories(spans: &[SpanView], window: Option<(i64, i64)>) -> Vec<TimingCategory> {
    let other_intervals = clip_intervals(other_intervals(spans, window), window);
    vec![
        category_with_samples(
            "model",
            union_ms(&clip_intervals(
                intervals_by_actor_types(spans, &["agent"], &["model"], window),
                window,
            )),
            model_sample_count(spans),
        ),
        category_with_samples(
            "context_assembly",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["context_assembly"], window),
                window,
            )),
            sample_count(spans, &["context_assembly"]),
        ),
        category_with_samples(
            "agent",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["agent", "subagent"], window),
                window,
            )),
            sample_count(spans, &["agent", "subagent"]),
        ),
        category_with_samples(
            "tool",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["tool"], window),
                window,
            )),
            sample_count(spans, &["tool"]),
        ),
        category_with_samples(
            "subagent",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["subagent"], window),
                window,
            )),
            sample_count(spans, &["subagent"]),
        ),
        category_with_samples(
            "waiting_user",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["waiting_user"], window),
                window,
            )),
            sample_count(spans, &["waiting_user"]),
        ),
        category_with_samples(
            "queue",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["queue"], window),
                window,
            )),
            sample_count(spans, &["queue"]),
        ),
        category_with_samples(
            "environment_setup",
            union_ms(&clip_intervals(
                intervals_by_kinds(spans, &["provision"], window),
                window,
            )),
            sample_count(spans, &["provision"]),
        ),
        category_with_samples(
            "other",
            union_ms(&other_intervals),
            other_sample_count(spans),
        ),
    ]
}

fn other_intervals(spans: &[SpanView], window: Option<(i64, i64)>) -> Vec<(i64, i64)> {
    spans
        .iter()
        .filter(|span| is_other_kind(&span.kind))
        .filter_map(|span| {
            let start = span.start_at_ms?;
            let end = span
                .end_at_ms
                .filter(|end| *end >= start)
                .or_else(|| span.duration_ms.map(|duration| start + duration))
                .unwrap_or_else(|| window.map(|(_, end)| end).unwrap_or(start));
            Some((start, end))
        })
        .collect()
}

fn is_other_kind(kind: &str) -> bool {
    !matches!(
        kind,
        "tool" | "subagent" | "agent" | "waiting_user" | "queue" | "provision" | "context_assembly"
    )
}

fn other_sample_count(spans: &[SpanView]) -> usize {
    spans
        .iter()
        .filter(|span| is_other_kind(&span.kind))
        .count()
}

fn category(kind: &'static str, duration_ms: i64) -> TimingCategory {
    TimingCategory {
        kind,
        duration_ms,
        sample_count: 0,
        observed: false,
    }
}

fn category_with_samples(
    kind: &'static str,
    duration_ms: i64,
    sample_count: usize,
) -> TimingCategory {
    TimingCategory {
        kind,
        duration_ms,
        sample_count,
        observed: sample_count > 0,
    }
}

fn sample_count(spans: &[SpanView], kinds: &[&str]) -> usize {
    spans
        .iter()
        .filter(|span| kinds.contains(&span.kind.as_str()))
        .count()
}

fn intervals_by_actor_types(
    spans: &[SpanView],
    kinds: &[&str],
    actor_types: &[&str],
    window: Option<(i64, i64)>,
) -> Vec<(i64, i64)> {
    spans
        .iter()
        .filter(|span| {
            kinds.contains(&span.kind.as_str()) && actor_types.contains(&span.actor_type.as_str())
        })
        .filter_map(|span| {
            let start = span.start_at_ms?;
            let end = span
                .end_at_ms
                .filter(|end| *end >= start)
                .or_else(|| span.duration_ms.map(|duration| start + duration))
                .unwrap_or_else(|| window.map(|(_, end)| end).unwrap_or(start));
            Some((start, end))
        })
        .collect()
}

fn model_sample_count(spans: &[SpanView]) -> usize {
    spans
        .iter()
        .filter(|span| span.kind == "agent" && span.actor_type == "model")
        .count()
}

fn agent_self_sample_count(spans: &[SpanView]) -> usize {
    spans
        .iter()
        .filter(|span| span.kind == "agent" && span.actor_type != "model")
        .count()
}

fn clip_intervals(intervals: Vec<(i64, i64)>, window: Option<(i64, i64)>) -> Vec<(i64, i64)> {
    let Some((window_start, window_end)) = window else {
        return intervals;
    };
    intervals
        .into_iter()
        .filter_map(|(start, end)| {
            let clipped_start = start.max(window_start);
            let clipped_end = end.min(window_end);
            (clipped_end > clipped_start).then_some((clipped_start, clipped_end))
        })
        .collect()
}

fn intervals_by_kinds(
    spans: &[SpanView],
    kinds: &[&str],
    window: Option<(i64, i64)>,
) -> Vec<(i64, i64)> {
    spans
        .iter()
        .filter(|span| kinds.contains(&span.kind.as_str()))
        .filter_map(|span| {
            let start = span.start_at_ms?;
            let end = span
                .end_at_ms
                .filter(|end| *end >= start)
                .or_else(|| span.duration_ms.map(|duration| start + duration))
                .unwrap_or_else(|| window.map(|(_, end)| end).unwrap_or(start));
            Some((start, end))
        })
        .collect()
}

fn merge_intervals(left: &[(i64, i64)], right: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut merged = left.to_vec();
    merged.extend_from_slice(right);
    merged.sort();
    normalized_intervals(&merged)
}

fn subtract_intervals(source: &[(i64, i64)], exclusions: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut remaining = normalized_intervals(source);
    for &(exclude_start, exclude_end) in normalized_intervals(exclusions).iter() {
        let mut next = Vec::with_capacity(remaining.len());
        for &(start, end) in remaining.iter() {
            if exclude_end <= start || end <= exclude_start {
                next.push((start, end));
                continue;
            }
            if start < exclude_start {
                next.push((start, exclude_start));
            }
            if exclude_end < end {
                next.push((exclude_end, end));
            }
        }
        remaining = next;
    }
    remaining
}

fn normalized_intervals(intervals: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut sorted = intervals.to_vec();
    sorted.sort();
    let mut normalized: Vec<(i64, i64)> = Vec::with_capacity(sorted.len());
    for (start, end) in sorted {
        if end <= start {
            continue;
        }
        match normalized.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => normalized.push((start, end)),
        }
    }
    normalized
}

fn observable_intervals(spans: &[SpanView], window: Option<(i64, i64)>) -> Vec<(i64, i64)> {
    spans
        .iter()
        .filter_map(|span| {
            let start = span.start_at_ms?;
            let end = span
                .end_at_ms
                .filter(|end| *end >= start)
                .or_else(|| span.duration_ms.map(|duration| start + duration))
                .unwrap_or_else(|| window.map(|(_, end)| end).unwrap_or(start));
            Some((start, end))
        })
        .collect()
}

fn union_ms(intervals: &[(i64, i64)]) -> i64 {
    normalized_intervals(intervals)
        .into_iter()
        .map(|(start, end)| end - start)
        .sum()
}

fn not_found() -> ApiError {
    ApiError {
        status: StatusCode::NOT_FOUND,
        detail: "Task not found".to_string(),
    }
}

fn dependency(operation: &'static str, error: brz_mysql::MysqlError) -> ApiError {
    tracing::error!(operation, %error, "[task_timing] database dependency failure");
    ApiError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        detail: "Internal server error".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn span(kind: &str, start: i64, end: i64) -> TimingSpanRow {
        TimingSpanRow {
            id: 1,
            subtask_id: None,
            parent_span_id: String::new(),
            span_id: format!("{kind}-{start}"),
            kind: kind.to_string(),
            actor_id: String::new(),
            actor_type: String::new(),
            actor_label: String::new(),
            status: "completed".to_string(),
            start_at_ms: Some(start),
            end_at_ms: Some(end),
            duration_ms: Some(end - start),
            clock: "executor".to_string(),
            source: "test".to_string(),
            metadata: brz_mysql::Json(json!({})),
        }
    }

    fn model_span(start: i64, end: i64) -> TimingSpanRow {
        let mut row = span("agent", start, end);
        row.actor_id = "provider/model".to_string();
        row.actor_type = "model".to_string();
        row.actor_label = "Model call: model".to_string();
        row
    }

    fn actor_span(
        kind: &str,
        actor_id: &str,
        actor_type: &str,
        label: &str,
        start: i64,
        end: i64,
    ) -> TimingSpanRow {
        let mut row = span(kind, start, end);
        row.span_id = format!("{kind}-{actor_id}-{start}-{end}");
        row.actor_id = actor_id.to_string();
        row.actor_type = actor_type.to_string();
        row.actor_label = label.to_string();
        row
    }

    fn turn_row(
        id: i64,
        role: &str,
        created_at: Option<i64>,
        completed_at: Option<i64>,
    ) -> TurnBoundaryRow {
        let timestamp = |value: i64| {
            chrono::DateTime::from_timestamp_millis(value)
                .map(|value| value.with_timezone(&chrono::Local).naive_local())
        };
        TurnBoundaryRow {
            id,
            role: role.to_string(),
            created_at: created_at.and_then(timestamp),
            completed_at: completed_at.and_then(timestamp),
        }
    }

    #[test]
    fn inferred_waiting_user_spans_fill_between_turns() {
        let mut rows = vec![span("agent", 0, 10), span("agent", 30, 40)];
        rows[0].subtask_id = Some(2);
        rows[1].subtask_id = Some(4);
        let turn_rows = vec![
            turn_row(1, "USER", Some(0), None),
            turn_row(2, "ASSISTANT", Some(0), Some(10)),
            turn_row(3, "USER", Some(20), None),
            turn_row(4, "ASSISTANT", Some(20), Some(40)),
        ];

        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(40)),
            rows,
            turn_rows,
            40,
        );

        let waiting = category(&response.triage, "waiting_user");
        assert_eq!(waiting.duration_ms, 10);
        assert_eq!(waiting.sample_count, 1);
        assert_eq!(response.unobserved_ms, Some(10));
    }

    #[test]
    fn turn_boundaries_statement_does_not_embed_line_continuations() {
        let sql = turn_boundaries_statement("subtasks");
        let normalized = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            normalized,
            "SELECT id, `role`, created_at, completed_at FROM subtasks WHERE task_id = ? AND status != 'DELETE' ORDER BY message_id ASC, created_at ASC, id ASC"
        );
        assert!(!sql.contains('\\'));
    }

    #[test]
    fn inferred_waiting_user_uses_latest_agent_end() {
        let mut first = span("agent", 0, 8);
        first.subtask_id = Some(2);
        let mut second = span("agent", 10, 12);
        second.subtask_id = Some(2);
        let turn_rows = vec![
            turn_row(1, "USER", Some(0), None),
            turn_row(2, "ASSISTANT", Some(0), Some(8)),
            turn_row(3, "USER", Some(20), None),
        ];

        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(20)),
            vec![first, second],
            turn_rows,
            20,
        );

        let waiting = category(&response.triage, "waiting_user");
        assert_eq!(waiting.duration_ms, 8);
        assert_eq!(waiting.sample_count, 1);
        assert_eq!(response.unobserved_ms, Some(2));
    }

    #[test]
    fn inferred_waiting_user_spans_do_not_duplicate_direct_samples() {
        let mut agent = span("agent", 0, 10);
        agent.subtask_id = Some(2);
        let mut waiting = span("waiting_user", 10, 20);
        waiting.subtask_id = Some(2);
        let turn_rows = vec![
            turn_row(1, "USER", Some(0), None),
            turn_row(2, "ASSISTANT", Some(0), Some(10)),
            turn_row(3, "USER", Some(20), None),
        ];

        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(20)),
            vec![agent, waiting],
            turn_rows,
            20,
        );

        let waiting = category(&response.triage, "waiting_user");
        assert_eq!(waiting.duration_ms, 10);
        assert_eq!(waiting.sample_count, 1);
        assert_eq!(response.unobserved_ms, Some(0));
    }
    fn session(start: Option<i64>, end: Option<i64>) -> SessionBoundaries {
        SessionBoundaries {
            start_at_ms: start,
            end_at_ms: end,
        }
    }

    fn task_row(
        status: &str,
        updated_at: Option<&str>,
        completed_at: Option<&str>,
    ) -> task_repo::TaskRow {
        task_repo::TaskRow {
            user_id: 7,
            json: brz_json::OpaqueJson::from(json!({})),
            created_at: None,
            status: Some(status.to_string()),
            status_updated_at: updated_at.map(str::to_string),
            completed_at: completed_at.map(str::to_string),
        }
    }

    fn category<'a>(categories: &'a [TimingCategory], kind: &str) -> &'a TimingCategory {
        categories
            .iter()
            .find(|category| category.kind == kind)
            .unwrap()
    }

    #[test]
    fn response_reports_explicit_observed_and_unobserved_ms() {
        let session = session(Some(0), Some(30));
        let rows = vec![span("agent", 5, 15), span("unknown", 18, 20)];

        let response = aggregate(1, 7, "COMPLETED", session, rows, Vec::new(), 30);

        assert_eq!(response.wall_time_ms, Some(30));
        assert_eq!(response.observed_ms, Some(12));
        assert_eq!(response.unobserved_ms, Some(18));
    }

    #[test]
    fn attribution_matrix_keeps_coverage_and_wall_time_invariants() {
        let rows = vec![
            span("agent", 0, 20),
            span("subagent", 5, 15),
            span("subagent", 16, 19),
            span("tool", 8, 12),
            span("tool", 16, 18),
            span("waiting_user", 18, 25),
            span("provision", 18, 22),
            span("unknown", 26, 28),
        ];
        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(30)),
            rows,
            Vec::new(),
            30,
        );
        let get = |kind: &str| category(&response.triage, kind).duration_ms;

        // Attribution is exclusive by specificity: tool > subagent > agent,
        // active work > waiting marker, then setup stages, then unknown kinds.
        assert_eq!(get("tool"), 6);
        assert_eq!(get("subagent"), 7);
        assert_eq!(get("agent"), 7);
        assert_eq!(get("waiting_user"), 5);
        assert_eq!(get("environment_setup"), 0);
        assert_eq!(get("other"), 2);
        assert_eq!(get("gap"), 3);

        let attributed = [
            "tool",
            "subagent",
            "agent",
            "waiting_user",
            "queue",
            "environment_setup",
            "other",
        ]
        .iter()
        .map(|kind| get(kind))
        .sum::<i64>();
        assert_eq!(attributed, response.observed_ms.unwrap());
        assert_eq!(attributed + get("gap"), response.wall_time_ms.unwrap());
    }

    #[test]
    fn attribution_clips_overlapping_windows_without_inventing_gap() {
        let rows = vec![
            span("agent", -5, 15),
            span("tool", 10, 25),
            span("waiting_user", 25, 35),
        ];
        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(20)),
            rows,
            Vec::new(),
            20,
        );
        let get = |kind: &str| category(&response.triage, kind).duration_ms;

        assert_eq!(get("tool"), 10);
        assert_eq!(get("agent"), 10);
        assert_eq!(get("waiting_user"), 0);
        assert_eq!(get("gap"), 0);
    }

    #[test]
    fn unknown_and_invalid_spans_do_not_change_wall_time_invariants() {
        let mut invalid = span("unknown", 10, 5);
        invalid.end_at_ms = Some(5);
        invalid.duration_ms = Some(-5);
        let mut no_start = span("agent", 0, 10);
        no_start.start_at_ms = None;
        no_start.duration_ms = Some(10);
        let rows = vec![span("agent", 0, 20), invalid, no_start];
        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(20)),
            rows,
            Vec::new(),
            20,
        );
        let get = |kind: &str| category(&response.triage, kind).duration_ms;

        assert_eq!(get("agent"), 20);
        assert_eq!(get("other"), 0);
        assert_eq!(get("gap"), 0);
        assert_eq!(response.observed_ms, Some(20));
    }

    #[test]
    fn terminal_task_without_boundary_does_not_extend_to_request_time() {
        let rows = vec![span("agent", 20, 50)];
        let first = aggregate(
            1,
            7,
            "FAILED",
            session(Some(10), None),
            rows.clone(),
            Vec::new(),
            1_000,
        );
        let second = aggregate(
            1,
            7,
            "FAILED",
            session(Some(10), None),
            rows,
            Vec::new(),
            2_000,
        );

        assert_eq!(first.wall_time_ms, Some(40));
        assert_eq!(second.wall_time_ms, Some(40));
    }

    #[test]
    fn parallel_spans_do_not_double_wall_time() {
        let rows = vec![span("subagent", 0, 10), span("subagent", 0, 10)];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);
        let subagent = response
            .coverage
            .iter()
            .find(|item| item.kind == "subagent")
            .unwrap();
        assert_eq!(subagent.duration_ms, 10);
    }

    #[test]
    fn triage_separates_tool_and_agent() {
        let rows = vec![span("agent", 0, 20), span("tool", 5, 15)];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);
        assert_eq!(response.wall_time_ms, Some(20));
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };
        assert_eq!(get("tool"), 10);
        assert_eq!(get("agent"), 10);
        assert_eq!(get("gap"), 0);
    }

    #[test]
    fn triage_separates_model_call_from_agent_self_time() {
        let rows = vec![
            span("agent", 0, 20),
            model_span(4, 12),
            span("tool", 14, 18),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };

        assert_eq!(get("model"), 8);
        assert_eq!(get("tool"), 4);
        assert_eq!(get("agent"), 8);
        assert_eq!(get("gap"), 0);
    }

    #[test]
    fn triage_separates_context_assembly_from_agent_self_time() {
        let rows = vec![
            span("agent", 0, 20),
            span("context_assembly", 0, 6),
            model_span(8, 12),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);
        let get = |kind: &str| category(&response.triage, kind).duration_ms;

        assert_eq!(get("context_assembly"), 6);
        assert_eq!(get("model"), 4);
        assert_eq!(get("agent"), 10);
    }

    #[test]
    fn triage_separates_queue_from_environment_setup() {
        let rows = vec![span("queue", 0, 3), span("provision", 3, 8)];
        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(8)),
            rows,
            Vec::new(),
            8,
        );
        let get = |kind: &str| category(&response.triage, kind).duration_ms;

        assert_eq!(get("queue"), 3);
        assert_eq!(get("environment_setup"), 5);
        assert_eq!(get("gap"), 0);
    }

    #[test]
    fn triage_categories_do_not_double_overlap() {
        let rows = vec![
            span("agent", 0, 20),
            span("subagent", 5, 15),
            span("tool", 6, 10),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };
        assert_eq!(get("tool"), 4);
        assert_eq!(get("subagent"), 6);
        assert_eq!(get("agent"), 10);
        assert_eq!(get("gap"), 0);
    }

    #[test]
    fn task_boundaries_define_session_wall_time() {
        let rows = vec![span("agent", 20, 50), span("tool", 0, 30)];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), Some(100)),
            rows,
            Vec::new(),
            1_000,
        );
        assert_eq!(response.wall_time_ms, Some(90));
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };
        assert_eq!(get("tool"), 20);
        assert_eq!(get("agent"), 20);
        let gap = response
            .triage
            .iter()
            .find(|item| item.kind == "gap")
            .unwrap();
        assert_eq!(gap.duration_ms, 50);
    }

    #[test]
    fn running_task_uses_creation_time_as_start() {
        let rows = vec![span("agent", 20, 50)];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), None),
            rows,
            Vec::new(),
            100,
        );
        assert_eq!(response.wall_time_ms, Some(90));
    }

    #[test]
    fn running_task_wall_time_grows_to_the_request_time() {
        let rows = vec![span("agent", 20, 50)];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), None),
            rows,
            Vec::new(),
            1_000,
        );
        assert_eq!(response.wall_time_ms, Some(990));
    }

    #[test]
    fn running_task_open_spans_cover_until_the_request_time() {
        let mut open = span("agent", 20, 50);
        open.end_at_ms = None;
        open.duration_ms = None;
        let rows = vec![open];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), None),
            rows,
            Vec::new(),
            1_000,
        );
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };
        assert_eq!(get("agent"), 980);
        assert_eq!(get("gap"), 10);
    }

    #[test]
    fn resumed_environment_setup_excludes_waiting_user_overlap() {
        let rows = vec![span("waiting_user", 10, 20), span("provision", 10, 20)];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), Some(20)),
            rows,
            Vec::new(),
            1_000,
        );
        let get = |kind: &str| {
            response
                .triage
                .iter()
                .find(|item| item.kind == kind)
                .unwrap()
                .duration_ms
        };
        assert_eq!(get("waiting_user"), 10);
        assert_eq!(get("environment_setup"), 0);
    }

    #[test]
    fn completed_task_uses_completed_at_boundary() {
        let task = task_row(
            "COMPLETED",
            Some("2026-11-20T12:30:00.000000"),
            Some("2026-11-20T12:00:00.000000"),
        );
        let boundaries = SessionBoundaries::from_task_row(&task);
        let completed_at = crd_timestamp_ms("2026-11-20T12:00:00.000000").unwrap();

        assert_eq!(boundaries.end_at_ms, Some(completed_at));
    }

    #[test]
    fn terminal_task_without_completed_at_uses_status_updated_at() {
        for status in ["FAILED", "CANCELLED", "DELETE"] {
            let task = task_row(status, Some("2026-11-20T12:30:00.000000"), None);
            let boundaries = SessionBoundaries::from_task_row(&task);

            assert_eq!(
                boundaries.end_at_ms,
                crd_timestamp_ms("2026-11-20T12:30:00.000000"),
                "{status}"
            );
        }
    }

    #[test]
    fn running_task_has_no_persisted_session_end() {
        let task = task_row("RUNNING", Some("2026-11-20T12:30:00.000000"), None);

        assert_eq!(SessionBoundaries::from_task_row(&task).end_at_ms, None);
    }

    #[test]
    fn category_without_samples_is_not_observed() {
        let rows = vec![span("agent", 20, 50)];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), None),
            rows,
            Vec::new(),
            1_000,
        );
        let tool = category(&response.triage, "tool");

        assert_eq!(tool.duration_ms, 0);
        assert_eq!(tool.sample_count, 0);
        assert!(!tool.observed);
    }

    #[test]
    fn category_sample_count_counts_matching_spans() {
        let rows = vec![
            span("tool", 20, 30),
            span("tool", 40, 50),
            span("agent", 20, 50),
        ];
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(10), None),
            rows,
            Vec::new(),
            1_000,
        );
        let tool = category(&response.coverage, "tool");

        assert_eq!(tool.sample_count, 2);
        assert_eq!(tool.duration_ms, 20);
        assert!(tool.observed);
    }

    #[test]
    fn terminal_task_wall_time_is_stable_across_requests() {
        let rows = vec![span("agent", 20, 50)];
        let session = SessionBoundaries::from_task_row(&task_row(
            "FAILED",
            Some("2026-11-20T12:30:00.000000"),
            None,
        ));
        let first = aggregate(
            1,
            7,
            "FAILED",
            session.clone(),
            rows.clone(),
            Vec::new(),
            1_000,
        );
        let second = aggregate(1, 7, "FAILED", session, rows, Vec::new(), 2_000);

        assert_eq!(first.wall_time_ms, second.wall_time_ms);
        assert_eq!(first.session_end_at_ms, second.session_end_at_ms);
    }

    #[test]
    fn contributors_rank_exclusive_category_time() {
        let rows = vec![
            span("agent", 0, 20),
            span("context_assembly", 0, 6),
            model_span(8, 12),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 20);

        assert_eq!(response.contributors.len(), 3);
        let first = &response.contributors[0];
        assert_eq!(first.rank, 1);
        assert_eq!(first.category, "agent");
        assert_eq!(first.duration_ms, 10);
        let context = response
            .contributors
            .iter()
            .find(|contributor| contributor.category == "context_assembly")
            .unwrap();
        assert_eq!(context.duration_ms, 6);
        let model = response
            .contributors
            .iter()
            .find(|contributor| contributor.category == "model")
            .unwrap();
        assert_eq!(model.duration_ms, 4);
        assert_eq!(model.actor_type, "model");
        // Shares are computed against observed time, never above 100%.
        assert!(
            response
                .contributors
                .iter()
                .all(|contributor| contributor.share_percent <= 100.0)
        );
    }

    #[test]
    fn contributors_collapse_repeated_actor_calls() {
        let rows = vec![span("agent", 0, 30), model_span(2, 10), model_span(15, 25)];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 30);

        let model = response
            .contributors
            .iter()
            .find(|contributor| contributor.category == "model")
            .unwrap();
        assert_eq!(model.span_count, 2);
        assert_eq!(model.duration_ms, 18);
        assert_eq!(model.actor_id, "provider/model");
    }

    #[test]
    fn contributors_cap_ranked_entries() {
        let mut rows = vec![span("agent", 0, 10)];
        for index in 0..7 {
            let mut tool = span("tool", 20 + index * 10, 28 + index * 10);
            tool.actor_id = format!("tool-{index}");
            tool.actor_label = format!("Tool call {index}");
            rows.push(tool);
        }
        let response = aggregate(
            1,
            7,
            "RUNNING",
            session(Some(0), Some(90)),
            rows,
            Vec::new(),
            90,
        );

        assert_eq!(response.contributors.len(), 6);
        assert!(
            response
                .contributors
                .iter()
                .all(|contributor| contributor.rank >= 1 && contributor.rank <= 6)
        );
    }

    #[test]
    fn actors_exclude_task_stages_and_cover_serial_time() {
        let rows = vec![
            actor_span("agent", "main", "runtime", "Main execution", 0, 50),
            actor_span(
                "context_assembly",
                "context",
                "runtime",
                "Context assembly",
                0,
                5,
            ),
            actor_span(
                "agent",
                "provider/model",
                "model",
                "Model call: model",
                5,
                20,
            ),
            actor_span("tool", "tool-a", "tool", "pnpm", 20, 25),
            actor_span("subagent", "worker-1", "subagent", "worker-1", 30, 45),
            actor_span("tool", "tool-b", "tool", "git", 35, 40),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 50);
        let observed = response.observed_ms.unwrap();
        let participant_sum: i64 = response.actors.iter().map(|actor| actor.duration_ms).sum();
        let stage_sum: i64 = response
            .triage
            .iter()
            .filter(|category| {
                matches!(
                    category.kind,
                    "context_assembly" | "waiting_user" | "queue" | "environment_setup" | "other"
                )
            })
            .map(|category| category.duration_ms)
            .sum();
        assert_eq!(participant_sum + stage_sum, observed);
        assert_eq!(response.actors.len(), 5);
        assert!(
            response
                .actors
                .iter()
                .all(|actor| actor.actor_id != "context")
        );

        let main = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "main")
            .unwrap();
        assert_eq!(main.role, "main_agent");
        assert_eq!(main.duration_ms, 10);
        assert_eq!(main.categories[0].kind, "agent");

        let model = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "provider/model")
            .unwrap();
        assert_eq!(model.role, "model");
        assert_eq!(model.duration_ms, 15);

        let subagent = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "worker-1")
            .unwrap();
        assert_eq!(subagent.role, "subagent");
        assert_eq!(subagent.duration_ms, 10);
    }

    #[test]
    fn actors_keep_parallel_subagent_busy_time_independent() {
        let rows = vec![
            actor_span("agent", "main", "runtime", "Main", 0, 15),
            actor_span("subagent", "worker-a", "subagent", "Worker A", 0, 10),
            actor_span("subagent", "worker-b", "subagent", "Worker B", 0, 10),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 15);
        let subagent_category = response
            .triage
            .iter()
            .find(|category| category.kind == "subagent")
            .unwrap();
        assert_eq!(subagent_category.duration_ms, 10);

        let worker_a = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "worker-a")
            .unwrap();
        let worker_b = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "worker-b")
            .unwrap();
        assert_eq!(worker_a.duration_ms, 10);
        assert_eq!(worker_b.duration_ms, 10);
        assert_eq!(worker_a.role, "subagent");
        assert!(worker_a.share_percent <= 100.0);
        // Actor rows are real busy time. Parallel rows are intentionally not
        // additive, while the triage category above remains a union.
        let actor_sum: i64 = response.actors.iter().map(|actor| actor.duration_ms).sum();
        assert_eq!(actor_sum, 25);
        assert!(actor_sum > response.observed_ms.unwrap());
    }

    #[test]
    fn triage_categories_partition_observed_time() {
        let rows = vec![
            actor_span("agent", "main", "runtime", "Main", 0, 10),
            actor_span(
                "context_assembly",
                "context",
                "runtime",
                "Context assembly",
                0,
                2,
            ),
            actor_span(
                "agent",
                "provider/model",
                "model",
                "Model call: model",
                2,
                8,
            ),
            actor_span("subagent", "worker", "subagent", "Worker", 8, 10),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 10);
        let category_sum: i64 = response
            .triage
            .iter()
            .filter(|category| category.kind != "gap")
            .map(|category| category.duration_ms)
            .sum();
        assert_eq!(category_sum, response.observed_ms.unwrap());
    }

    #[test]
    fn actors_derive_role_from_dominant_category() {
        let rows = vec![
            actor_span("agent", "shared", "custom", "Shared", 0, 30),
            actor_span("tool", "shared", "custom", "Shared tool", 5, 15),
        ];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 30);
        let actor = response
            .actors
            .iter()
            .find(|actor| actor.actor_id == "shared")
            .unwrap();
        assert_eq!(actor.role, "main_agent");
        assert_eq!(actor.duration_ms, 30);
        assert_eq!(actor.categories.len(), 2);
        assert_eq!(actor.categories[0].kind, "agent");
        assert_eq!(actor.categories[0].duration_ms, 20);
        assert_eq!(actor.categories[1].kind, "tool");
        assert_eq!(actor.categories[1].duration_ms, 10);
    }

    #[test]
    fn insights_flag_dominant_category_and_unobserved_gap() {
        let rows = vec![span("agent", 0, 4)];
        let response = aggregate(
            1,
            7,
            "COMPLETED",
            session(Some(0), Some(10)),
            rows,
            Vec::new(),
            10,
        );

        assert!(
            response
                .insights
                .iter()
                .any(|insight| insight.suggestion == "unobserved_gap")
        );
        // A 4ms agent window inside a 10ms session is not dominant.
        assert!(
            !response
                .insights
                .iter()
                .any(|insight| insight.suggestion == "agent_dominates")
        );
    }

    #[test]
    fn insights_flag_dominant_model_contributor() {
        let rows = vec![span("agent", 0, 40), model_span(2, 38)];
        let response = aggregate(1, 7, "RUNNING", session(None, None), rows, Vec::new(), 40);

        assert!(
            response
                .insights
                .iter()
                .any(|insight| insight.suggestion == "model_dominates")
        );
    }
}
