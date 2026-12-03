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
    let path = root.join(name);
    let name = CString::new(path.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .unwrap()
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
async fn startup_and_reopen_failures_reap_without_leaking_or_retrying() {
    for reopen in [false, true] {
        for failure in ["timeout", "invalid", "exit"] {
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
            body.push_str(if failure == "exit" {
                "exit 1"
            } else {
                "exec sleep 30"
            });
            let root = fixture(&body);
            let args = command();
            if reopen {
                assert_eq!(
                    open(root.path(), &args, 1).await.unwrap(),
                    json!({"status":"opened"})
                );
            }
            let error = open(root.path(), &args, 1).await.unwrap_err();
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
        r#"printf '%s\n' '{"status":"opened","api_key":"synthetic-private-configuration-output"}' '{"status":"configured"}'
exit 0"#,
    );
    assert_eq!(
        open(root.path(), &command(), TIMEOUT).await.unwrap(),
        json!({"status":"opened"})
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
async fn cancelling_one_package_reaps_only_its_configuration_process() {
    let body = r#"printf '{"status":"opened"}\n'
while IFS= read -r request; do
  [ "$request" = open ]
  printf '{"status":"opened"}\n'
done"#;
    let removed_package = fixture(body);
    let kept_package = fixture(body);
    for package in [&removed_package, &kept_package] {
        assert_eq!(
            open(package.path(), &command(), TIMEOUT).await.unwrap(),
            json!({"status":"opened"})
        );
    }
    let guard =
        super::super::MarketplaceRemoval::begin(removed_package.path().canonicalize().unwrap())
            .unwrap();
    super::super::cancel_plugin_configuration_sessions(removed_package.path()).await;
    assert!(!registered(removed_package.path()));
    assert_reaped(pids(removed_package.path())[0]);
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
    stop(removed_package.path(), replaced[1]).await;
    stop(kept_package.path(), children[0]).await;
}
