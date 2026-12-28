//! Calendar listings follow stable IDs. Pruning can reorder the run vector without
//! invalidating unrelated calendars or requiring a second traversal of history.
use super::*;
use std::cmp::Reverse;
use std::time::Instant;

const INTAKE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(5);

type Occurrence = (Reverse<DateTime<Utc>>, String);
type OrderedIds = BTreeSet<Occurrence>;

#[derive(Clone, Default)]
struct PendingCalendar {
    occurrences: OrderedIds,
    retry_at: Option<Instant>,
}

// Index just the oldest unqueued run of each calendar. A failed run stays at
// the front of its own calendar while other calendars remain discoverable.
#[derive(Clone, Default)]
struct CalendarIntake {
    calendars: BTreeMap<String, PendingCalendar>,
    ready: OrderedIds,
    retries: BTreeSet<(Instant, String)>,
    prefer_ready: bool,
}

impl CalendarIntake {
    fn update(&mut self, calendar: &str, edit: impl FnOnce(&mut OrderedIds)) {
        let queue = self.calendars.entry(calendar.to_owned()).or_default();
        let old = queue.occurrences.last().cloned();
        edit(&mut queue.occurrences);
        let new = queue.occurrences.last();
        if let Some(previous) = old {
            if Some(&previous) == new {
                return;
            }
            if let Some(deadline) = queue.retry_at.take() {
                self.retries.remove(&(deadline, previous.1));
            } else {
                self.ready.remove(&previous);
            }
        }
        if let Some(head) = new {
            self.ready.insert(head.clone());
        } else {
            self.calendars.remove(calendar);
        }
    }

    fn defer(&mut self, calendar: &str, id: &str, now: Instant) {
        let Some(queue) = self.calendars.get_mut(calendar) else {
            return;
        };
        let Some(head) = queue.occurrences.last().filter(|(_, run)| run == id) else {
            return;
        };
        let deadline = now + INTAKE_RETRY_DELAY;
        if let Some(old) = queue.retry_at.replace(deadline) {
            self.retries.remove(&(old, id.to_owned()));
        } else {
            self.ready.remove(head);
        }
        self.retries.insert((deadline, id.to_owned()));
    }

    fn next(&mut self, now: Instant) -> Option<&str> {
        let ready = self.ready.last().map(|(_, id)| id.as_str());
        let retry = self.retries.first().filter(|(at, _)| *at <= now);
        // Alternate when both are eligible, even when polling slower than
        // the retry delay. Neither a stuck write nor a backlog can starve peers.
        if let Some((_, id)) = retry {
            if !self.prefer_ready || ready.is_none() {
                self.prefer_ready = true;
                return Some(id);
            }
        }
        self.prefer_ready = false;
        ready
    }
}

#[derive(Clone, Default)]
struct CalendarTimeline {
    by_role: BTreeMap<(i64, String), OrderedIds>,
}

impl CalendarTimeline {
    fn insert(&mut self, owner: i64, role: &str, at: DateTime<Utc>, id: &str) {
        self.by_role
            .entry((owner, role.to_owned()))
            .or_default()
            .insert((Reverse(at), id.to_owned()));
    }

    fn remove(&mut self, owner: i64, role: &str, at: DateTime<Utc>, id: &str) {
        let key = (owner, role.to_owned());
        if let Some(ids) = self.by_role.get_mut(&key) {
            ids.remove(&(Reverse(at), id.to_owned()));
            if ids.is_empty() {
                self.by_role.remove(&key);
            }
        }
    }

    fn ids<'a>(&'a self, owner: i64, role: Option<&'a str>) -> impl Iterator<Item = &'a str> {
        self.by_role
            .range((owner, role.unwrap_or_default().to_owned())..)
            .take_while(move |((user, id), _)| *user == owner && role.is_none_or(|r| r == id))
            .flat_map(|(_, ids)| ids)
            .map(|(_, id)| id.as_str())
    }
}

