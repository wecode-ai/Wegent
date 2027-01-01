// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::test_env;

/// Install the same isolated native provider for runtime and connector tests.
pub(crate) fn install(root: &std::path::Path) -> std::path::PathBuf {
    use std::fs;

    fs::write(
        root.join("bundled_models.json"),
        test_env::CODEX_BUNDLED_CATALOG,
    )
    .unwrap();
    #[cfg(unix)]
    {
        // Never execute a freshly written inode: concurrent forks can retain its
        // writer descriptor until exec and cause ETXTBSY on Linux.
        let binary = root.join("native-history.sh");
        let fixture = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/native-history.sh");
        std::os::unix::fs::symlink(fixture, &binary).unwrap();
        binary
    }
    #[cfg(windows)]
    {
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
    }
}
