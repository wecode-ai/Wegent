// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    cell::OnceCell,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    path::PathBuf,
    str::FromStr,
    sync::{Arc, Mutex, OnceLock, Weak},
};

use chrono::{DateTime, Datelike, Duration, Utc};
use chrono_tz::Tz;
use cron::Schedule as CronSchedule;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

mod stand_in_memory;
mod stand_in_review;
pub use stand_in_memory::{memory_review, MEMORY_REVIEW_INSTRUCTIONS, MEMORY_REVIEW_TEMPLATE};
pub use stand_in_review::{weekly_review, WEEKLY_REVIEW_INSTRUCTIONS, WEEKLY_REVIEW_TEMPLATE};

const AUTOMATION_STORE_VERSION: u64 = 2;
const DEFAULT_TIMEZONE: &str = "UTC";
const MAX_RUNS_PER_AUTOMATION: usize = 100;
type SharedAutomationState = Arc<Mutex<AutomationState>>;
type AutomationStateRegistry = Mutex<HashMap<PathBuf, Weak<Mutex<AutomationState>>>>;

static AUTOMATION_STATE_REGISTRY: OnceLock<AutomationStateRegistry> = OnceLock::new();

#[derive(Clone)]
pub struct AutomationStore {
    path: PathBuf,
    state: Arc<Mutex<AutomationState>>,
    scope: ScheduleScope,
}

