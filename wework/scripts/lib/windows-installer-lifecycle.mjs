import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const WINDOWS_ARM64_MACHINE = 0xaa64
const ELECTRON_BUILDER_NS_NAMESPACE = '50e065bc-3134-11e6-9bab-38c9862bdaf3'
const UNINSTALL_ROOTS = [
  ['HKCU', 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'native'],
  ['HKLM', 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'native'],
  ['HKLM', 'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '32'],
]

export function normalizeWindowsUninstallCommand(value) {
  assert.equal(typeof value, 'string', 'Windows uninstall command must be text')
  const command = value.trim()
  assert.ok(command, 'Windows uninstall command must not be empty')
  if (command.startsWith('"')) {
    const closing = command.indexOf('"', 1)
    assert.ok(closing > 1, 'Windows uninstall command has an unterminated executable path')
    return {
      executable: command.slice(1, closing),
      arguments: command.slice(closing + 1).trim(),
    }
  }
  const executableEnd = command.search(/\.exe(?:\s|$)/i)
  if (executableEnd >= 0) {
    const end = executableEnd + 4
    return { executable: command.slice(0, end), arguments: command.slice(end).trim() }
  }
  const separator = command.search(/\s/)
  return {
    executable: separator < 0 ? command : command.slice(0, separator),
    arguments: separator < 0 ? '' : command.slice(separator).trim(),
  }
}

export function parseWindowsUninstallEntries(value) {
  const parsed = JSON.parse(value)
  return Array.isArray(parsed) ? parsed : [parsed]
}

export function windowsDisplayNameMatches(candidate, expected) {
  return typeof candidate === 'string' && candidate.trim() === expected
}

export function defaultWindowsUninstallDisplayName(productName, version) {
  return `${productName} ${version}`
}

export function productWindowsInstallEntries(entries, productName) {
  return entries.filter(
    entry =>
      windowsDisplayNameMatches(entry.DisplayName, productName) ||
      (typeof entry.DisplayName === 'string' &&
        new RegExp(`^${escapeRegExp(productName)}(?:\\s+\\d|\\s+$)`, 'i').test(
          entry.DisplayName.trim()
        ))
  )
}

export function electronBuilderNsisGuid(applicationId) {
  assert.match(applicationId, /^[A-Za-z0-9.-]+$/, 'Windows application identifier is invalid')
  const namespace = Buffer.from(ELECTRON_BUILDER_NS_NAMESPACE.replaceAll('-', ''), 'hex')
  const bytes = createHash('sha1')
    .update(Buffer.concat([namespace, Buffer.from(applicationId, 'utf8')]))
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`.toUpperCase()
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function matchingWindowsUninstallEntry(
  entries,
  { displayName, displayNames = [displayName], version }
) {
  return (
    entries.find(
      entry =>
        displayNames.some(candidate => windowsDisplayNameMatches(entry.DisplayName, candidate)) &&
        (version === undefined || entry.DisplayVersion === version)
    ) ?? null
  )
}

export function windowsInstallLocationFromEntry(entry) {
  const configured = entry.InstallLocation?.trim()
  if (configured) return configured.replace(/^"|"$/g, '')
  const command = entry.QuietUninstallString || entry.UninstallString
  assert.ok(command, 'Windows uninstall entry has neither InstallLocation nor an uninstall command')
  return win32.dirname(normalizeWindowsUninstallCommand(command).executable)
}

function normalizedWindowsPath(value) {
  return win32
    .normalize(value)
    .replace(/[\\/]+$/, '')
    .toLowerCase()
}

export function assertUninstallCommandBelongs(entry, installLocation) {
  assert.ok(
    entry.UninstallString || entry.QuietUninstallString,
    'Windows uninstall entry has no uninstall command'
  )
  const installRoot = normalizedWindowsPath(installLocation)
  for (const field of ['UninstallString', 'QuietUninstallString']) {
    const command = entry[field]
    if (!command) continue
    const executable = normalizeWindowsUninstallCommand(command).executable
    const normalizedExecutable = normalizedWindowsPath(executable)
    assert.ok(
      normalizedExecutable === installRoot || normalizedExecutable.startsWith(`${installRoot}\\`),
      `${field} points outside the installation directory: ${executable}`
    )
  }
}

export function windowsPeMachine(buffer) {
  assert.ok(Buffer.isBuffer(buffer), 'Windows executable inspection requires a buffer')
  assert.ok(buffer.length >= 64, 'Windows executable is too short to contain an MZ header')
  assert.equal(buffer.toString('ascii', 0, 2), 'MZ', 'Windows executable has no MZ header')
  const pe = buffer.readUInt32LE(0x3c)
  assert.ok(
    pe >= 64 && pe + 6 <= buffer.length,
    'Windows executable PE header offset is outside the file'
  )
  assert.equal(
    buffer.toString('ascii', pe, pe + 4),
    'PE\0\0',
    'Windows executable has no PE header'
  )
  return buffer.readUInt16LE(pe + 4)
}

export function assertWindowsArm64Pe(buffer, label) {
  assert.equal(
    windowsPeMachine(buffer),
    WINDOWS_ARM64_MACHINE,
    `${label} is not an ARM64 PE binary`
  )
}

export function installerArguments(installDirectory) {
  assert.ok(
    win32.isAbsolute(installDirectory),
    'Silent NSIS installation requires an absolute Windows directory'
  )
  return ['/S', `/D=${installDirectory}`]
}

export function windowsInstallFilePaths({ installLocation, executableName, componentFiles = [] }) {
  assert.ok(
    win32.isAbsolute(installLocation),
    `Windows InstallLocation must be absolute: ${installLocation}`
  )
  const paths = [
    win32.join(installLocation, `${executableName}.exe`),
    win32.join(installLocation, 'resources', 'bin', 'wegent-executor.exe'),
    win32.join(installLocation, 'resources', 'bin', 'dws.exe'),
    ...componentFiles,
  ]
  const installRoot = normalizedWindowsPath(installLocation)
  for (const path of paths) {
    assert.ok(win32.isAbsolute(path), `Installed Windows file path must be absolute: ${path}`)
    assert.ok(
      normalizedWindowsPath(path).startsWith(`${installRoot}\\`),
      `Installed Windows file escapes the installation directory: ${path}`
    )
  }
  return paths
}

export async function assertWindowsInstalledFiles({
  installLocation,
  executableName,
  componentFiles = [],
  read = readFile,
}) {
  const paths = windowsInstallFilePaths({ installLocation, executableName, componentFiles })
  const inspected = []
  for (const path of paths) {
    const buffer = await read(path)
    const machine = windowsPeMachine(buffer)
    assertWindowsArm64Pe(buffer, path)
    inspected.push({ path, machine: `0x${machine.toString(16)}` })
  }
  return inspected
}

function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

async function runPowerShell(script, options = {}) {
  const { stdout } = await execute(
    'pwsh.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options }
  )
  return stdout
}

export function windowsUninstallInventoryScript(roots = UNINSTALL_ROOTS) {
  const rootObjects = roots
    .map(
      ([hive, key, view]) => `  [pscustomobject]@{
    Hive = ${powershellQuote(hive)}
    Key = ${powershellQuote(key)}
    RegistryView = ${powershellQuote(view)}
  }`
    )
    .join('\n')
  return [
    '$ErrorActionPreference = "Stop"',
    `$roots = @(\n${rootObjects}\n)`,
    '$entries = foreach ($root in $roots) {',
    '  $path = "$($root.Hive):\\$($root.Key)"',
    '  if (-not (Test-Path -LiteralPath $path)) { continue }',
    '  foreach ($key in Get-ChildItem -LiteralPath $path -ErrorAction Stop) {',
    '    $item = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop',
    '    [pscustomobject]@{',
    '      Hive = $root.Hive',
    '      RegistryView = $root.RegistryView',
    '      RegistryPath = $key.Name',
    '      DisplayName = $item.DisplayName',
    '      DisplayVersion = $item.DisplayVersion',
    '      InstallLocation = $item.InstallLocation',
    '      UninstallString = $item.UninstallString',
    '      QuietUninstallString = $item.QuietUninstallString',
    '      DisplayIcon = $item.DisplayIcon',
    '    }',
    '  }',
    '}',
    '$output = ConvertTo-Json -InputObject @($entries) -Depth 3 -Compress',
    'if ($null -eq $output) { $output = "[]" }',
    'Write-Output $output',
  ].join('\n')
}

export function windowsInstallLocationLookupScript(applicationId) {
  assert.match(
    applicationId,
    /^[A-Za-z0-9.-]+$/,
    'Windows application registry identifier is invalid'
  )
  const registryKey = electronBuilderNsisGuid(applicationId)
  return [
    '$ErrorActionPreference = "Stop"',
    '$paths = @(',
    `  ${powershellQuote(`HKCU:\\Software\\${registryKey}`)},`,
    `  ${powershellQuote(`HKLM:\\Software\\${registryKey}`)}`,
    ')',
    '$matches = foreach ($path in $paths) {',
    '  if (-not (Test-Path -LiteralPath $path)) { continue }',
    '  $item = Get-ItemProperty -LiteralPath $path -ErrorAction Stop',
    '  if ($item.InstallLocation) {',
    '    [pscustomobject]@{ RegistryPath = $path; InstallLocation = $item.InstallLocation }',
    '  }',
    '}',
    '$output = ConvertTo-Json -InputObject @($matches) -Depth 3 -Compress',
    'if ($null -eq $output) { $output = "[]" }',
    'Write-Output $output',
  ].join('\n')
}

export function parseWindowsInstallLocationEntries(value) {
  const parsed = JSON.parse(value)
  return Array.isArray(parsed) ? parsed : [parsed]
}

export async function collectWindowsInstallLocations({ applicationId, run = runPowerShell }) {
  assert.ok(applicationId, 'Windows application registry identifier is required')
  return parseWindowsInstallLocationEntries(
    await run(windowsInstallLocationLookupScript(applicationId))
  )
}

export async function collectWindowsUninstallEntries({ run = runPowerShell } = {}) {
  return parseWindowsUninstallEntries(await run(windowsUninstallInventoryScript()))
}

export async function waitForWindowsUninstallEntry({
  displayName,
  displayNames = [displayName],
  version,
  attempts = 60,
  delayMs = 1000,
  collect = collectWindowsUninstallEntries,
  sleep = milliseconds => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds)),
}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const entry = matchingWindowsUninstallEntry(await collect(), {
      displayName,
      displayNames,
      version,
    })
    if (entry) return entry
    if (attempt < attempts) await sleep(delayMs)
  }
  throw new Error(`Windows installer did not register ${displayName} ${version}`)
}
