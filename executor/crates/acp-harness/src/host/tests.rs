// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[cfg(windows)]
#[tokio::test]
async fn windows_terminal_uses_authorized_directory() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path().join("task workspace");
    std::fs::create_dir(&cwd).unwrap();
    std::fs::write(cwd.join("marker.txt"), "authorized").unwrap();
    let mut host = Host::new(temp.path(), &[]).await.unwrap();
    let action = Action::Create {
        command: "cmd.exe".into(),
        args: Some(vec![
            "/d".into(),
            "/c".into(),
            "type".into(),
            "marker.txt".into(),
        ]),
        cwd: Some(cwd),
        env: None,
        output_byte_limit: None,
    };
    let (_guard, work) = host.start(1, action).unwrap();
    work.await.unwrap();
    let terminal = host.terminal("1").unwrap();
    let status = tokio::time::timeout(std::time::Duration::from_secs(5), terminal.wait())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status, json!({"exitCode":0}));
    assert_eq!(terminal.snapshot()["output"], "authorized");
}

#[tokio::test]
async fn approval_preview_does_not_truncate_the_write() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("note");
    let mut host = Host::new(dir.path(), &[]).await.unwrap();
    let text = format!("{}中文", "a".repeat(MAX_APPROVAL_BYTES - 1));
    let frame = |content: &str| json!({"method":"fs/write_text_file","params":{"path":path,"content":content}});
    let (action, Some(Event::Permission { tool_call, .. })) =
        Action::parse(frame(&text), 0).unwrap()
    else {
        panic!("missing approval")
    };
    assert_eq!(tool_call["rawInput"]["truncated"], true);
    assert_eq!(tool_call["rawInput"]["bytes"], text.len());
    assert_eq!(
        tool_call["rawInput"]["content"].as_str().unwrap().len(),
        MAX_APPROVAL_BYTES - 1
    );
    let (_guard, write) = host.start(0, action).unwrap();
    write.await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    assert!(matches!(
        Action::parse(frame(&"x".repeat(MAX_BYTES + 1)), 1),
        Err(-32602)
    ));
}

#[tokio::test]
async fn file_grant_cannot_follow_a_link_out_of_the_workspace_or_truncate_a_shared_inode() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("root");
    let secret = temp.path().join("outside");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(&secret, "private").unwrap();
    std::fs::hard_link(&secret, root.join("hard")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("../outside", root.join("soft")).unwrap();

    let mut host = Host::new(&root, &[]).await.unwrap();
    let paths = [
        root.join("hard"),
        #[cfg(unix)]
        root.join("soft"),
    ];
    for path in paths {
        let write = Action::Write {
            reservation: None,
            path: path.clone(),
            content: "changed".into(),
        };
        let read = Action::Read {
            path,
            line: None,
            limit: None,
        };
        for action in [read, write] {
            let (_guard, work) = host.start(1, action).unwrap();
            assert!(work.await.is_err());
        }
    }
    assert!(relative(&root, &root.join("../outside")).is_err());
    assert_eq!(std::fs::read_to_string(secret).unwrap(), "private");
}

#[cfg(unix)]
#[tokio::test]
async fn terminal_returns_a_utf8_suffix_and_exit_status_without_inheriting_parent_environment() {
    let temp = tempfile::tempdir().unwrap();
    let mut host = Host::new(temp.path(), &[]).await.unwrap();
    let action = Action::Create {
        command: "/bin/sh".into(),
        args: Some(vec![
            "-c".into(),
            r#"test -z "$CARGO_MANIFEST_DIR" && printf '始末' && exit 7"#.into(),
        ]),
        cwd: None,
        env: None,
        output_byte_limit: Some(4),
    };
    let (_guard, work) = host.start(1, action).unwrap();
    work.await.unwrap();
    let terminal = host.terminal("1").unwrap();
    let status = tokio::time::timeout(std::time::Duration::from_secs(5), terminal.wait())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(status, json!({"exitCode":7}));
    assert_eq!(
        terminal.snapshot(),
        json!({"output":"末","truncated":true,"exitStatus":status})
    );
}

