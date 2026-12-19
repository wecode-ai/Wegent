#![cfg(unix)]

use super::*;
use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::{ffi::OsStrExt, fs::OpenOptionsExt},
};
use tokio::io::unix::AsyncFd;

const SECRET: &str = "synthetic-private-configuration-output";
const TIMEOUT: u64 = 5;

fn fixture(body: &str) -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join(".codex-plugin")).unwrap();
    fs::write(
        root.path().join(".codex-plugin/plugin.json"),
        r#"{"name":"configuration-fixture","version":"1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        root.path().join("settings.sh"),
        format!(
            "set -eu\n[ \"${{WEWORK_PLUGIN_CONFIGURATION_SESSION:-}}\" = 1 ]\nprintf '%s\\n' \"$$\" >> child.pids\n{body}\n"
        ),
    )
    .unwrap();
    root
}

fn command() -> Vec<String> {
    vec!["settings.sh".to_owned()]
}

fn registered(root: &Path) -> bool {
    sessions()
        .lock()
        .unwrap()
        .contains_key(&root.canonicalize().unwrap())
}

fn pids(root: &Path) -> Vec<i32> {
    fs::read_to_string(root.join("child.pids"))
        .unwrap()
        .lines()
        .map(|line| line.parse().unwrap())
        .collect()
}

async fn removed(root: &Path) {
    tokio::time::timeout(Duration::from_secs(TIMEOUT), async {
        while registered(root) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("The completed configuration session must leave the registry");
}

fn assert_reaped(pid: i32) {
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "Child {pid} is alive");
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH),
        "The configuration child must be killed and reaped"
    );
}

async fn stop(root: &Path, pid: i32) {
    assert_eq!(unsafe { libc::kill(pid, libc::SIGTERM) }, 0);
    removed(root).await;
    assert_reaped(pid);
}

fn pipe(root: &Path, name: &str) -> File {
    let path = fifo(root, name);
    OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .unwrap()
}

fn fifo(root: &Path, name: &str) -> PathBuf {
    let path = root.join(name);
    let name = CString::new(path.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    path
}

fn service(root: &Path) -> AsyncFd<File> {
    let path = fifo(root, "service");
    AsyncFd::new(
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .unwrap(),
    )
    .unwrap()
}

fn wrapper_fixture() -> tempfile::TempDir {
    let root = fixture("sh helper.sh\nexit $?");
    fs::write(
        root.path().join("helper.sh"),
        r#"set -eu
exec 3>service
printf '%s\n' "$$" >&3
printf '{"status":"opened"}\n'
while IFS= read -r request; do
  [ "$request" = open ]
  printf '{"status":"opened"}\n'
done"#,
    )
    .unwrap();
    root
}

fn assert_exited_descendant(pid: i32) {
    let output = std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let state = String::from_utf8(output.stdout).unwrap();
    // The wrapper owns this helper, so this executor cannot reap it. Linux
    // container PID 1 may retain the dead orphan until its next reap.
    assert!(
        state.trim().is_empty() || state.trim().starts_with('Z'),
        "Configuration helper {pid} must have exited, observed state {state:?}"
    );
}

async fn event(pipe: &AsyncFd<File>) -> String {
    tokio::time::timeout(Duration::from_secs(TIMEOUT), async {
        let mut bytes = [0; 128];
        loop {
            let mut ready = pipe.readable().await.unwrap();
            match ready.try_io(|pipe| {
                let mut reader = pipe.get_ref();
                reader.read(&mut bytes)
            }) {
                Ok(Ok(size)) => return String::from_utf8(bytes[..size].to_vec()).unwrap(),
                Ok(Err(error)) => panic!("Cannot read fixture event: {error}"),
                Err(_) => continue,
            }
        }
    })
    .await
    .expect("The real configuration process must emit its fixture event")
}

async fn assert_service_closed(service: &AsyncFd<File>) {
    tokio::time::timeout(Duration::from_secs(TIMEOUT), async {
        let mut checks = tokio::time::interval(Duration::from_millis(10));
        loop {
            // On macOS a drained FIFO may reach EOF without another readable event.
            // Check the nonblocking read itself to observe the writer's closure.
            let mut bytes = [0; 1];
            match service.get_ref().read(&mut bytes) {
                Ok(0) => return,
                Ok(_) => panic!("Unexpected data from the configuration helper"),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    checks.tick().await;
                }
                Err(error) => panic!("Cannot read configuration helper service: {error}"),
            }
        }
    })
    .await
    .expect("Cancellation must close the helper service");
}

