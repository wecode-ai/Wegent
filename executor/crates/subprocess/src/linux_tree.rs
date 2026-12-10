use std::{
    collections::{HashMap, VecDeque},
    fs,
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
    if root.pid == 0 {
        return;
    }
    // A descendant may have forked during the previous scan.
    for _ in 0..3 {
        if !root_matches(root) {
            return;
        }
        let descendants = descendant_identities(root, std::process::id());
        if descendants.is_empty() {
            break;
        }
        // Signal leaves first to minimize reparenting while walking the snapshot.
        for descendant in descendants.into_iter().rev() {
            signal_verified_process(descendant);
        }
    }
}

fn root_matches(root: LinuxProcessIdentity) -> bool {
    read_proc_stat(root.pid).is_some_and(|stat| stat.start_ticks == root.start_ticks)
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

fn descendant_identities(root: LinuxProcessIdentity, own_pid: u32) -> Vec<LinuxProcessIdentity> {
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut children: HashMap<u32, Vec<(LinuxProcessIdentity, bool)>> = HashMap::new();
    let mut saw_matching_root = false;
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(raw) = fs::read(entry.path().join("stat")) else {
            continue;
        };
        let Some(stat) = parse_stat(&String::from_utf8_lossy(&raw)) else {
            continue;
        };
        if pid == root.pid {
            if stat.start_ticks != root.start_ticks {
                return Vec::new();
            }
            saw_matching_root = true;
            continue;
        }
        children.entry(stat.ppid).or_default().push((
            LinuxProcessIdentity {
                pid,
                start_ticks: stat.start_ticks,
            },
            stat.live,
        ));
    }
    if !saw_matching_root {
        return Vec::new();
    }

    verified_descendants(root, own_pid, children, read_proc_stat)
}

fn verified_descendants(
    root: LinuxProcessIdentity,
    own_pid: u32,
    mut children: HashMap<u32, Vec<(LinuxProcessIdentity, bool)>>,
    mut read_stat: impl FnMut(u32) -> Option<ProcStat>,
) -> Vec<LinuxProcessIdentity> {
    let mut descendants = Vec::new();
    let mut queue = VecDeque::from([root]);
    while let Some(parent) = queue.pop_front() {
        let Some(mut candidates) = children.remove(&parent.pid) else {
            continue;
        };
        candidates.retain_mut(|(child, live)| {
            let Some(stat) = read_stat(child.pid) else {
                return false;
            };
            *live = stat.live;
            stat.start_ticks == child.start_ticks && stat.ppid == parent.pid
        });
        // Check the parent's identity after reading the child edges so a
        // numeric PPID is only accepted for the parent's recorded lifetime.
        if !read_stat(parent.pid).is_some_and(|stat| stat.start_ticks == parent.start_ticks) {
            continue;
        }
        for (identity, live) in candidates {
            if identity.pid == root.pid {
                continue;
            }
            if live && identity.pid != own_pid {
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
    use super::{parse_stat, verified_descendants, LinuxProcessIdentity, ProcStat};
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
        let snapshot = HashMap::from([
            (root.pid, vec![(parent, true), (sibling, true)]),
            (parent.pid, vec![(child, true)]),
            (sibling.pid, vec![(sibling_child, true)]),
        ]);
        // The parent matches when observed as a child of the root. Its
        // identity no longer matches when its own children are considered.
        let mut parent_stats = [live_stat(root.pid, 200), live_stat(1, 350)].into_iter();

        let descendants = verified_descendants(root, 99, snapshot, |pid| match pid {
            10 => Some(live_stat(1, 100)),
            20 => parent_stats.next(),
            30 => Some(live_stat(parent.pid, 300)),
            40 => Some(live_stat(root.pid, 400)),
            50 => Some(live_stat(sibling.pid, 500)),
            _ => None,
        });

        assert_eq!(descendants, [parent, sibling, sibling_child]);
    }

    #[test]
    fn descendant_scan_skips_children_with_changed_metadata() {
        let root = identity(10, 100);
        let reparented = identity(20, 200);
        let changed_identity = identity(30, 300);
        let stable = identity(40, 400);
        let disappeared = identity(50, 500);
        let nested = identity(60, 600);
        let snapshot = HashMap::from([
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

        let descendants = verified_descendants(root, 99, snapshot, |pid| match pid {
            10 => Some(live_stat(1, 100)),
            20 => Some(live_stat(1, 200)),
            30 => Some(live_stat(root.pid, 301)),
            40 => Some(live_stat(root.pid, 400)),
            60 => Some(live_stat(changed_identity.pid, 600)),
            _ => None,
        });

        assert_eq!(descendants, [stable]);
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
