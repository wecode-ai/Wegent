//! Calendar listings follow stable IDs. Pruning can reorder the run vector without
//! invalidating unrelated calendars or requiring a second traversal of history.
use super::*;
use std::cmp::Reverse;

type OrderedIds = BTreeSet<(Reverse<DateTime<Utc>>, String)>;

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
pub(super) struct CalendarIndex {
    entries: CalendarTimeline,
    // Rebuilt on load. Durable event IDs make replay after a restart idempotent.
    intake: BTreeSet<(i64, DateTime<Utc>, String)>,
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
        if run.coordination.is_none() {
            return;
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

    pub(super) fn insert_run(&mut self, run: &AutomationRun, item: Option<&Automation>) {
        self.update_active_run(run);
        if let Some(binding) = &run.coordination {
            if run.status == AutomationRunStatus::Pending
                && run.trigger != "manual"
                && item.is_some_and(|a| {
                    calendar_owner(a).is_some()
                        && a.task_request["standInCalendar"]["template"] != MEMORY_REVIEW_TEMPLATE
                })
            {
                self.intake
                    .insert((binding.user_id, run.created_at, run.id.clone()));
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
        self.intake
            .remove(&(binding.user_id, run.created_at, run.id.clone()));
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
    /// Bound discovery work per poll, including stale candidates.
    pub fn calendar_intake_batch(&self) -> Result<Vec<AutomationRun>, String> {
        const LIMIT: usize = 4;
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Automation store unavailable")?;
        let keys: Vec<_> = state
            .calendar_index
            .intake
            .range((owner, DateTime::<Utc>::MIN_UTC, String::new())..)
            .take_while(|key| key.0 == owner)
            .take(LIMIT)
            .cloned()
            .collect();
        let mut batch = Vec::new();
        for key in keys {
            if let Some(run) = state.run(&key.2).filter(|run| {
                run.status == AutomationRunStatus::Pending
                    && state
                        .automations
                        .get(&run.automation_id)
                        .is_some_and(|item| self.permits(item))
            }) {
                batch.push(run.clone());
            } else {
                state.calendar_index.intake.remove(&key);
            }
        }
        Ok(batch)
    }

    pub fn acknowledge_calendar_intake(&self, run: &AutomationRun) -> Result<(), String> {
        let ScheduleScope::Calendar(owner) = self.scope else {
            return Err("Calendar owner required".into());
        };
        self.state
            .lock()
            .map_err(|_| "Automation store unavailable")?
            .calendar_index
            .intake
            .remove(&(owner, run.created_at, run.id.clone()));
        Ok(())
    }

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