#[tokio::test]
async fn concurrent_opens_and_idle_reopen_keep_the_same_process() {
    let root = fixture(
        r#"printf '{"status":"opened","api_key":"synthetic-private-configuration-output"}\n'
while IFS= read -r request; do
  [ "$request" = open ]
  printf '%s\n' "$$" >> reopen.pids
  printf '{"status":"opened","api_key":"synthetic-private-configuration-output"}\n'
done"#,
    );
    let args = command();
    let (first, second, third) = tokio::join!(
        open(root.path(), &args, TIMEOUT),
        open(root.path(), &args, TIMEOUT),
        open(root.path(), &args, TIMEOUT)
    );
    for result in [first, second, third] {
        assert_eq!(result.unwrap(), json!({"status":"opened"}));
    }
    assert!(registered(root.path()));
    let children = pids(root.path());
    assert_eq!(children.len(), 1, "Concurrent opens must share one child");

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(24 * 60 * 60)).await;
    tokio::time::resume();

    assert_eq!(
        open(root.path(), &args, TIMEOUT).await.unwrap(),
        json!({"status":"opened"})
    );
    let reopened: Vec<i32> = fs::read_to_string(root.path().join("reopen.pids"))
        .unwrap()
        .lines()
        .map(|line| line.parse().unwrap())
        .collect();
    assert_eq!(reopened, vec![children[0]; 3]);
    assert_eq!(pids(root.path()), children);
    stop(root.path(), children[0]).await;
}

#[tokio::test]
async fn terminal_status_racing_with_reopen_starts_a_new_process() {
    for status in ["configured", "cancelled"] {
        let root = fixture(&format!(
            r#"printf '{{"status":"opened"}}\n'
if [ ! -e first.started ]; then
  : > first.started
  IFS= read -r request < terminal
  printf '{{"status":"{status}"}}\n'
  printf 'terminal\n' > events
  IFS= read -r request < finish
  exit 0
fi
while IFS= read -r request; do
  [ "$request" = open ]
  printf '{{"status":"opened"}}\n'
done"#
        ));
        let mut terminal = pipe(root.path(), "terminal");
        let mut finish = pipe(root.path(), "finish");
        let events = AsyncFd::new(pipe(root.path(), "events")).unwrap();
        let args = command();
        assert_eq!(
            open(root.path(), &args, TIMEOUT).await.unwrap(),
            json!({"status":"opened"})
        );
        terminal.write_all(b"finish\n").unwrap();
        assert_eq!(event(&events).await, "terminal\n");
        let requests = sessions()
            .lock()
            .unwrap()
            .get(&root.path().canonicalize().unwrap())
            .unwrap()
            .requests
            .clone();
        tokio::time::timeout(Duration::from_secs(TIMEOUT), requests.closed())
            .await
            .expect("The host must receive the terminal status before the child exits");

        let (reopened, ()) = tokio::join!(open(root.path(), &args, TIMEOUT), async {
            finish.write_all(b"exit\n").unwrap();
        });
        assert_eq!(reopened.unwrap(), json!({"status":"opened"}));
        let children = pids(root.path());
        assert_eq!(children.len(), 2, "A terminal session must not be reopened");
        assert_ne!(children[0], children[1]);
        assert_reaped(children[0]);
        assert!(registered(root.path()));
        stop(root.path(), children[1]).await;
    }
}

#[tokio::test]
async fn terminal_status_after_a_live_reopen_request_starts_a_new_process() {
    for status in ["configured", "cancelled"] {
        let root = fixture(&format!(
            r#"printf '{{"status":"opened"}}\n'
if [ ! -e first.started ]; then
  : > first.started
  IFS= read -r request
  [ "$request" = open ]
  printf 'reopen\n' > events
  IFS= read -r request < terminal
  printf '{{"status":"{status}"}}\n'
  IFS= read -r request < finish
  exit 0
fi
while IFS= read -r request; do
  [ "$request" = open ]
  printf '{{"status":"opened"}}\n'
done"#
        ));
        let mut terminal = pipe(root.path(), "terminal");
        let mut finish = pipe(root.path(), "finish");
        let events = AsyncFd::new(pipe(root.path(), "events")).unwrap();
        assert_eq!(
            open(root.path(), &command(), TIMEOUT).await.unwrap(),
            json!({"status":"opened"})
        );
        let mut phase = sessions()
            .lock()
            .unwrap()
            .get(&root.path().canonicalize().unwrap())
            .unwrap()
            .phase
            .clone();
        let target = root.path().to_owned();
        let reopening = tokio::spawn(async move { open(&target, &command(), TIMEOUT).await });
        assert_eq!(event(&events).await, "reopen\n");
        assert_eq!(pids(root.path()).len(), 1);
        terminal.write_all(b"close\n").unwrap();
        tokio::time::timeout(
            Duration::from_secs(TIMEOUT),
            phase.wait_for(|phase| *phase == Phase::Closing),
        )
        .await
        .unwrap()
        .unwrap();
        finish.write_all(b"exit\n").unwrap();
        assert_eq!(
            reopening.await.unwrap().unwrap(),
            json!({"status":"opened"})
        );
        assert!(
            *phase.borrow() == Phase::Closed,
            "A successful terminal response must close normally"
        );
        let children = pids(root.path());
        assert_eq!(children.len(), 2);
        assert_reaped(children[0]);
        stop(root.path(), children[1]).await;
    }
}