#[cfg(unix)]
#[tokio::test]
async fn correlated_approval_cancellation_and_terminal_lifetime_share_the_prompt_loop() {
    use crate::{AcpSession, Control, Launch};
    use tokio::sync::mpsc;
    let temp = tempfile::tempdir().unwrap();
    let script = r#"
expect() {
    IFS= read -r line || exit 1
    case "$line" in *"$1"*) ;; *) exit 2 ;; esac
}
expect '"terminal":true'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
expect '"method":"session/new"'
echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s"}}'
expect '"method":"session/prompt"'
echo '{"jsonrpc":"2.0","id":7,"method":"terminal/create","params":{"sessionId":"foreign","command":"false"}}'
expect '"code":-32602'
printf '{"jsonrpc":"2.0","id":"7","method":"fs/write_text_file","params":{"sessionId":"s","path":"%s/unapproved","content":"blocked"}}\n' "$ROOT"
echo '{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":"7"}}'
expect '"code":-32800'
printf '{"jsonrpc":"2.0","id":8,"method":"fs/write_text_file","params":{"sessionId":"s","path":"%s/sub/file","content":"one\\ntwo\\nthree"}}\n' "$ROOT"
expect '"result":{}'
printf '{"jsonrpc":"2.0","id":9,"method":"fs/read_text_file","params":{"sessionId":"s","path":"%s/sub/file","line":2,"limit":1}}\n' "$ROOT"
expect '"content":"two\n"'
echo '{"jsonrpc":"2.0","id":10,"method":"terminal/create","params":{"sessionId":"s","command":"/bin/sh","args":["-c","sleep 60"]}}'
expect '"terminalId":"3"'
echo '{"jsonrpc":"2.0","id":11,"method":"terminal/wait_for_exit","params":{"sessionId":"s","terminalId":"3"}}'
echo '{"jsonrpc":"2.0","id":12,"method":"terminal/output","params":{"sessionId":"s","terminalId":"3"}}'
expect '"truncated":false'
echo '{"jsonrpc":"2.0","id":13,"method":"terminal/kill","params":{"sessionId":"s","terminalId":"3"}}'
IFS= read -r first || exit 3
IFS= read -r second || exit 4
case "$first$second" in *'"signal":'*) ;; *) exit 5 ;; esac
echo '{"jsonrpc":"2.0","id":14,"method":"terminal/release","params":{"sessionId":"s","terminalId":"3"}}'
expect '"result":{}'
echo '{"jsonrpc":"2.0","id":15,"method":"terminal/output","params":{"sessionId":"s","terminalId":"3"}}'
expect '"code":-32002'
echo '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}'
"#;
    let mut launch = Launch::stdio(
        "/bin/sh".into(),
        vec!["-c".into(), script.into()],
        temp.path().into(),
    );
    launch
        .env
        .insert("ROOT".into(), temp.path().to_str().unwrap().into());
    launch.enable_host_tools();
    let mut session = AcpSession::launch(&launch, None).await.unwrap();
    let (tx, rx) = mpsc::channel(4);
    let mut settled = Vec::new();
    let prompt = session.prompt(
        vec![json!({"type":"text","text":"test"})],
        rx,
        |event| match event {
            Event::Permission {
                request_id,
                host_request,
                ..
            } => {
                assert!(host_request);
                if request_id > 0 {
                    tx.try_send(Control::Approve {
                        request_id,
                        option_id: ALLOW.into(),
                    })
                    .unwrap();
                }
            }
            Event::InputSettled { request_id } => settled.push(request_id),
            _ => {}
        },
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), prompt)
        .await
        .unwrap()
        .unwrap();
    assert!(!temp.path().join("unapproved").exists());
    assert_eq!(settled, [0, 1, 2, 3]);
}

#[test]
fn approval_rejects_process_injection_and_oversized_arguments() {
    for name in [
        "Path",
        "Home",
        "USERPROFILE",
        "HOMEDRIVE",
        "APPDATA",
        "XDG_CONFIG_HOME",
        "LD_PRELOAD",
        "BASH_ENV",
        "NODE_OPTIONS",
        "DYLD_INSERT_LIBRARIES",
        "SECRET",
    ] {
        let frame = json!({"method":"terminal/create","params":{"command":"sh","env":[{"name":name,"value":"hidden"}]}});
        assert!(matches!(Action::parse(frame, 1), Err(-32602)));
    }
    let frame = json!({"method":"terminal/create","params":{"command":"echo","args":["a".repeat(MAX_APPROVAL_BYTES)]}});
    assert!(matches!(Action::parse(frame, 1), Err(-32602)));
    let frame = json!({"method":"other","params":{}});
    assert!(matches!(Action::parse(frame, 1), Err(-32601)));
}