#[derive(Clone, Default)]
struct RunningCalendars {
    ids: BTreeSet<String>,
    cursor: Option<String>,
}

#[derive(Clone, Default)]
pub(super) struct CalendarIndex {
    // Rebuilt from durable pending runs on restart. Event identity is stable by run ID.
    awaiting_intake: BTreeMap<i64, CalendarIntake>,
    running_by_calendar: BTreeSet<(String, String)>,
    running: BTreeMap<i64, RunningCalendars>,
    entries: CalendarTimeline,
    active_by_calendar: BTreeMap<String, OrderedIds>,
    // Onboarding and recovery clone the state but never modify run membership.
    runs: Arc<HashMap<String, CalendarTimeline>>,
}

fn calendar_owner(item: &Automation) -> Option<(i64, &str)> {
    let owner = &item.task_request["standInOwner"];
    if !item.task_request["standInCalendar"].is_object() {
        return None;
    }
    Some((owner["userId"].as_i64()?, owner["roleId"].as_str()?))
}

impl CalendarIndex {
    pub(super) fn insert_entry(&mut self, item: &Automation) {
        if let Some((user, role)) = calendar_owner(item) {
            self.entries.insert(user, role, item.updated_at, &item.id);
        }
    }

    fn remove_entry(&mut self, item: &Automation) {
        if let Some((user, role)) = calendar_owner(item) {
            self.entries.remove(user, role, item.updated_at, &item.id);
        }
    }

    // Completed runs awaiting evaluation are retained beyond the calendar history limit.
    // Track active reviews separately so remote discovery never walks that backlog.
    pub(super) fn update_active_run(&mut self, run: &AutomationRun) {
        // Even older runs without a binding must block overlapping dispatch.
        let key = (run.automation_id.clone(), run.id.clone());
        if run.status == AutomationRunStatus::Running {
            self.running_by_calendar.insert(key);
        } else {
            self.running_by_calendar.remove(&key);
        }
        let Some(binding) = &run.coordination else {
            return;
        };
        if run.status != AutomationRunStatus::Pending {
            self.forget_intake(binding.user_id, run);
        }
        if run.status == AutomationRunStatus::Running && run.trigger != "manual" {
            self.running
                .entry(binding.user_id)
                .or_default()
                .ids
                .insert(run.id.clone());
        } else if let Some(running) = self.running.get_mut(&binding.user_id) {
            running.ids.remove(&run.id);
            if running.ids.is_empty() {
                self.running.remove(&binding.user_id);
            }
        }
        if matches!(
            run.status,
            AutomationRunStatus::Pending | AutomationRunStatus::Running
        ) {
            self.active_by_calendar
                .entry(run.automation_id.clone())
                .or_default()
                .insert((Reverse(run.scheduled_for), run.id.clone()));
        } else if let Some(ids) = self.active_by_calendar.get_mut(&run.automation_id) {
            ids.remove(&(Reverse(run.scheduled_for), run.id.clone()));
            if ids.is_empty() {
                self.active_by_calendar.remove(&run.automation_id);
            }
        }
    }

    fn forget_intake(&mut self, owner: i64, run: &AutomationRun) {
        if let Some(intake) = self.awaiting_intake.get_mut(&owner) {
            intake.update(&run.automation_id, |ids| {
                ids.remove(&(Reverse(run.scheduled_for), run.id.clone()));
            });
            if intake.calendars.is_empty() {
                self.awaiting_intake.remove(&owner);
            }
        }
    }

    pub(super) fn insert_run(&mut self, run: &AutomationRun, item: Option<&Automation>) {
        self.update_active_run(run);
        if let Some(binding) = &run.coordination {
            if run.status == AutomationRunStatus::Pending
                && run.trigger != "manual"
                && item.is_some_and(|a| {
                    calendar_owner(a) == Some((binding.user_id, binding.role_id.as_str()))
                        && a.task_request["standInCalendar"]["template"] != MEMORY_REVIEW_TEMPLATE
                })
            {
                self.awaiting_intake
                    .entry(binding.user_id)
                    .or_default()
                    .update(&run.automation_id, |ids| {
                        ids.insert((Reverse(run.scheduled_for), run.id.clone()));
                    });
            }
            Arc::make_mut(&mut self.runs)
                .entry(run.automation_id.clone())
                .or_default()
                .insert(binding.user_id, &binding.role_id, run.created_at, &run.id);
        }
    }

