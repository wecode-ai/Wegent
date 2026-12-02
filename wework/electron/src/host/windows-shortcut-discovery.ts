import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

let windowsShortcutTargets: Promise<Map<string, string>> | null = null
let windowsShortcutRefresh: Promise<Map<string, string>> | null = null
let windowsShortcutError: unknown
let windowsShortcutScanSequence = 0
let windowsShortcutSuccessScanSequence = 0
let windowsShortcutErrorScanSequence = 0
let windowsShortcutPublishedScanSequence = 0

async function getWindowsShortcutTargets(
  refreshWindowsShortcuts = false
): Promise<Map<string, string>> {
  if (refreshWindowsShortcuts) return refreshWindowsShortcutTargets()
  windowsShortcutTargets ??= loadWindowsShortcutTargets()
  return windowsShortcutTargets
}

export type WindowsShortcutDiscovery = {
  targets: Map<string, string>
  error?: unknown
}

export function createLazyWindowsShortcutDiscovery(refresh: boolean) {
  let pending: Promise<WindowsShortcutDiscovery> | null = null
  return {
    start: (): Promise<WindowsShortcutDiscovery> => {
      pending ??= resolveWindowsShortcutDiscovery(refresh)
      return pending
    },
    peek: (): Promise<WindowsShortcutDiscovery> | null => pending,
  }
}

async function resolveWindowsShortcutDiscovery(
  refresh: boolean
): Promise<WindowsShortcutDiscovery> {
  try {
    const targets = await getWindowsShortcutTargets(refresh)
    return {
      targets,
      ...(windowsShortcutError ? { error: windowsShortcutError } : {}),
    }
  } catch (error) {
    const previous = windowsShortcutTargets ? await windowsShortcutTargets.catch(() => null) : null
    return { targets: previous ?? new Map(), error: windowsShortcutError ?? error }
  }
}

function loadWindowsShortcutTargets(): Promise<Map<string, string>> {
  const scanSequence = ++windowsShortcutScanSequence
  const request = scanWindowsShortcutTargets().then(
    targets => {
      recordWindowsShortcutScanSuccess(scanSequence)
      if (
        windowsShortcutTargets === request &&
        scanSequence > windowsShortcutPublishedScanSequence
      ) {
        windowsShortcutPublishedScanSequence = scanSequence
        windowsShortcutTargets = Promise.resolve(targets)
      }
      return targets
    },
    error => {
      recordWindowsShortcutScanFailure(scanSequence, error)
      throw error
    }
  )
  windowsShortcutTargets = request
  return request
}

function recordWindowsShortcutScanSuccess(scanSequence: number): void {
  if (scanSequence < windowsShortcutSuccessScanSequence) return
  windowsShortcutSuccessScanSequence = scanSequence
  if (scanSequence > windowsShortcutErrorScanSequence) windowsShortcutError = undefined
}

function recordWindowsShortcutScanFailure(scanSequence: number, error: unknown): void {
  if (scanSequence < windowsShortcutSuccessScanSequence) return
  if (scanSequence < windowsShortcutErrorScanSequence) return
  windowsShortcutError = error
  windowsShortcutErrorScanSequence = scanSequence
}

function refreshWindowsShortcutTargets(): Promise<Map<string, string>> {
  if (windowsShortcutRefresh) return windowsShortcutRefresh
  const scanSequence = ++windowsShortcutScanSequence
  const request = scanWindowsShortcutTargets()
    .then(
      targets => {
        if (scanSequence > windowsShortcutPublishedScanSequence) {
          windowsShortcutPublishedScanSequence = scanSequence
          windowsShortcutTargets = Promise.resolve(targets)
        }
        recordWindowsShortcutScanSuccess(scanSequence)
        return targets
      },
      error => {
        recordWindowsShortcutScanFailure(scanSequence, error)
        throw error
      }
    )
    .finally(() => {
      if (windowsShortcutRefresh === request) windowsShortcutRefresh = null
    })
  windowsShortcutRefresh = request
  return request
}

async function scanWindowsShortcutTargets(): Promise<Map<string, string>> {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
$seen = @{}
$folders = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  [Environment]::GetFolderPath('CommonPrograms')
)
foreach ($dir in $folders) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
  Get-ChildItem -LiteralPath $dir -Filter *.lnk -File -Recurse -ErrorAction Stop | ForEach-Object {
    try {
      $shortcut = $shell.CreateShortcut($_.FullName)
      $target = $shortcut.TargetPath
      if ($target -and (Test-Path -LiteralPath $target) -and -not $seen.ContainsKey($target.ToLower())) {
        $seen[$target.ToLower()] = $true
        Write-Output ([System.IO.Path]::GetFileName($target) + "\`t" + $target)
      }
    } catch {}
  }
}
`
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 15_000 }
  )
  return new Map(
    stdout.split(/\r?\n/).flatMap(line => {
      const separator = line.indexOf('\t')
      if (separator < 1) return []
      const name = line.slice(0, separator).trim().toLowerCase()
      const path = line.slice(separator + 1).trim()
      return name && path ? [[name, path] as const] : []
    })
  )
}