#[tokio::test]
async fn only_explicit_workspace_roots_grant_access_to_siblings() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("root");
    let extra = temp.path().join("extra");
    let sibling = temp.path().join("extra-private");
    for path in [&root, &extra, &sibling] {
        std::fs::create_dir(path).unwrap();
    }
    let granted = extra.join("note");
    let unavailable = root.join("unmounted");
    let mut host = Host::new(&root, &[extra.clone(), unavailable.clone()])
        .await
        .unwrap();
    assert!(Host::new(&unavailable, &[]).await.is_err());
    std::fs::create_dir(&unavailable).unwrap();
    assert!(
        matches!(host.resolve(&unavailable.join("note")),Err(e) if e.kind()==io::ErrorKind::NotFound)
    );
    let write = Action::Write {
        reservation: None,
        path: granted.clone(),
        content: "scoped".into(),
    };
    let (guard, work) = host.start(0, write).unwrap();
    work.await.unwrap();
    assert!(!guard.try_cancel());
    assert_eq!(std::fs::read_to_string(&granted).unwrap(), "scoped");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let control = extra.join("control");
        std::fs::write(&control, "control").unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&granted), mode(&control));
    }
    assert!(host.resolve(&sibling.join("note")).is_err());
    assert!(host.resolve(&extra.join("../extra-private/note")).is_err());
    let restricted = Host::new(&root, &[]).await.unwrap();
    assert!(restricted.resolve(&granted).is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn releasing_a_reserved_terminal_prevents_late_spawn() {
    let temp = tempfile::tempdir().unwrap();
    let mut host = Host::new(temp.path(), &[]).await.unwrap();
    let create = Action::Create {
        command: "/bin/sh".into(),
        args: Some(vec!["-c".into(), "touch started".into()]),
        cwd: None,
        env: None,
        output_byte_limit: None,
    };
    let (_, startup) = host.start(1, create).unwrap();
    host.start(
        2,
        Action::Release {
            terminal_id: "1".into(),
        },
    )
    .unwrap()
    .1
    .await
    .unwrap();
    assert_eq!(
        startup.await.unwrap_err().kind(),
        std::io::ErrorKind::Interrupted
    );
    assert!(host.terminal("1").is_err());
    assert!(!temp.path().join("started").exists());
}

#[tokio::test]
async fn revoked_writes_neither_create_directories_nor_truncate_files() {
    let temp = tempfile::tempdir().unwrap();
    let mut host = Host::new(temp.path(), &[]).await.unwrap();
    let existing = temp.path().join("existing");
    std::fs::write(&existing, "original").unwrap();
    for path in [existing.clone(), temp.path().join("nested/file")] {
        let (guard, work) = host
            .start(
                1,
                Action::Write {
                    reservation: None,
                    path,
                    content: "written".into(),
                },
            )
            .unwrap();
        assert!(guard.try_cancel());
        assert_eq!(work.await.unwrap_err().kind(), io::ErrorKind::Interrupted);
    }
    assert!(!temp.path().join("nested").exists());
    assert_eq!(std::fs::read_to_string(existing).unwrap(), "original");
}

#[tokio::test]
async fn aborting_async_parent_does_not_release_a_running_workers_slot() {
    static SLOTS: Semaphore = Semaphore::const_new(1);
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let task = tokio::spawn(blocking(&SLOTS, move || {
        started.send(()).unwrap();
        wait.recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        Ok(())
    }));
    ready.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        blocking(&SLOTS, || Ok(())).await.unwrap_err().kind(),
        io::ErrorKind::ResourceBusy
    );
    release.send(()).unwrap();
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(5), SLOTS.acquire())
        .await
        .unwrap()
        .unwrap();
}