#[tokio::test]
async fn startup_and_reopen_failures_reap_without_leaking_or_retrying() {
    for reopen in [false, true] {
        for failure in ["timeout", "invalid", "exit", "terminal_nonzero"] {
            let mut body = String::new();
            if reopen {
                body.push_str(
                    "printf '{\"status\":\"opened\"}\\n'\nIFS= read -r request\n[ \"$request\" = open ]\n",
                );
            }
            body.push_str(&format!("printf '{SECRET}\\n' >&2\n"));
            if failure == "invalid" {
                body.push_str(&format!(
                    "printf '{{\"status\":\"invalid\",\"api_key\":\"{SECRET}\"}}\\n'\n"
                ));
            }
            if failure == "terminal_nonzero" {
                body.push_str("printf '{\"status\":\"configured\"}\\n'\n");
            }
            body.push_str(if matches!(failure, "exit" | "terminal_nonzero") {
                "exit 1"
            } else {
                "exec sleep 30"
            });
            let root = fixture(&body);
            let args = command();
            // Protocol failures must reach the child; reserve the short deadline for timeout cases.
            let timeout = if failure == "timeout" { 1 } else { TIMEOUT };
            if reopen {
                assert_eq!(
                    open(root.path(), &args, TIMEOUT).await.unwrap(),
                    json!({"status":"opened"})
                );
            }
            let error = open(root.path(), &args, timeout).await.unwrap_err();
            assert_eq!(error.code, "plugin_configuration_failed");
            assert!(!error.message.contains(SECRET));
            assert!(!registered(root.path()));
            let children = pids(root.path());
            assert_eq!(children.len(), 1, "A failed request must not be retried");
            assert_reaped(children[0]);
        }
    }
}

#[tokio::test]
async fn buffered_opened_then_configured_and_successful_exit_is_acknowledged() {
    let root = fixture(
        r#"printf 'ready\n' > events
IFS= read -r request < terminal
printf '%s\n' '{"status":"opened","api_key":"synthetic-private-configuration-output"}' '{"status":"configured"}'
exit 0"#,
    );
    let mut terminal = pipe(root.path(), "terminal");
    let events = AsyncFd::new(pipe(root.path(), "events")).unwrap();
    let target = root.path().to_owned();
    let opening = tokio::spawn(async move { open(&target, &command(), TIMEOUT).await });
    assert_eq!(event(&events).await, "ready\n");
    let mut phase = sessions()
        .lock()
        .unwrap()
        .get(&root.path().canonicalize().unwrap())
        .unwrap()
        .phase
        .clone();
    terminal.write_all(b"finish\n").unwrap();
    assert_eq!(opening.await.unwrap().unwrap(), json!({"status":"opened"}));
    assert!(
        closed_normally(&mut phase).await,
        "Buffered opened and configured must close normally"
    );
    removed(root.path()).await;
    let children = pids(root.path());
    assert_eq!(children.len(), 1);
    assert_reaped(children[0]);
}

#[tokio::test]
async fn cancelling_the_startup_rpc_reaps_the_unacknowledged_child() {
    let root = fixture("printf 'started\\n' > events\nexec sleep 30");
    let events = AsyncFd::new(pipe(root.path(), "events")).unwrap();
    let target = root.path().to_owned();
    let opening = tokio::spawn(async move { open(&target, &command(), TIMEOUT).await });
    assert_eq!(event(&events).await, "started\n");
    assert!(registered(root.path()));
    opening.abort();
    assert!(opening.await.unwrap_err().is_cancelled());
    removed(root.path()).await;
    let children = pids(root.path());
    assert_eq!(children.len(), 1);
    assert_reaped(children[0]);
}