    pub(super) fn remove_run(&mut self, run: &AutomationRun) {
        let Some(binding) = &run.coordination else {
            return;
        };
        self.forget_intake(binding.user_id, run);
        let runs = Arc::make_mut(&mut self.runs);
        if let Some(timeline) = runs.get_mut(&run.automation_id) {
            timeline.remove(binding.user_id, &binding.role_id, run.created_at, &run.id);
            if timeline.by_role.is_empty() {
                runs.remove(&run.automation_id);
            }
        }
    }
}

impl AutomationState {
    pub(super) fn put_automation(&mut self, item: Automation) {
        if let Some(previous) = self.automations.get(&item.id) {
            self.calendar_index.remove_entry(previous);
        }
        self.calendar_index.insert_entry(&item);
        self.automations.insert(item.id.clone(), item);
    }

    pub(super) fn remove_automation(&mut self, id: &str) -> Option<Automation> {
        let item = self.automations.remove(id)?;
        self.calendar_index.remove_entry(&item);
        Some(item)
    }

    pub(super) fn push_run(&mut self, run: AutomationRun) {
        self.calendar_index
            .insert_run(&run, self.automations.get(&run.automation_id));
        let position = self.runs.len();
        self.run_positions.insert(run.id.clone(), position);
        self.runs.push(StoredRun { run, position });
    }

    fn run(&self, id: &str) -> Option<&AutomationRun> {
        let run = &self.runs.get(*self.run_positions.get(id)?)?.run;
        (run.id == id).then_some(run)
    }
}

impl AutomationStore {
    pub fn list(&self) -> Vec<Automation> {
        if matches!(self.scope, ScheduleScope::Calendar(_)) {
            return self.calendar_entries(None);
        }
        let Ok(state) = self.state.lock() else {
            return Vec::new();
        };
        let mut items: Vec<_> = state
            .automations
            .values()
            .filter(|entry| self.permits(entry))
            .cloned()
            .collect();
        items.sort_by_key(|item| Reverse(item.updated_at));
        items
    }

    pub fn list_calendar_for_role(&self, role: &str) -> Vec<Automation> {
        self.calendar_entries(Some(role))
    }

    fn calendar_entries(&self, role: Option<&str>) -> Vec<Automation> {
        let (ScheduleScope::Calendar(owner), Ok(state)) = (self.scope, self.state.lock()) else {
            return Vec::new();
        };
        let mut items: Vec<_> = state
            .calendar_index
            .entries
            .ids(owner, role)
            .filter_map(|id| state.automations.get(id))
            .filter(|item| self.permits(item))
            .cloned()
            .collect();
        if role.is_none() {
            items.sort_by_key(|item| Reverse(item.updated_at));
        }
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

    /// Resolve claims against one snapshot. Settled runs still deduplicate their own event.
    pub fn unsettled_calendar_claims<'a>(
        &self,
        claims: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Result<HashSet<String>, String> {
        let mut claims = claims.peekable();
        if claims.peek().is_none() {
            return Ok(HashSet::new());
        }
        let state = self.lock_state()?;
        let mut busy = HashSet::new();
        for (calendar, run_id) in claims {
            // Retention never prunes pending or running runs. The event claim outlives history.
            if state.run(run_id).is_some_and(|run| {
                run.automation_id != calendar
                    || matches!(
                        run.status,
                        AutomationRunStatus::Pending | AutomationRunStatus::Running
                    )
            }) {
                busy.insert(calendar.to_owned());
            }
        }
        Ok(busy)
    }

    pub fn calendar_running(&self, id: &str) -> Result<bool, String> {
        Ok(self
            .lock_state()?
            .calendar_index
            .running_by_calendar
            .range((id.to_owned(), String::new())..)
            .next()
            .is_some_and(|(calendar, _)| calendar == id))
    }

    /// Discover at most one eligible occurrence per owner per poll.
    pub fn next_calendar_intake(&self) -> Result<Option<AutomationRun>, String> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        let mut state = self.lock_state()?;
        let id = state
            .calendar_index
            .awaiting_intake
            .get_mut(&owner)
            .and_then(|intake| intake.next(Instant::now()))
            .map(str::to_owned);
        Ok(id.and_then(|id| state.run(&id).cloned()))
    }

