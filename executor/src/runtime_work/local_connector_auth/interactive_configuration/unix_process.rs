//! Contain only interactive configuration processes in their own Unix group.

use std::{
    collections::BTreeSet,
    io,
    os::unix::process::CommandExt,
    sync::{Mutex, OnceLock},
};
use tokio::process::{Child, Command};

#[derive(Default)]
struct Groups {
    stopping: bool,
    active: BTreeSet<libc::pid_t>,
}

fn groups() -> &'static Mutex<Groups> {
    static GROUPS: OnceLock<Mutex<Groups>> = OnceLock::new();
    GROUPS.get_or_init(Default::default)
}

fn terminate(group: libc::pid_t) -> Option<io::Error> {
    // The interactive launcher creates this group before running package code.
    if unsafe { libc::kill(-group, libc::SIGKILL) } == 0 {
        return None;
    }
    let error = io::Error::last_os_error();
    (error.raw_os_error() != Some(libc::ESRCH)).then_some(error)
}

fn log_failure(group: libc::pid_t, error: io::Error) {
    crate::logging::log_executor_event(
        "configuration process group termination failed",
        &[("group", group.to_string()), ("error", error.to_string())],
    );
}

pub(crate) struct ProcessGroup(Option<libc::pid_t>);

pub(crate) fn spawn(command: &mut Command) -> io::Result<(Child, ProcessGroup)> {
    let mut groups = groups().lock().unwrap();
    if groups.stopping {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "The executor is stopping configuration sessions",
        ));
    }
    // Only OS creation and registration share this lock, so owner shutdown
    // cannot miss a newly spawned group. Preparation happens before this call.
    command.as_std_mut().process_group(0);
    let child = command.spawn()?;
    let group = child.id().expect("A freshly spawned child must have a PID") as libc::pid_t;
    groups.active.insert(group);
    Ok((child, ProcessGroup(Some(group))))
}

impl ProcessGroup {
    pub(super) fn terminate(&mut self) {
        if let Some(group) = self.0.take() {
            let error = {
                let mut groups = groups().lock().unwrap();
                groups
                    .active
                    .remove(&group)
                    .then(|| terminate(group))
                    .flatten()
            };
            if let Some(error) = error {
                log_failure(group, error);
            }
        }
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.terminate();
    }
}

pub(crate) fn terminate_all() {
    let errors: Vec<_> = {
        let mut groups = groups().lock().unwrap();
        groups.stopping = true;
        // Entries exist only while their owning ProcessGroup is armed. Clearing
        // under the same lock prevents later drops from signalling a reused ID.
        let errors = groups
            .active
            .iter()
            .filter_map(|&group| terminate(group).map(|error| (group, error)))
            .collect();
        groups.active.clear();
        errors
    };
    for (group, error) in errors {
        log_failure(group, error);
    }
}