#[tokio::test]
async fn package_mutations_invalidate_declarations_before_session_admission() {
    use wegent_plugin_packages::plugin_configuration::{
        read_configuration, PluginConfiguration, CONFIGURATION_FILENAME,
    };
    let root = fixture(
        r#"printf '%s' "$1" > selected.argument
printf '{"status":"opened"}\n'
while IFS= read -r request; do
  printf '{"status":"opened"}\n'
done"#,
    );
    let before = super::super::configuration_generation();
    fs::write(
        root.path().join(CONFIGURATION_FILENAME),
        r#"{"command":["settings.sh","old"],"mode":"interactive"}"#,
    )
    .unwrap();
    let selected =
        PluginConfiguration::parse(read_configuration(root.path()).unwrap().unwrap()).unwrap();
    let canonical_root = root.path().canonicalize().unwrap();
    let mutation = super::super::MarketplaceRemoval::begin(canonical_root.clone()).unwrap();
    let during = super::super::configuration_generation();
    fs::write(
        root.path().join(CONFIGURATION_FILENAME),
        r#"{"command":["settings.sh","new"],"mode":"interactive"}"#,
    )
    .unwrap();
    let backup = root.path().with_extension(Uuid::new_v4().to_string());
    fs::rename(root.path(), &backup).unwrap();
    assert!(
        open_selected(root.path(), &selected.command, TIMEOUT, before)
            .await
            .unwrap()
            .is_none(),
        "A stale selection must retry even during the package rename gap"
    );
    assert_eq!(
        open(&canonical_root, &selected.command, TIMEOUT)
            .await
            .unwrap_err()
            .code,
        "marketplace_removal_in_progress"
    );
    drop(mutation);
    for generation in [before, during] {
        assert!(
            open_selected(root.path(), &selected.command, TIMEOUT, generation)
                .await
                .unwrap()
                .is_none()
        );
        assert!(!sessions().lock().unwrap().contains_key(&canonical_root));
        assert!(
            !root.path().join("child.pids").exists(),
            "A stale declaration must not launch a child"
        );
    }
    assert_eq!(
        open(root.path(), &selected.command, TIMEOUT)
            .await
            .unwrap_err()
            .code,
        "plugin_configuration_failed",
        "A missing path from the current generation must remain an error"
    );
    fs::rename(backup, root.path()).unwrap();
    let selected =
        PluginConfiguration::parse(read_configuration(root.path()).unwrap().unwrap()).unwrap();
    assert_eq!(
        open(root.path(), &selected.command, TIMEOUT).await.unwrap(),
        json!({"status":"opened"})
    );
    assert_eq!(
        fs::read_to_string(root.path().join("selected.argument")).unwrap(),
        "new"
    );
    stop(root.path(), pids(root.path())[0]).await;
}

#[tokio::test]
async fn cancelling_one_package_reaps_only_its_configuration_process() {
    let removed_package = wrapper_fixture();
    let kept_package = wrapper_fixture();
    let removed_service = service(removed_package.path());
    let kept_service = service(kept_package.path());
    for package in [&removed_package, &kept_package] {
        assert_eq!(
            open(package.path(), &command(), TIMEOUT).await.unwrap(),
            json!({"status":"opened"})
        );
    }
    let removed_helper: i32 = event(&removed_service).await.trim().parse().unwrap();
    let kept_helper: i32 = event(&kept_service).await.trim().parse().unwrap();
    for (package, helper) in [
        (&removed_package, removed_helper),
        (&kept_package, kept_helper),
    ] {
        let wrapper = pids(package.path())[0];
        assert_ne!(wrapper, helper, "The shell must retain a foreground helper");
        assert_eq!(unsafe { libc::getpgid(wrapper) }, wrapper);
        assert_eq!(unsafe { libc::getpgid(helper) }, wrapper);
        assert_ne!(unsafe { libc::getpgrp() }, wrapper);
    }
    let guard =
        super::super::MarketplaceRemoval::begin(removed_package.path().canonicalize().unwrap())
            .unwrap();
    super::super::cancel_plugin_configuration_sessions(removed_package.path()).await;
    assert!(!registered(removed_package.path()));
    assert_reaped(pids(removed_package.path())[0]);
    assert_service_closed(&removed_service).await;
    assert_exited_descendant(removed_helper);
    assert_eq!(unsafe { libc::kill(kept_helper, 0) }, 0);
    assert!(registered(kept_package.path()));
    assert_eq!(
        open(removed_package.path(), &command(), TIMEOUT)
            .await
            .unwrap_err()
            .code,
        "marketplace_removal_in_progress"
    );
    assert_eq!(
        open(kept_package.path(), &command(), TIMEOUT)
            .await
            .unwrap(),
        json!({"status":"opened"})
    );
    let children = pids(kept_package.path());
    assert_eq!(children.len(), 1);
    drop(guard);
    assert_eq!(
        open(removed_package.path(), &command(), TIMEOUT)
            .await
            .unwrap(),
        json!({"status":"opened"})
    );
    let replaced = pids(removed_package.path());
    assert_eq!(replaced.len(), 2);
    let replacement_helper: i32 = event(&removed_service).await.trim().parse().unwrap();
    cancel(removed_package.path()).await;
    cancel(kept_package.path()).await;
    for (package, wrapper, helper, service) in [
        (
            &removed_package,
            replaced[1],
            replacement_helper,
            &removed_service,
        ),
        (&kept_package, children[0], kept_helper, &kept_service),
    ] {
        assert!(!registered(package.path()));
        assert_reaped(wrapper);
        assert_service_closed(service).await;
        assert_exited_descendant(helper);
    }
}