    pub fn calendar_intake_ready(&self, run: &AutomationRun) -> Result<bool, String> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        let state = self.lock_state()?;
        Ok(state
            .calendar_index
            .awaiting_intake
            .get(&owner)
            .and_then(|intake| intake.calendars.get(&run.automation_id))
            .is_some_and(|queue| {
                queue
                    .occurrences
                    .last()
                    .is_some_and(|(_, id)| id == &run.id)
                    && queue.retry_at.is_none_or(|at| at <= Instant::now())
            }))
    }

    pub fn defer_calendar_intake(&self, run: &AutomationRun) -> Result<(), String> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        if let Some(intake) = self
            .lock_state()?
            .calendar_index
            .awaiting_intake
            .get_mut(&owner)
        {
            intake.defer(&run.automation_id, &run.id, Instant::now());
        }
        Ok(())
    }

    pub fn acknowledge_calendar_intake(&self, run: &AutomationRun) -> Result<(), String> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        self.lock_state()?.calendar_index.forget_intake(owner, run);
        Ok(())
    }

    /// Rotate a single receipt per poll. A long-running command cannot starve
    /// another calendar, and neither history nor pending occurrences are scanned.
    pub fn next_running_calendar(&self) -> Result<Option<AutomationRun>, String> {
        use std::ops::Bound::{Excluded, Unbounded};
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        let mut state = self.lock_state()?;
        let Some(running) = state.calendar_index.running.get_mut(&owner) else {
            return Ok(None);
        };
        let Some(key) = running
            .cursor
            .as_ref()
            .and_then(|last| {
                running
                    .ids
                    .range::<String, _>((Excluded(last), Unbounded))
                    .next()
            })
            .or_else(|| running.ids.first())
            .cloned()
        else {
            return Ok(None);
        };
        running.cursor = Some(key.clone());
        Ok(state
            .run(&key)
            .filter(|run| {
                run.trigger != "manual"
                    && run.status == AutomationRunStatus::Running
                    && run
                        .coordination
                        .as_ref()
                        .is_some_and(|binding| binding.user_id == owner)
                    && state
                        .automations
                        .get(&run.automation_id)
                        .is_some_and(|item| {
                            self.permits(item)
                                && item.task_request["standInCalendar"]["template"]
                                    != MEMORY_REVIEW_TEMPLATE
                        })
            })
            .cloned())
    }

    pub fn memory_review_due(&self, owner: i64) -> Result<bool, String> {
        let state = self.lock_state()?;
        Ok(state.pending_memory_evaluations.contains_key(&owner)
            || self
                .for_assistant_calendar(owner)
                .next_review(&state)
                .is_some())
    }

    pub fn next_memory_review(&self) -> Option<AutomationRun> {
        let state = self.state.lock().ok()?;
        self.next_review(&state).cloned()
    }

    // A backlog shares one source cursor. Finish the earliest window before
    // preflighting another, including after a restart with an accepted command.
    fn next_review<'a>(&self, state: &'a AutomationState) -> Option<&'a AutomationRun> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return None;
        };
        let id = super::stand_in_memory::review_id(owner);
        let (_, key) = state.calendar_index.active_by_calendar.get(&id)?.last()?;
        let run = state.run(key)?;
        let binding = run.coordination.as_ref()?;
        if binding.user_id != owner || binding.role_id != "@primary" {
            return None;
        }
        let item = state.automations.get(&run.automation_id)?;
        (self.permits(item)
            && item.task_request["standInCalendar"]["template"] == MEMORY_REVIEW_TEMPLATE
            && item.task_request["standInOwner"]["roleId"] == "@primary")
            .then_some(run)
    }

    pub fn list_runs(&self, automation_id: Option<&str>) -> Vec<AutomationRun> {
        if matches!(self.scope, ScheduleScope::Calendar(_)) {
            return automation_id
                .map(|id| self.calendar_runs(id, None, usize::MAX))
                .unwrap_or_default();
        }
        self.list_matching_runs(|run| {
            automation_id.is_none_or(|id| run.automation_id == id)
                && (!matches!(self.scope, ScheduleScope::Personal) || run.coordination.is_none())
        })
    }

    pub fn recent_calendar_runs(&self, id: &str, role: &str, count: usize) -> Vec<AutomationRun> {
        self.calendar_runs(id, Some(role), count)
    }

    fn calendar_runs(&self, id: &str, role: Option<&str>, count: usize) -> Vec<AutomationRun> {
        let (ScheduleScope::Calendar(owner), Ok(state)) = (self.scope, self.state.lock()) else {
            return Vec::new();
        };
        if !state.automations.get(id).is_some_and(|item| {
            self.permits(item)
                && role.is_none_or(|r| item.task_request["standInOwner"]["roleId"] == r)
        }) {
            return Vec::new();
        }
        let Some(timeline) = state.calendar_index.runs.get(id) else {
            return Vec::new();
        };
        let mut runs: Vec<_> = timeline
            .ids(owner, role)
            .filter_map(|key| state.run(key))
            .filter(|run| {
                run.automation_id == id
                    && run.coordination.as_ref().is_some_and(|binding| {
                        binding.user_id == owner && role.is_none_or(|r| binding.role_id == r)
                    })
            })
            .take(count)
            .cloned()
            .collect();
        if role.is_none() {
            runs.sort_by_key(|run| Reverse(run.created_at));
        }
        runs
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
        runs.sort_by_key(|run| Reverse(run.created_at));
        runs
    }

    pub fn get_run(&self, id: &str) -> Option<AutomationRun> {
        self.state.lock().ok()?.run(id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_retry_keeps_later_occurrences_blocked_without_blocking_other_calendars() {
        let mut intake = CalendarIntake::default();
        let now = Instant::now();
        let occurrence = |day, id: &str| {
            (
                Reverse(DateTime::UNIX_EPOCH + Duration::days(day)),
                id.to_owned(),
            )
        };
        intake.update("a", |ids| {
            ids.insert(occurrence(2, "tomorrow"));
            ids.insert(occurrence(1, "today"));
        });
        intake.update("b", |ids| {
            ids.insert(occurrence(3, "other"));
        });
        assert_eq!(intake.next(now), Some("today"));
        intake.defer("a", "today", now);
        assert_eq!(intake.next(now), Some("other"));
        let later = now + std::time::Duration::from_millis(1);
        intake.defer("b", "other", later);
        assert_eq!(intake.next(later), None);
        let retry = now + INTAKE_RETRY_DELAY;
        assert_eq!(intake.next(retry), Some("today"));
        intake.defer("a", "today", retry);
        assert_eq!(intake.next(retry), None);
        let recovered = retry + INTAKE_RETRY_DELAY;
        assert_eq!(intake.next(recovered), Some("other"));
        intake.update("b", |ids| {
            ids.remove(&occurrence(3, "other"));
        });
        assert_eq!(intake.next(recovered), Some("today"));
        intake.update("a", |ids| {
            ids.remove(&occurrence(1, "today"));
        });
        assert_eq!(intake.next(recovered), Some("tomorrow"));
    }
}
