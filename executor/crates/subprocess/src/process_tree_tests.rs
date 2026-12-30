use super::{
    linux_tree::{capture_root, signal_verified_process, LinuxProcessIdentity},
    run_prepared_command, GroupedChild, ProcessTreeGuard, TreeKillingChild,
};
use std::{cell::RefCell, fs, path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    process::Command,
    time::{sleep, timeout},
};

const DEADLINE: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(10);

struct DescendantFixture {
    dir: tempfile::TempDir,
    identities: RefCell<Vec<LinuxProcessIdentity>>,
}

impl DescendantFixture {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            identities: RefCell::new(Vec::new()),
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join("descendants")
    }

    fn command(&self, root_action: &str) -> Command {
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg(
                r#"
                setsid sh -c 'sleep 60 & printf "%s %s\n" "$$" "$!" > "$1"; wait' sh "$1" \
                    </dev/null >/dev/null 2>&1 &
                case "$2" in
                    wait) wait ;;
                    hold) wait; exec sleep 60 ;;
                    exit) while [ ! -s "$1" ]; do sleep 0.01; done ;;
                esac
                exit 0
                "#,
            )
            .arg("sh")
            .arg(self.path())
            .arg(root_action)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    fn read_pids(&self) -> Option<[u32; 2]> {
        let content = fs::read_to_string(self.path()).ok()?;
        // Only use a complete record (the shell may still be writing it).
        let (session, grandchild) = content.strip_suffix('\n')?.split_once(' ')?;
        Some([session.parse().ok()?, grandchild.parse().ok()?])
    }

    async fn wait_for_detached_descendants(&self) -> [u32; 2] {
        let pids = timeout(DEADLINE, async {
            loop {
                if let Some(pids) = self.read_pids() {
                    break pids;
                }
                sleep(POLL_INTERVAL).await;
            }
        })
        .await
        .expect("detached shell did not write its session leader and grandchild PIDs");
        for pid in pids {
            assert!(is_live(pid), "expected live descendant {pid}");
            // SAFETY: getsid queries the session of the positive PID from the fixture.
            assert_eq!(unsafe { libc::getsid(pid as libc::pid_t) }, pids[0] as i32);
        }
        *self.identities.borrow_mut() = pids
            .into_iter()
            .filter_map(|pid| capture_root(Some(pid)))
            .collect();
        pids
    }
}

impl Drop for DescendantFixture {
    fn drop(&mut self) {
        for identity in self.identities.borrow().iter().copied() {
            if is_live(identity.pid) {
                signal_verified_process(identity);
            }
        }
    }
}

fn is_live(pid: u32) -> bool {
    // A killed orphan can remain visible as a zombie until its new parent reaps it.
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            stat.rsplit_once(')')?
                .1
                .split_whitespace()
                .next()?
                .chars()
                .next()
        })
        .is_some_and(|state| !matches!(state, 'Z' | 'X'))
}

async fn assert_terminated<const N: usize>(pids: [u32; N]) {
    timeout(DEADLINE, async {
        while pids.into_iter().any(is_live) {
            sleep(POLL_INTERVAL).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let live = pids
            .into_iter()
            .filter(|&pid| is_live(pid))
            .collect::<Vec<_>>();
        panic!("processes survived termination: {live:?}");
    });
}

#[tokio::test]
async fn process_tree_guard_kills_detached_descendants_but_not_root() {
    for prepare_child in [false, true] {
        let fixture = DescendantFixture::new();
        let mut command = fixture.command("wait");
        let (mut root, tree) = if prepare_child {
            let mut tree = ProcessTreeGuard::prepare_child(&mut command).unwrap();
            let root = command.spawn().unwrap();
            tree.attach_child(&root).unwrap();
            (root, tree)
        } else {
            let root = command.spawn().unwrap();
            let tree = ProcessTreeGuard::new(Some(root.id().unwrap()));
            (root, tree)
        };
        let pids = fixture.wait_for_detached_descendants().await;
        drop(tree);
        assert_terminated(pids).await;
        let status = timeout(DEADLINE, root.wait()).await.unwrap().unwrap();
        assert!(status.success(), "the guard killed the root: {status}");
    }
}

#[tokio::test]
async fn aborting_run_prepared_command_kills_detached_descendants() {
    for input in [None, Some("input\n".to_owned())] {
        let fixture = DescendantFixture::new();
        let handle = tokio::spawn(run_prepared_command(fixture.command("wait"), input));
        let pids = fixture.wait_for_detached_descendants().await;
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
        assert_terminated(pids).await;
    }
}

#[tokio::test]
async fn aborting_tree_killing_child_wait_kills_detached_descendants() {
    let fixture = DescendantFixture::new();
    let mut command = fixture.command("hold");
    // The wrapper, not the caller, must own kill-on-drop for the root.
    command.kill_on_drop(false);
    let mut child = TreeKillingChild::spawn(&mut command).unwrap();
    let pid = child.child_mut().id().unwrap();
    let handle = tokio::spawn(async move { child.child_mut().wait().await });
    let [session, grandchild] = fixture.wait_for_detached_descendants().await;
    handle.abort();
    assert!(handle.await.unwrap_err().is_cancelled());
    assert_terminated([pid, session, grandchild]).await;
}

#[tokio::test]
async fn aborting_grouped_child_wait_kills_detached_descendants() {
    let fixture = DescendantFixture::new();
    let mut command = fixture.command("hold");
    let mut child = GroupedChild::spawn(&mut command).unwrap();
    let pid = child.child.as_ref().unwrap().id().unwrap();
    let handle = tokio::spawn(async move { child.wait().await });
    let [session, grandchild] = fixture.wait_for_detached_descendants().await;

    handle.abort();
    assert!(handle.await.unwrap_err().is_cancelled());
    assert_terminated([pid, session, grandchild]).await;
}

#[tokio::test]
async fn disarmed_guard_leaves_live_descendants_running() {
    let fixture = DescendantFixture::new();
    let mut root = fixture.command("wait").spawn().unwrap();
    let mut tree = ProcessTreeGuard::new(root.id());
    let pids = fixture.wait_for_detached_descendants().await;
    tree.disarm().unwrap();
    drop(tree);
    // The root cannot complete while the session leader is alive. Keep it
    // unreaped and verify the guard remains inert even with intact parent links.
    assert!(root.try_wait().unwrap().is_none());
    assert!(pids.into_iter().all(is_live));
}

#[tokio::test]
async fn completed_command_preserves_background_hook() {
    let fixture = DescendantFixture::new();
    let output = timeout(
        DEADLINE,
        run_prepared_command(fixture.command("exit"), None),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success());
    let pids = fixture.wait_for_detached_descendants().await;
    assert!(pids.into_iter().all(is_live));
}

#[tokio::test]
async fn stale_root_identity_does_not_signal_descendants_of_reused_pid() {
    let fixture = DescendantFixture::new();
    let mut root = fixture.command("wait").spawn().unwrap();
    let mut tree = ProcessTreeGuard::new(root.id());
    let pids = fixture.wait_for_detached_descendants().await;
    // Simulate a recycled numeric PID whose current /proc start_ticks no longer match.
    if let Some(identity) = tree.root.as_mut() {
        identity.start_ticks = identity.start_ticks.wrapping_add(1);
    }
    tree.terminate();
    assert!(pids.into_iter().all(is_live));
    let _ = root.kill().await;
}
