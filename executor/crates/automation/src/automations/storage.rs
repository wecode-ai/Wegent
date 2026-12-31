//! Persistent automation state and run retention.
use super::*;
use std::sync::{OnceLock, Weak};

type SharedAutomationState = Arc<Mutex<AutomationState>>;
type AutomationStateRegistry = Mutex<HashMap<PathBuf, Weak<Mutex<AutomationState>>>>;

static AUTOMATION_STATE_REGISTRY: OnceLock<AutomationStateRegistry> = OnceLock::new();

impl AutomationStore {
    pub fn new(path: PathBuf) -> Self {
        let state = shared_state(&path);
        Self {
            path,
            state,
            scope: ScheduleScope::Runtime,
            opened_at: Utc::now(),
        }
    }

    pub(super) fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, AutomationState>, String> {
        self.state
            .lock()
            .map_err(|_| "automation store lock is poisoned".to_owned())
    }

    pub(super) fn write_state(&self, state: &AutomationState) -> Result<(), String> {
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

pub(super) fn prune_runs(state: &mut AutomationState) {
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
        } else {
            state.calendar_index.remove_run(run);
            if state.run_positions.get(&run.id) == Some(&stored.position) {
                state.run_positions.remove(&run.id);
            }
        }
        keep
    });
}

pub(super) fn read_state(path: &PathBuf) -> AutomationState {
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
    for item in state.automations.values() {
        state.calendar_index.insert_entry(item);
    }
    for (position, stored) in state.runs.iter_mut().enumerate() {
        let run = &stored.run;
        state
            .calendar_index
            .insert_run(run, state.automations.get(&run.automation_id));
        state
            .run_positions
            .entry(run.id.clone())
            .or_insert(position);
        stored.position = position;
        // Only runs read from disk can belong to a stopped Executor. Multiple
        // handlers can share this store with a scheduler already running.
        if matches!(
            run.status,
            AutomationRunStatus::Pending | AutomationRunStatus::Running
        ) && run.coordination.is_none()
            && !state
                .automations
                .get(&run.automation_id)
                .is_some_and(|automation| automation.task_request["standInOwner"].is_object())
        {
            state.restored_active_run_ids.insert(run.id.clone());
        }
    }
    state
}

pub(super) fn migrate_automation_state(state: &mut AutomationState, now: DateTime<Utc>) -> bool {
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
