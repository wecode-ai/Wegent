use std::{
    collections::{HashSet, VecDeque},
    fs, io,
    sync::OnceLock,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LinuxProcessIdentity {
    pub(crate) pid: u32,
    pub(crate) start_ticks: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcStat {
    ppid: u32,
    live: bool,
    start_ticks: u64,
}

pub(super) fn capture_root(pid: Option<u32>) -> Option<LinuxProcessIdentity> {
    let pid = pid.filter(|&pid| pid > 0)?;
    let stat = read_proc_stat(pid)?;
    Some(LinuxProcessIdentity {
        pid,
        start_ticks: stat.start_ticks,
    })
}

pub(super) fn terminate_descendants(root: LinuxProcessIdentity) {
    if root.pid == 0 || !child_index_available() {
        return;
    }
    // A procfs children read can omit live siblings when another child exits.
    // Retry even an empty snapshot, but stop if the guarded root disappears.
    for _ in 0..3 {
        if !read_proc_stat(root.pid).is_some_and(|stat| stat.start_ticks == root.start_ticks) {
            return;
        }
        let descendants = verified_descendants(
            root,
            std::process::id(),
            read_direct_children,
            read_proc_stat,
        );
        // Signal leaves first to minimize reparenting while walking the snapshot.
        for descendant in descendants.into_iter().rev() {
            signal_verified_process(descendant);
        }
    }
}

pub(super) fn signal_verified_process(target: LinuxProcessIdentity) {
    // Open a pidfd first, then re-verify start_ticks to mitigate signaling a
    // recycled numeric PID. Skip rather than fall back to numeric kill when
    // pidfd_open is unavailable or the process already exited.
    // SAFETY: SYS_pidfd_open takes (pid_t, unsigned int flags = 0) and returns a new fd or -1.
    let pidfd = unsafe {
        libc::syscall(
            libc::SYS_pidfd_open,
            target.pid as libc::pid_t,
            0 as libc::c_uint,
        )
    };
    if pidfd < 0 {
        return;
    }
    let pidfd = pidfd as libc::c_int;
    if read_proc_stat(target.pid).is_some_and(|stat| stat.start_ticks == target.start_ticks) {
        // SAFETY: pidfd is a valid open pidfd verified to match target's start_ticks;
        // null siginfo_t and flags = 0 send SIGKILL to that exact kernel process.
        let _ = unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                pidfd,
                libc::SIGKILL,
                std::ptr::null::<libc::siginfo_t>(),
                0 as libc::c_uint,
            )
        };
    }
    // SAFETY: pidfd was returned >= 0 by SYS_pidfd_open above and is closed once here.
    let _ = unsafe { libc::close(pidfd) };
}

fn child_index_available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    probe_child_index(
        &AVAILABLE,
        || fs::File::open("/proc/thread-self/children").map(drop),
        |error| {
            wegent_runtime_logging::log_executor_event(
                "Linux detached descendant cleanup needs readable procfs children lists (CONFIG_PROC_CHILDREN)",
                &[("error", error.to_string())],
            );
        },
    )
}

