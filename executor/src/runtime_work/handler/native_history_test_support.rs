// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(in crate::runtime_work::handler) async fn wait_for_native_request(
    root: &std::path::Path,
    method: &str,
) -> Value {
    wait_for_nth_native_request(root, method, 1).await
}

pub(in crate::runtime_work::handler) async fn wait_for_nth_native_request(
    root: &std::path::Path,
    method: &str,
    count: usize,
) -> Value {
    let log = root.join("requests.jsonl");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            match tokio::fs::read(&log).await {
                Ok(bytes) => {
                    let mut seen = 0;
                    // The provider can still be appending the last line.
                    for line in bytes.split_inclusive(|byte| *byte == b'\n') {
                        if !line.ends_with(b"\n") {
                            break;
                        }
                        let request: Value = serde_json::from_slice(line).unwrap();
                        if request["method"] == method {
                            seen += 1;
                            if seen == count {
                                return request;
                            }
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => panic!("Reading native requests for {method}: {error}"),
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Native provider did not receive request {count} for {method}"))
}

pub(in crate::runtime_work::handler) fn install_native_model_discovery(
    handler: &mut RuntimeWorkRpcHandler,
    root: &std::path::Path,
) {
    install_native_history(handler, root, vec![], None);
    fs::write(
        root.join("config_read.json"),
        json!({"config":{"model":"gpt-test","model_provider":"openai"}}).to_string(),
    )
    .unwrap();
    fs::write(root.join("model_list.json"), json!({"data":[{"id":"gpt-test","model":"gpt-test","isDefault":true,"defaultReasoningEffort":"none","supportedReasoningEfforts":[]}]}).to_string()).unwrap();
}

pub(in crate::runtime_work::handler) fn install_native_history(
    handler: &mut RuntimeWorkRpcHandler,
    root: &std::path::Path,
    turns: Vec<Value>,
    next_cursor: Option<&str>,
) {
    fs::create_dir_all(root).unwrap();
    fs::write(
        root.join("bundled_models.json"),
        crate::test_env::CODEX_BUNDLED_CATALOG,
    )
    .unwrap();
    let terminal_boundary = |turn: &Value| {
        matches!(
            turn["status"].as_str(),
            Some("completed" | "interrupted" | "failed")
        )
    };
    let item_count: usize = turns
        .iter()
        .map(|turn| {
            1 + turn["items"].as_array().unwrap().len() + usize::from(terminal_boundary(turn))
        })
        .sum();
    let padding = if next_cursor.is_some() {
        500usize.saturating_sub(item_count)
    } else {
        0
    };
    let mut entries: Vec<Value> = (0..padding)
        .map(|position| json!({"type":"realtime","position":position}))
        .collect();
    let mut metadata = Vec::new();
    for mut turn in turns {
        entries.push(json!({"type":"turnStarted","position":entries.len(),"turnId":turn["id"]}));
        for item in turn["items"].as_array().unwrap() {
            entries.push(
                json!({"type":"item","position":entries.len(),"turnId":turn["id"],"item":item}),
            );
        }
        if terminal_boundary(&turn) {
            entries.push(json!({
                "type":"turnCompleted","position":entries.len(),"turnId":turn["id"],
                "status":turn["status"],"completedAt":turn["completedAt"],
                "durationMs":turn["durationMs"],"error":turn["error"]
            }));
        }
        turn["items"] = json!([]);
        metadata.insert(0, turn);
    }
    for (method, response) in [
        ("initialize", json!({"userAgent":"test"})),
        ("thread_list", json!({"data":[],"nextCursor":null})),
        ("thread_unsubscribe", json!({"status":"notLoaded"})),
        (
            "thread_resume",
            json!({"thread":{"id":handler.local_task_link("task-1").and_then(|link| link.thread_id).unwrap_or_else(|| "thread-1".into()),"modelProvider":"~"}}),
        ),
        (
            "thread_read",
            json!({"thread":{"id":"thread-1","cwd":"/tmp/project","historyMode":"paginated"}}),
        ),
        (
            "thread_turns_list",
            json!({"data":metadata,"nextCursor":null}),
        ),
        (
            "thread_timeline_list",
            json!({"data":entries,"nextCursor":next_cursor}),
        ),
    ] {
        fs::write(root.join(format!("{method}.json")), response.to_string()).unwrap();
    }
    #[cfg(unix)]
    let binary = {
        // Never execute a freshly written inode: concurrent forks can retain its
        // writer descriptor until exec and cause ETXTBSY on Linux.
        let binary = root.join("native-history.sh");
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/native-history.sh");
        std::os::unix::fs::symlink(fixture, &binary).unwrap();
        binary
    };
    #[cfg(windows)]
    let binary = {
        let script = root.join("native-history.ps1");
        fs::write(
            script,
            r#"while ($null -ne ($line = [Console]::ReadLine())) {
  [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'requests.jsonl'), $line + [Environment]::NewLine)
  $request = ConvertFrom-Json $line
  if ($null -eq $request.id) { continue }
  if ($request.method -eq 'test/stop') {
    [Console]::WriteLine((@{id=$request.id;result=@{}} | ConvertTo-Json -Compress))
    break
  }
  $method = $request.method.Replace('/', '_')
  if ($method -eq 'thread_list' -and $request.params.cursor -eq 'page-2') { $method = 'thread_list_page2' }
  if (Test-Path (Join-Path $PSScriptRoot ($method + '.defer'))) { continue }
  while (Test-Path (Join-Path $PSScriptRoot ($method + '.hold'))) { Start-Sleep -Milliseconds 10 }
  $errorFile = Join-Path $PSScriptRoot ($method + '.error-once.json')
  if (Test-Path $errorFile) {
    $failure = ConvertFrom-Json ([IO.File]::ReadAllText($errorFile))
    Remove-Item $errorFile
    [Console]::WriteLine((@{id=$request.id;error=$failure} | ConvertTo-Json -Depth 100 -Compress))
    continue
  }
  if ($method -eq 'thread_delete') {
    $pending = Join-Path $PSScriptRoot 'thread_delete.error-after-first.json'
    if (Test-Path $pending) { Move-Item -LiteralPath $pending -Destination $errorFile -ErrorAction Stop }
  }
  $notificationFile = Join-Path $PSScriptRoot ($method + '.notifications.jsonl')
  if (Test-Path $notificationFile) {
    foreach ($notification in [IO.File]::ReadLines($notificationFile)) { [Console]::WriteLine($notification) }
  }
  $resultFile = Join-Path $PSScriptRoot ($method + '.json')
  if (-not (Test-Path $resultFile)) {
    [Console]::WriteLine((@{id=$request.id;error=@{code=-32601;message="missing fixture $method.json"}} | ConvertTo-Json -Depth 100 -Compress))
    continue
  }
  $result = ConvertFrom-Json ([IO.File]::ReadAllText($resultFile))
  [Console]::WriteLine((@{id=$request.id;result=$result} | ConvertTo-Json -Depth 100 -Compress))
}"#,
        )
        .unwrap();
        let binary = root.join("native-history.cmd");
        fs::write(&binary, "@echo off\r\nif \"%~1\"==\"debug\" (\r\n  type \"%~dp0bundled_models.json\"\r\n  exit /b 0\r\n)\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%~dp0native-history.ps1\"\r\n").unwrap();
        binary
    };
    handler.codex_app_server =
        CodexAppServerClient::isolated_for_test(binary.to_str().unwrap(), root.join("native-home"));
}
