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
    if !saw_matching_root || !root_matches(root) {
        return Vec::new();
    }

    let mut descendants = Vec::new();
    let mut queue = VecDeque::from([root.pid]);
    while let Some(parent) = queue.pop_front() {
        for (identity, live) in children.remove(&parent).into_iter().flatten() {
            if identity.pid != root.pid {
                if live && identity.pid != own_pid {
                    descendants.push(identity);
                }
                queue.push_back(identity.pid);
            }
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
    use super::{parse_stat, ProcStat};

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