fn probe_child_index(
    available: &OnceLock<bool>,
    probe: impl FnOnce() -> io::Result<()>,
    report_missing: impl FnOnce(io::Error),
) -> bool {
    if let Some(&cached) = available.get() {
        return cached;
    }
    match probe() {
        Ok(()) => *available.get_or_init(|| true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => *available.get_or_init(|| {
            report_missing(error);
            false
        }),
        // Resource errors such as EMFILE can clear before the next cancellation.
        Err(_) => false,
    }
}

fn read_direct_children(parent: u32) -> Vec<(LinuxProcessIdentity, bool)> {
    let Ok(threads) = fs::read_dir(format!("/proc/{parent}/task")) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    // Any thread can fork. Read this process's kernel child indexes instead of
    // probing the stat file for every process on the host. Missing child lists
    // (including kernels without CONFIG_PROC_CHILDREN) are best-effort misses.
    for thread in threads.flatten() {
        let Ok(children) = fs::read_to_string(thread.path().join("children")) else {
            continue;
        };
        for child in children.split_ascii_whitespace() {
            let Ok(pid) = child.parse::<u32>() else {
                continue;
            };
            let Some(stat) = read_proc_stat(pid).filter(|stat| stat.ppid == parent) else {
                continue;
            };
            candidates.push((
                LinuxProcessIdentity {
                    pid,
                    start_ticks: stat.start_ticks,
                },
                stat.live,
            ));
        }
    }
    candidates
}

fn verified_descendants(
    root: LinuxProcessIdentity,
    own_pid: u32,
    mut read_children: impl FnMut(u32) -> Vec<(LinuxProcessIdentity, bool)>,
    mut read_stat: impl FnMut(u32) -> Option<ProcStat>,
) -> Vec<LinuxProcessIdentity> {
    let mut descendants = Vec::new();
    let mut queue = VecDeque::from([root]);
    let mut seen = HashSet::from([0, root.pid, own_pid]);
    while let Some(parent) = queue.pop_front() {
        if !read_stat(parent.pid).is_some_and(|stat| stat.start_ticks == parent.start_ticks) {
            continue;
        }
        let mut candidates = read_children(parent.pid);
        candidates.retain_mut(|(child, live)| {
            if seen.contains(&child.pid) {
                return false;
            }
            let Some(stat) = read_stat(child.pid) else {
                return false;
            };
            *live = stat.live;
            stat.start_ticks == child.start_ticks && stat.ppid == parent.pid
        });
        if candidates.is_empty() {
            continue;
        }
        // Check the parent's identity after reading the child edges so a
        // numeric PPID is only accepted for the parent's recorded lifetime.
        if !read_stat(parent.pid).is_some_and(|stat| stat.start_ticks == parent.start_ticks) {
            continue;
        }
        for (identity, live) in candidates {
            if !seen.insert(identity.pid) {
                continue;
            }
            if live {
                descendants.push(identity);
            }
            queue.push_back(identity);
        }
    }
    descendants
}

fn read_proc_stat(pid: u32) -> Option<ProcStat> {
    let raw = fs::read(format!("/proc/{pid}/stat")).ok()?;
    parse_stat(&String::from_utf8_lossy(&raw))
}

fn parse_stat(stat: &str) -> Option<ProcStat> {
    // comm can contain whitespace and parentheses. Field 3 (state) and field 4
    // (ppid) immediately follow the closing ')'; field 20 is num_threads and
    // field 22 is starttime (clock ticks since boot).
    let mut fields = stat[stat.rfind(')')? + 1..].split_ascii_whitespace();
    let state = fields.next()?;
    let ppid = fields.next()?.parse().ok()?;
    let num_threads: usize = fields.nth(15)?.parse().ok()?;
    let start_ticks: u64 = fields.nth(1)?.parse().ok()?;
    // A zombie main thread may still have live workers (stat field 20: num_threads).
    let live = !matches!(state, "Z" | "X") || num_threads > 1;
    Some(ProcStat {
        ppid,
        live,
        start_ticks,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        parse_stat, probe_child_index, read_direct_children, verified_descendants,
        LinuxProcessIdentity, ProcStat,
    };
    use std::collections::HashMap;

    fn identity(pid: u32, start_ticks: u64) -> LinuxProcessIdentity {
        LinuxProcessIdentity { pid, start_ticks }
    }

    fn live_stat(ppid: u32, start_ticks: u64) -> ProcStat {
        ProcStat {
            ppid,
            live: true,
            start_ticks,
        }
    }

    #[test]
    fn descendant_scan_prunes_branch_when_parent_identity_changes() {
        let root = identity(10, 100);
        let parent = identity(20, 200);
        let child = identity(30, 300);
        let sibling = identity(40, 400);
        let sibling_child = identity(50, 500);
        for changes_during_listing in [false, true] {
            let mut snapshot = HashMap::from([
                (root.pid, vec![(parent, true), (sibling, true)]),
                (parent.pid, vec![(child, true)]),
                (sibling.pid, vec![(sibling_child, true)]),
            ]);
            let parent_live = live_stat(root.pid, 200);
            let mut parent_stats = vec![parent_live];
            if changes_during_listing {
                parent_stats.push(parent_live);
            }
            parent_stats.push(live_stat(1, 350));
            let mut parent_stats = parent_stats.into_iter();

            let descendants = verified_descendants(
                root,
                99,
                |pid| snapshot.remove(&pid).unwrap_or_default(),
                |pid| match pid {
                    10 => Some(live_stat(1, 100)),
                    20 => parent_stats.next(),
                    30 => Some(live_stat(parent.pid, 300)),
                    40 => Some(live_stat(root.pid, 400)),
                    50 => Some(live_stat(sibling.pid, 500)),
                    _ => None,
                },
            );

            assert_eq!(descendants, [parent, sibling, sibling_child]);
            assert_eq!(
                snapshot.contains_key(&parent.pid),
                !changes_during_listing,
                "skip lookup for an already reused PID, and prune a changed parent after lookup"
            );
        }
    }

    #[test]
    fn descendant_scan_skips_children_with_changed_metadata() {
        let root = identity(10, 100);
        let reparented = identity(20, 200);
        let changed_identity = identity(30, 300);
        let stable = identity(40, 400);
        let disappeared = identity(50, 500);
        let nested = identity(60, 600);
        let mut snapshot = HashMap::from([
            (
                root.pid,
                vec![
                    (reparented, true),
                    (changed_identity, true),
                    (stable, true),
                    (disappeared, true),
                ],
            ),
            (changed_identity.pid, vec![(nested, true)]),
        ]);

        let descendants = verified_descendants(
            root,
            99,
            |pid| snapshot.remove(&pid).unwrap_or_default(),
            |pid| match pid {
                10 => Some(live_stat(1, 100)),
                20 => Some(live_stat(1, 200)),
                30 => Some(live_stat(root.pid, 301)),
                40 => Some(live_stat(root.pid, 400)),
                60 => Some(live_stat(changed_identity.pid, 600)),
                _ => None,
            },
        );

        assert_eq!(descendants, [stable]);
    }

    #[test]
    fn child_index_probe_recovers_after_file_descriptor_exhaustion() {
        let available = std::sync::OnceLock::new();
        assert!(!probe_child_index(
            &available,
            || Err(std::io::Error::from_raw_os_error(libc::EMFILE)),
            |_| panic!("a transient error does not mean the kernel lacks child lists"),
        ));
        assert!(available.get().is_none());
        assert!(probe_child_index(&available, || Ok(()), |_| unreachable!()));
        assert!(probe_child_index(
            &available,
            || panic!("a successful probe should be cached"),
            |_| unreachable!(),
        ));
    }

    #[test]
    fn child_index_probe_remembers_missing_child_lists() {
        let available = std::sync::OnceLock::new();
        assert!(!probe_child_index(
            &available,
            || Err(std::io::ErrorKind::NotFound.into()),
            |error| assert_eq!(error.kind(), std::io::ErrorKind::NotFound),
        ));
        assert!(!probe_child_index(
            &available,
            || panic!("missing child lists should be cached"),
            |_| panic!("missing support should be reported only once"),
        ));
    }

    #[test]
    fn reads_children_spawned_by_a_nonleader_thread() {
        use std::sync::mpsc;
        use std::time::Duration;

        // Concurrent test threads exiting during /proc/<pid>/task enumeration can
        // hide a live worker. Keep the one-shot scan in a stable thread group.
        const ISOLATED: &str = "WEGENT_TEST_ISOLATED_CHILD_INDEX";
        if std::env::var_os(ISOLATED).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "linux_tree::tests::reads_children_spawned_by_a_nonleader_thread",
                    "--nocapture",
                ])
                .env(ISOLATED, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "isolated child index test failed: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }

        let (pid_tx, pid_rx) = mpsc::channel();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            let mut child = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            let _ = pid_tx.send(child.id());
            let _ = stop_rx.recv();
            let _ = child.kill();
            let _ = child.wait();
        });
        let pid = pid_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let children = read_direct_children(std::process::id());
        drop(stop_tx);
        worker.join().unwrap();

        assert!(children
            .iter()
            .any(|(child, live)| child.pid == pid && *live));
    }

    fn sample_stat(
        comm: &str,
        state: &str,
        ppid: u32,
        num_threads: usize,
        start_ticks: u64,
    ) -> String {
        // Fields 5..=19 (15 fields), then field 20 (num_threads), field 21 (0), field 22 (starttime).
        let filler = ["0"; 15].join(" ");
        format!("42 ({comm}) {state} {ppid} {filler} {num_threads} 0 {start_ticks} 0")
    }

    #[test]
    fn stat_parses_parent_threads_and_start_ticks_after_odd_comm() {
        assert_eq!(
            parse_stat(&sample_stat("odd ) ( name", "S", 7, 1, 987654)),
            Some(ProcStat {
                ppid: 7,
                live: true,
                start_ticks: 987654,
            })
        );
        assert_eq!(
            parse_stat(&sample_stat("odd ) ( name", "Z", 7, 1, 987654)),
            Some(ProcStat {
                ppid: 7,
                live: false,
                start_ticks: 987654,
            })
        );
        assert_eq!(
            parse_stat(&sample_stat("multithreaded", "Z", 7, 2, 987654)),
            Some(ProcStat {
                ppid: 7,
                live: true,
                start_ticks: 987654,
            })
        );
        assert_eq!(parse_stat("42 (incomplete) S 7"), None);
    }
}
