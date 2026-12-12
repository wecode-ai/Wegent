import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function collectWindowsNetworkDiagnostics() {
  if (process.platform !== 'win32') return null
  const script = `
$ErrorActionPreference = 'Stop'
function Read-Diagnostic([scriptblock] $Query) {
  try { & $Query } catch { @{ errorId = $_.FullyQualifiedErrorId } }
}
$connections = @(Get-NetTCPConnection)
@{
  capturedAt = (Get-Date).ToUniversalTime().ToString('o')
  states = @($connections | Group-Object State | Select-Object Name, Count)
  processes = @($connections | Group-Object OwningProcess | Sort-Object Count -Descending | Select-Object -First 10 Name, Count)
  runtimeProcesses = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(WeWork|codex|node|claude|bash|sh|wegent-executor|powershell|pwsh)\\.exe$' } | Select-Object ProcessId, ParentProcessId, Name, CreationDate, KernelModeTime, UserModeTime, WorkingSetSize)
  electronThreadStates = @(Read-Diagnostic {
    Get-Process -Name WeWork -ErrorAction SilentlyContinue | ForEach-Object {
      $process = $_
      $states = $process.Threads | ForEach-Object {
        if ($_.ThreadState -eq 'Wait') { "Wait/$($_.WaitReason)" } else { $_.ThreadState.ToString() }
      } | Group-Object | Select-Object Name, Count
      @{ processId = $process.Id; states = @($states) }
    }
  })
  dynamicTcpPorts = @(Read-Diagnostic { netsh interface ipv4 show dynamicport tcp })
  excludedTcpPorts = @(Read-Diagnostic { netsh interface ipv4 show excludedportrange protocol=tcp })
  socketExhaustionEvents = @(Read-Diagnostic {
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 4227, 4231; StartTime = (Get-Date).AddHours(-1) } |
      Select-Object TimeCreated, Id, ProviderName, Message
  })
  memory = Read-Diagnostic {
    Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory |
      Select-Object AvailableBytes, PoolNonpagedBytes, PoolPagedBytes, CommittedBytes, CommitLimit
  }
} | ConvertTo-Json -Depth 6
`
  let stdout
  try {
    const result = await run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    })
    stdout = result.stdout
  } catch (error) {
    return {
      status: typeof error.code === 'number' ? error.code : null,
      errorCode: typeof error.code === 'string' ? error.code : error.killed ? 'ETIMEDOUT' : null,
    }
  }
  try {
    return JSON.parse(stdout)
  } catch {
    return { status: 0, errorCode: 'invalid-network-diagnostics' }
  }
}

export function observeWindowsSocketExhaustion(streams, capture) {
  let captured = false
  const listeners = streams.filter(Boolean).map(stream => {
    let tail = ''
    const listener = chunk => {
      if (captured) return
      const text = tail + chunk.toString()
      tail = text.slice(-64)
      if (!text.includes('ERR_NO_BUFFER_SPACE')) return
      captured = true
      capture()
    }
    stream.on('data', listener)
    return () => stream.off('data', listener)
  })
  return () => listeners.forEach(remove => remove())
}