#[derive(Clone, Copy)]
enum ScheduleScope {
    Runtime,
    Personal,
    Calendar(i64),
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct AutomationState {
    version: u64,
    automations: HashMap<String, Automation>,
    runs: Vec<StoredRun>,
    #[serde(skip)]
    run_positions: BTreeMap<String, usize>,
    #[serde(skip)]
    calendar_index: OnceCell<Arc<CalendarIndex>>,
    #[serde(skip)]
    restored_active_run_ids: HashSet<String>,
    #[serde(skip)]
    interrupted_run_ids: HashSet<String>,
    stand_in_onboarding: HashMap<i64, Value>,
    stand_in_memory_initialized: std::collections::HashSet<i64>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pending_memory_evaluations: BTreeMap<i64, BTreeSet<String>>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(transparent)]
struct StoredRun {
    run: AutomationRun,
    #[serde(skip)]
    position: usize,
}

impl AutomationState {
    fn push_run(&mut self, run: AutomationRun) {
        self.calendar_index.take();
        let position = self.runs.len();
        self.run_positions.insert(run.id.clone(), position);
        self.runs.push(StoredRun { run, position });
    }
}

#[derive(Default)]
struct CalendarIndex {
    by_owner: HashMap<i64, Vec<String>>,
    runs_by_automation: HashMap<String, Vec<usize>>,
}

impl AutomationState {
    fn calendar_index(&self) -> &CalendarIndex {
        self.calendar_index.get_or_init(|| {
            let mut index = CalendarIndex::default();
            for item in self.automations.values() {
                if let Some(owner) = item.task_request["standInOwner"]["userId"].as_i64() {
                    index
                        .by_owner
                        .entry(owner)
                        .or_default()
                        .push(item.id.clone());
                }
            }
            for (position, stored) in self.runs.iter().enumerate() {
                let run = &stored.run;
                if run.coordination.is_some() {
                    index
                        .runs_by_automation
                        .entry(run.automation_id.clone())
                        .or_default()
                        .push(position);
                }
            }
            Arc::new(index)
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub version: u64,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub prompt: String,
    pub schedule: AutomationSchedule,
    #[serde(default = "default_timezone")]
    pub timezone: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub conversation_mode: ConversationMode,
    #[serde(default)]
    pub notification_policy: NotificationPolicy,
    #[serde(default)]
    pub task_request: Value,
    #[serde(default)]
    pub task_payload: Value,
    #[serde(default)]
    pub continuation_payload: Option<Value>,
    #[serde(default)]
    pub next_run_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_run_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AutomationSchedule {
    Cron {
        expression: String,
        #[serde(default, rename = "workdayOnly", skip_serializing_if = "is_false")]
        workday_only: bool,
    },
    Interval {
        value: i64,
        unit: IntervalUnit,
    },
    OneTime {
        execute_at: DateTime<Utc>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum IntervalUnit {
    Minutes,
    Hours,
    Days,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationMode {
    #[default]
    Independent,
    ContinueThread,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationPolicy {
    #[default]
    AllRuns,
    AttentionOnly,
    Never,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: String,
    pub automation_id: String,
    pub scheduled_for: DateTime<Utc>,
    pub trigger: String,
    pub status: AutomationRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_mode: Option<ConversationMode>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordination: Option<ArrangementBinding>,
}

impl AutomationRun {
    pub fn independent_task_id(&self, started_at: DateTime<Utc>) -> String {
        format!(
            "{}{}",
            self.independent_task_prefix(),
            started_at.timestamp_millis()
        )
    }

    fn independent_task_prefix(&self) -> String {
        let prefix = self.automation_id.chars().take(8).collect::<String>();
        format!("automation-{prefix}-")
    }

    fn owns_task_for_goal_recovery(&self) -> bool {
        if let Some(mode) = self.conversation_mode {
            return matches!(mode, ConversationMode::Independent);
        }
        // Older records did not capture the mode. Earlier tasks with the same
        // prefix could be targets of a later thread continuation.
        let prefix = self.independent_task_prefix();
        self.task_id
            .as_deref()
            .and_then(|task_id| task_id.strip_prefix(&prefix))
            .and_then(|timestamp| timestamp.parse::<i64>().ok())
            .is_some_and(|timestamp| {
                (self.created_at.timestamp_millis()..=self.updated_at.timestamp_millis())
                    .contains(&timestamp)
            })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrangementBinding {
    pub user_id: i64,
    pub role_id: String,
    pub automation_version: u64,
    pub task_id: String,
}

impl ArrangementBinding {
    fn from_automation(automation: &Automation, run_id: &str) -> Option<Self> {
        let owner = &automation.task_request["standInOwner"];
        let user_id = owner["userId"].as_i64().filter(|user| *user >= 0)?;
        let task_id = match automation.conversation_mode {
            ConversationMode::Independent => format!("stand-in-arrangement-{user_id}-{run_id}"),
            ConversationMode::ContinueThread => {
                let payload = automation
                    .continuation_payload
                    .as_ref()
                    .unwrap_or(&automation.task_payload);
                payload
                    .get("taskId")
                    .or_else(|| payload.get("task_id"))
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())?
                    .to_owned()
            }
        };
        Some(Self {
            user_id,
            role_id: owner["roleId"]
                .as_str()
                .filter(|role| !role.is_empty())?
                .into(),
            automation_version: automation.version,
            task_id,
        })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Skipped,
    NeedsAttention,
    Cancelled,
}

impl AutomationStore {
    pub fn new(path: PathBuf) -> Self {
        let state = shared_state(&path);
        Self {
            path,
            state,
            scope: ScheduleScope::Runtime,
        }
    }

    /// Scope remote operations to the verified owner's assistant calendars.
    pub fn for_assistant_calendar(&self, owner: i64) -> Self {
        Self {
            scope: ScheduleScope::Calendar(owner),
            ..self.clone()
        }
    }

    /// Assistant calendars must use the verified role's calendar operations.
    pub fn for_personal_automations(&self) -> Self {
        Self {
            scope: ScheduleScope::Personal,
            ..self.clone()
        }
    }

    fn permits(&self, automation: &Automation) -> bool {
        match self.scope {
            ScheduleScope::Runtime => true,
            ScheduleScope::Personal => !automation.task_request["standInOwner"].is_object(),
            ScheduleScope::Calendar(owner) => {
                let identity = &automation.task_request["standInOwner"];
                automation.task_request["standInCalendar"].is_object()
                    && identity["userId"].as_i64() == Some(owner)
                    && identity["roleId"].as_str().is_some_and(|id| !id.is_empty())
                    && matches!(automation.conversation_mode, ConversationMode::Independent)
                    && automation.continuation_payload.is_none()
            }
        }
    }

    fn require_permitted(&self, automation: &Automation) -> Result<(), String> {
        self.permits(automation)
            .then_some(())
            .ok_or_else(|| "automation not found".to_owned())
    }

    pub fn list(&self) -> Vec<Automation> {
        let Ok(state) = self.state.lock() else {
            return Vec::new();
        };
        let mut items: Vec<_> = if let ScheduleScope::Calendar(owner) = self.scope {
            state
                .calendar_index()
                .by_owner
                .get(&owner)
                .into_iter()
                .flatten()
                .filter_map(|id| state.automations.get(id))
                .filter(|item| self.permits(item))
                .cloned()
                .collect()
        } else {
            state
                .automations
                .values()
                .filter(|entry| self.permits(entry))
                .cloned()
                .collect()
        };
        items.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
        items
    }

    pub fn get(&self, automation_id: &str) -> Option<Automation> {
        self.state
            .lock()
            .ok()?
            .automations
            .get(automation_id)
            .filter(|item| self.permits(item))
            .cloned()
    }

    pub fn create(&self, mut automation: Automation) -> Result<Automation, String> {
        self.require_permitted(&automation)?;
        validate_automation(&automation)?;
        let now = Utc::now();
        if automation.id.trim().is_empty() {
            automation.id = Uuid::new_v4().to_string();
        }
        automation.version = 1;
        automation.created_at = now;
        automation.updated_at = now;
        automation.next_run_at = if automation.enabled {
            initial_next_run_checked(&automation.schedule, &automation.timezone, now)?
        } else {
            None
        };
        let mut state = self.lock_state()?;
        if state.automations.contains_key(&automation.id) {
            return Err("automation already exists".to_owned());
        }
        if stand_in_review::duplicate_review(&state, &automation) {
            return Err("This stand-in review template already exists for the account".into());
        }
        state.calendar_index.take();
        state
            .automations
            .insert(automation.id.clone(), automation.clone());
        self.write_state(&state)?;
        Ok(automation)
    }

    pub fn update(&self, automation: Automation) -> Result<Automation, String> {
        self.require_permitted(&automation)?;
        validate_automation(&automation)?;
        let mut state = self.lock_state()?;
        if stand_in_review::duplicate_review(&state, &automation) {
            return Err("This stand-in review template already exists for the account".into());
        }
        let existing = state
            .automations
            .get(&automation.id)
            .filter(|item| self.permits(item))
            .cloned()
            .ok_or_else(|| "automation not found".to_owned())?;
        if existing.version != automation.version {
            return Err("automation version conflict".to_owned());
        }
        let now = Utc::now();
        let mut next = automation;
        next.version += 1;
        next.created_at = existing.created_at;
        next.updated_at = now;
        next.next_run_at = if !next.enabled {
            None
        } else if next.enabled == existing.enabled
            && next.schedule == existing.schedule
            && next.timezone == existing.timezone
        {
            existing.next_run_at
        } else {
            initial_next_run_checked(&next.schedule, &next.timezone, now)?
        };
        if existing.task_request["standInOwner"]["userId"]
            != next.task_request["standInOwner"]["userId"]
        {
            state.calendar_index.take();
        }
        state.automations.insert(next.id.clone(), next.clone());
        if let Err(error) = self.write_state(&state) {
            state.automations.insert(existing.id.clone(), existing);
            return Err(error);
        }
        Ok(next)
    }

    pub fn delete(&self, automation_id: &str) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        if let Some(item) = state.automations.get(automation_id) {
            self.require_permitted(item)?;
        }
        let Some(existing) = state.automations.remove(automation_id) else {
            return Ok(false);
        };
        state.calendar_index.take();
        if let Err(error) = self.write_state(&state) {
            state.automations.insert(automation_id.to_owned(), existing);
            return Err(error);
        }
        Ok(true)
    }

    pub fn toggle(&self, automation_id: &str, enabled: bool) -> Result<Automation, String> {
        let automation = self
            .get(automation_id)
            .ok_or_else(|| "automation not found".to_owned())?;
        self.update(Automation {
            enabled,
            ..automation
        })
    }

    pub fn due(&self, now: DateTime<Utc>) -> Result<Vec<(Automation, AutomationRun)>, String> {
        let mut state = self.lock_state()?;
        self.persist_interrupted_runs(&mut state)?;
        let mut due = Vec::new();
        let automation_ids = state.automations.keys().cloned().collect::<Vec<_>>();
        for automation_id in automation_ids {
            let Some(existing) = state.automations.get(&automation_id).cloned() else {
                continue;
            };
            let automation = existing;
            if !automation.enabled {
                continue;
            }
            let Some(scheduled_for) = automation.next_run_at else {
                continue;
            };
            if scheduled_for > now {
                continue;
            }
            let active_count = state
                .runs
                .iter()
                .map(|stored| &stored.run)
                .filter(|run| {
                    run.automation_id == automation_id
                        && matches!(
                            run.status,
                            AutomationRunStatus::Pending | AutomationRunStatus::Running
                        )
                })
                .count();
            let calendar = automation.task_request["standInCalendar"].is_object();
            // Backpressure preserves queued occurrences and their next due time.
            if calendar && active_count >= MAX_RUNS_PER_AUTOMATION {
                continue;
            }
            let active = active_count > 0;
            let missed = scheduled_for + Duration::minutes(1) < now;
            let next = next_run_after_checked(&automation.schedule, &automation.timezone, now);
            let dispatch_error = scheduled_dispatch_allowed(&automation.schedule, now)
                .and_then(|allowed| {
                    allowed
                        .then_some(())
                        .ok_or_else(|| "scheduled execution skipped on a China non-workday".into())
                })
                .err()
                .or_else(|| next.as_ref().err().cloned());
            if next.is_err()
                && automation
                    .last_run_at
                    .is_some_and(|last| last.date_naive() == now.date_naive())
            {
                continue;
            }
            let status = if dispatch_error.is_some()
                || (active && !automation.task_request["standInCalendar"].is_object())
                || (missed
                    && !automation.task_request["standInOwner"].is_object()
                    && !matches!(automation.schedule, AutomationSchedule::OneTime { .. }))
            {
                AutomationRunStatus::Skipped
            } else {
                AutomationRunStatus::Pending
            };
            let run_id = Uuid::new_v4().to_string();
            let coordination = ArrangementBinding::from_automation(&automation, &run_id);
            let run = AutomationRun {
                id: run_id,
                automation_id: automation_id.clone(),
                scheduled_for,
                trigger: "scheduled".to_owned(),
                status,
                conversation_mode: Some(automation.conversation_mode),
                task_id: None,
                error: if dispatch_error.is_some() {
                    dispatch_error
                } else if status == AutomationRunStatus::Skipped && active {
                    Some("previous automation run is still active".to_owned())
                } else if status == AutomationRunStatus::Skipped {
                    Some("scheduled time was missed while Wework was not running".to_owned())
                } else {
                    None
                },
                created_at: now,
                updated_at: now,
                coordination,
            };
            let mut updated = automation.clone();
            updated.last_run_at = Some(now);
            updated.updated_at = now;
            if matches!(updated.schedule, AutomationSchedule::OneTime { .. }) {
                updated.enabled = false;
                updated.next_run_at = None;
            } else {
                // Retain the due timestamp on error so an updated calendar can resume this item.
                if let Ok(next) = next {
                    updated.next_run_at = next;
                }
            }
            state.automations.insert(automation_id, updated.clone());
            state.push_run(run.clone());
            if status == AutomationRunStatus::Pending {
                due.push((updated, run));
            }
        }
        prune_runs(&mut state);
        self.write_state(&state)?;
        Ok(due)
    }

    pub fn start_manual_run(
        &self,
        automation_id: &str,
    ) -> Result<(Automation, AutomationRun), String> {
        let now = Utc::now();
        let mut state = self.lock_state()?;
        let automation = state
            .automations
            .get(automation_id)
            .filter(|item| self.permits(item))
            .cloned()
            .ok_or_else(|| "automation not found".to_owned())?;
        self.persist_interrupted_runs(&mut state)?;
        let active = state.runs.iter().map(|stored| &stored.run).any(|run| {
            run.automation_id == automation_id
                && matches!(
                    run.status,
                    AutomationRunStatus::Pending | AutomationRunStatus::Running
                )
        });
        let run_id = Uuid::new_v4().to_string();
        let coordination = ArrangementBinding::from_automation(&automation, &run_id);
        let run = AutomationRun {
            id: run_id,
            automation_id: automation.id.clone(),
            scheduled_for: now,
            trigger: "manual".to_owned(),
            status: if active {
                AutomationRunStatus::Skipped
            } else {
                AutomationRunStatus::Pending
            },
            conversation_mode: Some(automation.conversation_mode),
            task_id: None,
            error: active.then(|| "previous automation run is still active".to_owned()),
            created_at: now,
            updated_at: now,
            coordination,
        };
        state.push_run(run.clone());
        prune_runs(&mut state);
        self.write_state(&state)?;
        Ok((automation, run))
    }

    pub fn mark_running(&self, run_id: &str, task_id: String) -> Result<(), String> {
        self.update_run(run_id, |run| {
            run.task_id = Some(task_id);
            if matches!(
                run.status,
                AutomationRunStatus::Pending | AutomationRunStatus::Running
            ) {
                run.status = AutomationRunStatus::Running;
                run.error = None;
            }
        })
    }

    pub fn mark_failed(&self, run_id: &str, error: String) -> Result<(), String> {
        self.update_run(run_id, |run| {
            run.status = AutomationRunStatus::Failed;
            run.error = Some(error);
        })
    }

    pub fn allow_dispatch(
        &self,
        automation: &Automation,
        run: &AutomationRun,
        now: DateTime<Utc>,
    ) -> Result<bool, String> {
        if run.trigger == "manual" {
            return Ok(true);
        }
        match scheduled_dispatch_allowed(&automation.schedule, now) {
            Ok(true) => Ok(true),
            result => {
                let error = result
                    .err()
                    .unwrap_or_else(|| "scheduled execution skipped on a China non-workday".into());
                self.update_run(&run.id, |run| {
                    run.status = AutomationRunStatus::Skipped;
                    run.error = Some(error);
                })?;
                Ok(false)
            }
        }
    }

    pub fn mark_needs_attention(&self, run_id: &str, error: String) -> Result<(), String> {
        self.update_run(run_id, |run| {
            run.status = AutomationRunStatus::NeedsAttention;
            run.error = Some(error);
        })
    }

    pub fn complete_task(
        &self,
        task_id: &str,
        status: AutomationRunStatus,
        error: Option<String>,
    ) -> Option<String> {
        let Ok(mut state) = self.state.lock() else {
            return None;
        };
        let now = Utc::now();
        let mut automation_id = None;
        for run in state.runs.iter_mut().map(|stored| &mut stored.run) {
            if run.coordination.is_none()
                && run.task_id.as_deref() == Some(task_id)
                && matches!(
                    run.status,
                    AutomationRunStatus::Pending | AutomationRunStatus::Running
                )
            {
                run.status = status;
                run.error = error.clone();
                run.updated_at = now;
                automation_id = Some(run.automation_id.clone());
            }
        }
        if automation_id.is_some() {
            let _ = self.write_state(&state);
        }
        automation_id
    }

    pub fn list_runs(&self, automation_id: Option<&str>) -> Vec<AutomationRun> {
        if let ScheduleScope::Calendar(owner) = self.scope {
            let (Some(id), Ok(state)) = (automation_id, self.state.lock()) else {
                return Vec::new();
            };
            if !state
                .automations
                .get(id)
                .is_some_and(|item| self.permits(item))
            {
                return Vec::new();
            }
            let mut runs: Vec<_> = state
                .calendar_index()
                .runs_by_automation
                .get(id)
                .into_iter()
                .flatten()
                .map(|position| &state.runs[*position].run)
                .filter(|run| {
                    run.coordination
                        .as_ref()
                        .is_some_and(|binding| binding.user_id == owner)
                })
                .cloned()
                .collect();
            runs.sort_by_key(|run| std::cmp::Reverse(run.created_at));
            return runs;
        }
        self.list_matching_runs(|run| {
            automation_id.is_none_or(|id| run.automation_id == id)
                && (!matches!(self.scope, ScheduleScope::Personal) || run.coordination.is_none())
        })
    }

    pub fn reconcile_interrupted_runs(
        &self,
        resumable_run_ids: &HashSet<&str>,
        resumable_goal_task_ids: &HashSet<&str>,
    ) -> Result<usize, String> {
        let mut state = self.lock_state()?;
        let restored = std::mem::take(&mut state.restored_active_run_ids);
        if !restored.is_empty() {
            state.interrupted_run_ids = state
                .runs
                .iter()
                .map(|stored| &stored.run)
                .filter(|run| {
                    if !restored.contains(&run.id) || resumable_run_ids.contains(run.id.as_str()) {
                        return false;
                    }
                    // Independent runs own a task. A Goal follow-up may replace the turn
                    // that originally carried its automation metadata.
                    !(run
                        .task_id
                        .as_deref()
                        .is_some_and(|id| resumable_goal_task_ids.contains(id))
                        && run.owns_task_for_goal_recovery())
                })
                .map(|run| run.id.clone())
                .collect();
        }
        self.persist_interrupted_runs(&mut state)
    }

    fn persist_interrupted_runs(&self, state: &mut AutomationState) -> Result<usize, String> {
        // Keep the startup classification until it is saved. Both scheduling
        // paths retry it before testing whether a previous run is still active.
        if state.interrupted_run_ids.is_empty() {
            return Ok(0);
        }
        let mut next = state.clone();
        let now = Utc::now();
        let mut reconciled = 0;
        for run in next.runs.iter_mut().map(|stored| &mut stored.run) {
            if next.interrupted_run_ids.contains(&run.id)
                && matches!(
                    run.status,
                    AutomationRunStatus::Pending | AutomationRunStatus::Running
                )
            {
                run.status = AutomationRunStatus::NeedsAttention;
                run.error =
                    Some("Executor restarted before the automation run could finish".into());
                run.updated_at = now;
                reconciled += 1;
            }
        }
        if reconciled > 0 {
            self.write_state(&next)?;
        }
        next.interrupted_run_ids.clear();
        *state = next;
        Ok(reconciled)
    }

    pub fn list_matching_runs(
        &self,
        matches_run: impl Fn(&AutomationRun) -> bool,
    ) -> Vec<AutomationRun> {
        let Ok(state) = self.state.lock() else {
            return Vec::new();
        };
        let mut runs = state
            .runs
            .iter()
            .map(|stored| &stored.run)
            .filter(|run| matches_run(run))
            .cloned()
            .collect::<Vec<_>>();
        runs.sort_by_key(|run| std::cmp::Reverse(run.created_at));
        runs
    }

    pub fn get_run(&self, id: &str) -> Option<AutomationRun> {
        let state = self.state.lock().ok()?;
        state
            .runs
            .get(*state.run_positions.get(id)?)
            .map(|stored| &stored.run)
            .filter(|run| run.id == id)
            .cloned()
    }

    pub fn settle_coordinated_run(
        &self,
        run_id: &str,
        status: AutomationRunStatus,
        task_id: Option<String>,
        error: Option<String>,
    ) -> Result<(), String> {
        self.settle_coordinated_run_with_evaluation(run_id, status, task_id, error, false)
    }

    pub fn settle_coordinated_run_with_evaluation(
        &self,
        run_id: &str,
        status: AutomationRunStatus,
        task_id: Option<String>,
        error: Option<String>,
        enqueue_evaluation: bool,
    ) -> Result<(), String> {
        self.update_run_and_evaluation(run_id, |run| {
            if !matches!(
                run.status,
                AutomationRunStatus::Pending | AutomationRunStatus::Running
            ) {
                return None;
            }
            run.status = status;
            if task_id.is_some() {
                run.task_id = task_id;
            }
            run.error = error;
            run.coordination
                .as_ref()
                .filter(|_| enqueue_evaluation)
                .map(|binding| binding.user_id)
        })
    }

    fn update_run(
        &self,
        run_id: &str,
        updater: impl FnOnce(&mut AutomationRun),
    ) -> Result<(), String> {
        self.update_run_and_evaluation(run_id, |run| {
            updater(run);
            None
        })
    }

    fn update_run_and_evaluation(
        &self,
        run_id: &str,
        updater: impl FnOnce(&mut AutomationRun) -> Option<i64>,
    ) -> Result<(), String> {
        let mut state = self.lock_state()?;
        let position = state
            .run_positions
            .get(run_id)
            .copied()
            .ok_or_else(|| "automation run not found".to_owned())?;
        let run = state
            .runs
            .get_mut(position)
            .map(|stored| &mut stored.run)
            .filter(|run| run.id == run_id)
            .ok_or_else(|| "automation run not found".to_owned())?;
        let previous = run.clone();
        let owner = updater(run);
        run.updated_at = Utc::now();
        let added = owner.filter(|owner| {
            state
                .pending_memory_evaluations
                .entry(*owner)
                .or_default()
                .insert(run_id.to_owned())
        });
        if let Err(error) = self.write_state(&state) {
            state.runs[position].run = previous;
            if let Some(owner) = added {
                state.remove_pending_memory_evaluation(owner, run_id);
            }
            return Err(error);
        }
        Ok(())
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, AutomationState>, String> {
        self.state
            .lock()
            .map_err(|_| "automation store lock is poisoned".to_owned())
    }

    fn write_state(&self, state: &AutomationState) -> Result<(), String> {
        write_state_file(&self.path, state)
    }
}

fn shared_state(path: &PathBuf) -> SharedAutomationState {
    let registry = AUTOMATION_STATE_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut states) = registry.lock() else {
        return Arc::new(Mutex::new(read_state(path)));
    };
    if let Some(state) = states.get(path).and_then(Weak::upgrade) {
        return state;
    }
    let state = Arc::new(Mutex::new(read_state(path)));
    states.insert(path.clone(), Arc::downgrade(&state));
    state
}

fn initial_next_run(
    schedule: &AutomationSchedule,
    timezone: &str,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    initial_next_run_checked(schedule, timezone, now)
        .ok()
        .flatten()
}

fn initial_next_run_checked(
    schedule: &AutomationSchedule,
    timezone: &str,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, String> {
    match schedule {
        AutomationSchedule::OneTime { execute_at } => Ok(Some((*execute_at).max(now))),
        _ => next_run_after_checked(schedule, timezone, now),
    }
}

pub fn next_run_after(
    schedule: &AutomationSchedule,
    timezone: &str,
    after: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    next_run_after_checked(schedule, timezone, after)
        .ok()
        .flatten()
}

/// China workdays always follow the civil date in Asia/Shanghai, independently of cron's timezone.
pub fn scheduled_dispatch_allowed(
    schedule: &AutomationSchedule,
    at: DateTime<Utc>,
) -> Result<bool, String> {
    if !matches!(
        schedule,
        AutomationSchedule::Cron {
            workday_only: true,
            ..
        }
    ) {
        return Ok(true);
    }
    let china = at.with_timezone(&chrono_tz::Asia::Shanghai);
    wegent_protocol::workday_calendar::is_china_workday(
        &china.format("%Y-%m-%d").to_string(),
        china.weekday().num_days_from_monday(),
    )
}

pub fn next_run_after_checked(
    schedule: &AutomationSchedule,
    timezone: &str,
    after: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, String> {
    match schedule {
        AutomationSchedule::OneTime { execute_at } => {
            Ok((*execute_at > after).then_some(*execute_at))
        }
        AutomationSchedule::Interval { value, unit } => {
            let duration = match unit {
                IntervalUnit::Minutes => Duration::minutes(*value),
                IntervalUnit::Hours => Duration::hours(*value),
                IntervalUnit::Days => Duration::days(*value),
            };
            Ok((duration > Duration::zero()).then_some(after + duration))
        }
        AutomationSchedule::Cron { expression, .. } => {
            let timezone = timezone
                .parse::<Tz>()
                .map_err(|_| "invalid IANA timezone".to_owned())?;
            let expression =
                normalize_cron_expression(expression).ok_or("invalid cron expression")?;
            let cron = CronSchedule::from_str(&expression).map_err(|error| error.to_string())?;
            let local_after = after.with_timezone(&timezone);
            let mut cursor = local_after;
            loop {
                let Some(value) = cron.after(&cursor).next() else {
                    return Ok(None);
                };
                if scheduled_dispatch_allowed(schedule, value.with_timezone(&Utc))? {
                    return Ok(Some(value.with_timezone(&Utc)));
                }
                // Skip the rest of a rejected China date, even for per-second cron rules.
                let china = value.with_timezone(&chrono_tz::Asia::Shanghai);
                cursor = (china
                    .date_naive()
                    .succ_opt()
                    .ok_or("calendar date overflow")?
                    .and_hms_opt(0, 0, 0)
                    .unwrap()
                    .and_local_timezone(chrono_tz::Asia::Shanghai)
                    .single()
                    .ok_or("invalid China date")?
                    - Duration::seconds(1))
                .with_timezone(&timezone);
            }
        }
    }
}

fn normalize_cron_expression(expression: &str) -> Option<String> {
    let fields = expression.split_whitespace().collect::<Vec<_>>();
    match fields.len() {
        5 => Some(format!(
            "0 {} {} {} {} {}",
            fields[0],
            fields[1],
            fields[2],
            fields[3],
            normalize_standard_days_of_week(fields[4])?
        )),
        6 | 7 => Some(expression.to_owned()),
        _ => None,
    }
}

fn normalize_standard_days_of_week(field: &str) -> Option<String> {
    field
        .split(',')
        .map(|part| {
            let (range, step) = part
                .split_once('/')
                .map_or((part, None), |(range, step)| (range, Some(step)));
            let range = if range == "*" {
                range.to_owned()
            } else if let Some((start, end)) = range.split_once('-') {
                format!(
                    "{}-{}",
                    standard_day_of_week_name(start)?,
                    standard_day_of_week_name(end)?
                )
            } else {
                standard_day_of_week_name(range)?.to_owned()
            };
            Some(match step {
                Some(step) => format!("{range}/{step}"),
                None => range,
            })
        })
        .collect::<Option<Vec<_>>>()
        .map(|parts| parts.join(","))
}

fn standard_day_of_week_name(value: &str) -> Option<&str> {
    match value.parse::<u8>() {
        Ok(0 | 7) => Some("SUN"),
        Ok(1) => Some("MON"),
        Ok(2) => Some("TUE"),
        Ok(3) => Some("WED"),
        Ok(4) => Some("THU"),
        Ok(5) => Some("FRI"),
        Ok(6) => Some("SAT"),
        Ok(_) => None,
        Err(_) => Some(value),
    }
}

fn validate_automation(automation: &Automation) -> Result<(), String> {
    if let Some(calendar) = automation.task_request.get("standInCalendar") {
        let owner = &automation.task_request["standInOwner"];
        if (calendar["template"] == WEEKLY_REVIEW_TEMPLATE
            || calendar["template"] == MEMORY_REVIEW_TEMPLATE)
            && owner["roleId"] != "@primary"
        {
            return Err("Stand-in reviews belong to the primary stand-in".into());
        }
        if !calendar.is_object()
            || !owner["userId"].as_i64().is_some_and(|id| id >= 0)
            || !owner["roleId"].as_str().is_some_and(|id| !id.is_empty())
            || !matches!(automation.conversation_mode, ConversationMode::Independent)
            || automation.continuation_payload.is_some()
            || ["initialGoal", "modelId", "modelOptions", "workspacePath"]
                .iter()
                .any(|key| automation.task_request.get(*key).is_some())
        {
            return Err("calendar entries require an owner and processing policy, without execution overrides".into());
        }
    }
    if automation.name.trim().is_empty() {
        return Err("automation name is required".to_owned());
    }
    if automation.prompt.trim().is_empty() {
        return Err("automation prompt is required".to_owned());
    }
    if automation.task_payload.as_object().is_none() {
        return Err("taskPayload is required".to_owned());
    }
    automation
        .timezone
        .parse::<Tz>()
        .map_err(|_| "invalid IANA timezone".to_owned())?;
    match &automation.schedule {
        AutomationSchedule::Cron { expression, .. } => {
            let expression = normalize_cron_expression(expression)
                .ok_or_else(|| "cron expression must contain 5, 6, or 7 fields".to_owned())?;
            CronSchedule::from_str(&expression)
                .map_err(|error| format!("invalid cron expression: {error}"))?;
        }
        AutomationSchedule::Interval { value, .. } if *value <= 0 => {
            return Err("interval value must be positive".to_owned());
        }
        AutomationSchedule::OneTime { .. } | AutomationSchedule::Interval { .. } => {}
    }
    Ok(())
}

fn prune_runs(state: &mut AutomationState) {
    let run_count = state.runs.len();
    if state.calendar_index.get().is_some()
        && state
            .runs
            .windows(2)
            .any(|runs| runs[0].run.created_at < runs[1].run.created_at)
    {
        state.calendar_index.take();
    }
    let mut counts = HashMap::<String, usize>::new();
    state
        .runs
        .sort_by_key(|stored| std::cmp::Reverse(stored.run.created_at));
    let mut position = 0;
    state.runs.retain_mut(|stored| {
        let run = &stored.run;
        let evaluation_pending = run
            .coordination
            .as_ref()
            .and_then(|binding| state.pending_memory_evaluations.get(&binding.user_id))
            .is_some_and(|ids| ids.contains(&run.id));
        let keep = if evaluation_pending
            || matches!(
                run.status,
                AutomationRunStatus::Pending | AutomationRunStatus::Running
            ) {
            true
        } else {
            let count = counts.entry(run.automation_id.clone()).or_default();
            *count += 1;
            *count <= MAX_RUNS_PER_AUTOMATION
        };
        if keep {
            if stored.position != position {
                if let Some(indexed) = state
                    .run_positions
                    .get_mut(&run.id)
                    .filter(|indexed| **indexed == stored.position)
                {
                    *indexed = position;
                }
                stored.position = position;
            }
            position += 1;
        } else if state.run_positions.get(&run.id) == Some(&stored.position) {
            state.run_positions.remove(&run.id);
        }
        keep
    });
    if state.runs.len() != run_count {
        state.calendar_index.take();
    }
}

fn read_state(path: &PathBuf) -> AutomationState {
    let mut state = fs::read(path)
        .ok()
        .and_then(|payload| serde_json::from_slice(&payload).ok())
        .unwrap_or_else(|| AutomationState {
            version: AUTOMATION_STORE_VERSION,
            ..AutomationState::default()
        });
    if migrate_automation_state(&mut state, Utc::now()) {
        let _ = write_state_file(path, &state);
    }
    for (position, stored) in state.runs.iter_mut().enumerate() {
        state
            .run_positions
            .entry(stored.run.id.clone())
            .or_insert(position);
        stored.position = position;
    }
    // Only runs read from disk can belong to a stopped Executor. Multiple
    // handlers can share this store with a scheduler already running.
    state.restored_active_run_ids = state
        .runs
        .iter()
        .map(|stored| &stored.run)
        .filter(|run| {
            matches!(
                run.status,
                AutomationRunStatus::Pending | AutomationRunStatus::Running
            ) && run.coordination.is_none()
                && !state
                    .automations
                    .get(&run.automation_id)
                    .is_some_and(|automation| automation.task_request["standInOwner"].is_object())
        })
        .map(|run| run.id.clone())
        .collect();
    state
}

fn migrate_automation_state(state: &mut AutomationState, now: DateTime<Utc>) -> bool {
    if state.version >= AUTOMATION_STORE_VERSION {
        return false;
    }
    for automation in state.automations.values_mut() {
        if automation.enabled && matches!(&automation.schedule, AutomationSchedule::Cron { .. }) {
            automation.next_run_at =
                initial_next_run(&automation.schedule, &automation.timezone, now);
        }
    }
    state.version = AUTOMATION_STORE_VERSION;
    true
}

fn write_state_file(path: &PathBuf, state: &AutomationState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let payload = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
    let temp_path = path.with_extension("json.tmp");
    fs::write(&temp_path, payload).map_err(|error| error.to_string())?;
    fs::rename(temp_path, path).map_err(|error| error.to_string())
}

fn default_timezone() -> String {
    DEFAULT_TIMEZONE.to_owned()
}

fn default_true() -> bool {
    true
}

fn is_false(value: &bool) -> bool {
    !value
}

#[cfg(test)]
#[path = "automations_tests.rs"]
mod tests;
