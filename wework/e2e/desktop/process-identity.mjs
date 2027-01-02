import { execFileSync } from 'node:child_process'
import { opendirSync, readFileSync } from 'node:fs'

let linuxClock

// procfs uses the clock rate supplied by the kernel in the process auxiliary vector.
export function linuxProcessClock() {
  if (linuxClock) return linuxClock
  const bootSeconds = Number(readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)?.[1])
  const auxv = readFileSync('/proc/self/auxv')
  const Word =
    process.arch.includes('64') || process.arch === 's390x' ? BigUint64Array : Uint32Array
  const words = new Word(auxv.buffer, auxv.byteOffset, auxv.byteLength / Word.BYTES_PER_ELEMENT)
  const AT_CLKTCK = 17
  for (let i = 0; i + 1 < words.length && words[i]; i += 2) {
    if (Number(words[i]) !== AT_CLKTCK) continue
    const ticksPerSecond = Number(words[i + 1])
    if (!Number.isSafeInteger(bootSeconds) || bootSeconds <= 0) break
    if (!Number.isSafeInteger(ticksPerSecond) || ticksPerSecond <= 0) break
    linuxClock = { bootSeconds, ticksPerSecond }
    return linuxClock
  }
  throw new Error('Linux process clock is unavailable')
}

function confirmedProcessExit(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function confirmedLinuxExit(pid, error) {
  return (error.code === 'ENOENT' || error.code === 'ESRCH') && confirmedProcessExit(pid)
}

function linuxIdentity(pid, readFile, { bootSeconds, ticksPerSecond }) {
  let stat
  try {
    stat = readFile(`/proc/${pid}/stat`, 'utf8')
  } catch (error) {
    // A process may exit between opening its procfs stat file and reading it.
    if (confirmedLinuxExit(pid, error)) return null
    throw error
  }
  const end = stat.lastIndexOf(')')
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/, 20)
  const startedAt = (bootSeconds + Math.floor(Number(fields[19]) / ticksPerSecond)) * 1000
  if (
    !stat.startsWith(`${pid} (`) ||
    end <= stat.indexOf('(') ||
    stat[end + 1] !== ' ' ||
    !/^[a-zA-Z]$/.test(fields[0]) ||
    !/^\d+$/.test(fields[19] ?? '') ||
    !Number.isSafeInteger(Number(fields[19])) ||
    !Number.isSafeInteger(startedAt) ||
    startedAt <= 0 ||
    !/^\d+$/.test(fields[1]) ||
    !Number.isSafeInteger(Number(fields[1]))
  ) {
    if (stat === '' && confirmedProcessExit(pid)) return null
    throw new Error(`Process ${pid} has no readable kernel start identity`)
  }
  // do_task_stat can lose the signal handlers during exit and report PPID 0,
  // PGID -1 even though the process still had a start time when sampled.
  if (!/^\d+$/.test(fields[2]) || !Number.isSafeInteger(Number(fields[2]))) {
    if (fields[1] === '0' && fields[2] === '-1' && confirmedProcessExit(pid)) return null
    throw new Error(`Process ${pid} has no readable kernel process group`)
  }
  return {
    pid,
    startedAt,
    instanceToken: fields[19],
    parentPid: Number(fields[1]),
    processGroupId: Number(fields[2]),
    ...(['Z', 'X', 'x'].includes(fields[0]) ? { exited: true } : {}),
  }
}

function requireLinuxProcessGroup(record) {
  // Kernel threads can have PGID 0, but no owned process may use it.
  if (record.processGroupId <= 0)
    throw new Error(`Process ${record.pid} has no readable kernel process group`)
}

/** Fresh native identity; null means an observed exit, never a query failure. */
export function readNativeProcessIdentity(
  pid,
  {
    platform = process.platform,
    readFile = readFileSync,
    clock = linuxProcessClock,
    execute = execFileSync,
  } = {}
) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Identity requires a positive PID')
  if (platform === 'linux') {
    const identity = linuxIdentity(pid, readFile, clock())
    if (!identity) return null
    requireLinuxProcessGroup(identity)
    return identity.exited ? null : { ...identity, precisionMs: 1000 }
  }
  try {
    if (platform !== 'darwin') {
      throw new Error(`Native process identity is unavailable on ${platform}`)
    }
    // Unlike systeminformation's Unix `etime` estimate, lstart is stable.
    const output = execute('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 4096,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    }).trim()
    const row = output.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
    const startedAt = row ? Date.parse(row[5]) : NaN
    if (!row || Number(row[1]) !== pid || !Number.isFinite(startedAt)) {
      throw new Error(`Process ${pid} has no readable creation time`)
    }
    if (['Z', 'X', 'x'].includes(row[4][0])) return null
    return {
      pid,
      startedAt,
      precisionMs: 1000,
      parentPid: Number(row[2]),
      processGroupId: Number(row[3]),
    }
  } catch (error) {
    // ps exits with status 1 for an absent macOS PID. Confirm exit separately.
    // Permission errors, malformed output, and timeouts must remain failures.
    if (confirmedProcessExit(pid)) return null
    throw new Error(`Could not verify process ${pid} identity: ${error.code ?? error.message}`, {
      cause: error,
    })
  }
}

export function ownedProcessIdentityMatches(expected, actual) {
  if (actual === null) return false
  if (
    !Number.isFinite(actual?.startedAt) ||
    actual.startedAt <= 0 ||
    ![1, 1000].includes(actual.precisionMs)
  ) {
    throw new Error(`Process ${expected.pid} has an unknown creation time`)
  }
  if (actual.pid !== expected.pid) return false
  if (expected.source === 'system' || expected.source === 'host') {
    // The owning explorer reconstructs Unix starts from integer `etime`.
    // Allow only its documented one-second estimation error on the first read.
    return Math.abs(expected.startedAt - actual.startedAt) <= actual.precisionMs
  }
  if (expected.source === 'electron') {
    return (
      expected.startedAt >= actual.startedAt &&
      expected.startedAt < actual.startedAt + actual.precisionMs
    )
  }
  return expected.startedAt === actual.startedAt
}

// Record only identity fields from the same snapshot that blocked the crash.
// Names, commands and host-supplied labels can contain private data.
function windowsTargetError(record, native, reason, capturedAt) {
  const source = ['host', 'electron', 'system'].includes(record.source) ? record.source : 'unknown'
  const kind = [
    'application',
    'window',
    'gpu',
    'utility',
    'zygote',
    'sandbox-helper',
    'pepper',
    'host-service',
    'host-child',
    'system',
  ].includes(record.kind)
    ? record.kind
    : 'unknown'
  const service = ['executor', 'core-runtime', 'plugin-development'].includes(record.owner?.key)
    ? record.owner.key
    : 'other'
  const pid = Number.isSafeInteger(record.pid) ? record.pid : 'unknown'
  const registeredStart = Number.isFinite(record.startedAt) ? record.startedAt : null
  return new Error(
    `Windows crash target ${pid} ${reason}: source=${source} kind=${kind} service=${service} capturedAt=${capturedAt} registeredStart=${registeredStart} nativeStart=${native?.startedAt ?? null} nativeParent=${native?.parentPid ?? null}`
  )
}

function missingWindowsHelpers({ applicationPid, capturedAt }, rows, missing) {
  const retired = new Set()
  for (const record of missing) {
    const { pid, startedAt } = record
    if (
      record.source !== 'electron' ||
      record.owner?.key !== 'helpers' ||
      record.kind === 'application' ||
      record.kind === 'window' ||
      pid === applicationPid ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      retired.has(pid) ||
      !Number.isFinite(startedAt) ||
      startedAt <= 0 ||
      startedAt > capturedAt ||
      record.exited
    ) {
      throw windowsTargetError(record, null, 'absent from native snapshot', capturedAt)
    }
    retired.add(pid)
  }
  for (const row of rows.values()) {
    if (retired.has(row.parentPid)) {
      throw new Error(`Windows process ${row.pid} has missing parent ${row.parentPid}`)
    }
  }
  return retired
}

function assertWindowsRegistrationUnchanged({ applicationPid, capturedAt, processes }, current) {
  const byPid = new Map(current.processes.map(record => [record.pid, record]))
  if (
    current.applicationPid !== applicationPid ||
    current.capturedAt < capturedAt ||
    byPid.size !== current.processes.length ||
    byPid.size !== processes.length ||
    processes.some(record => {
      const next = byPid.get(record.pid)
      return (
        !next ||
        next.exited ||
        next.id !== record.id ||
        next.source !== record.source ||
        next.startedAt !== record.startedAt ||
        next.kind !== record.kind ||
        next.owner?.id !== record.owner?.id ||
        next.owner?.key !== record.owner?.key
      )
    })
  )
    throw new Error('Windows crash registration changed beyond the missing helpers')
}

// Electron samples helpers before native enumeration. A missing row alone
// cannot distinguish a short-lived helper from an incomplete native table.
export async function verifyWindowsCrashRegistration(
  registration,
  rows,
  readRegistration,
  isAlive
) {
  const { processes, capturedAt } = registration
  const missing = processes.filter(record => !rows.has(record.pid))
  if (!missing.length) return registeredWindowsProcessTree(registration, rows)

  const retired = missingWindowsHelpers(registration, rows, missing)
  const live = { ...registration, processes: processes.filter(record => !retired.has(record.pid)) }
  // Validate all native descendants and surviving registrations against the
  // original table. Require both Electron deregistration and OS-confirmed exit.
  const tree = registeredWindowsProcessTree(live, rows)
  assertWindowsRegistrationUnchanged(live, await readRegistration())
  for (const record of missing) {
    if (isAlive(record.pid) !== false) {
      throw windowsTargetError(record, null, 'exit not confirmed', capturedAt)
    }
  }
  return { ...tree, retiredHelperPids: [...retired] }
}

// The native tree includes unregistered descendants. Conversely, a detached
// service is visible only in the registration list and must block the crash.
export function registeredWindowsProcessTree(registration, rows) {
  const { applicationPid, capturedAt, processes } = registration
  const root = processes.find(record => record.pid === applicationPid)
  if (root?.source !== 'electron' || root.kind !== 'application') {
    throw new Error('The Windows application is missing from Electron metrics')
  }
  const tree = ownedProcessTree(
    { pid: applicationPid, startedAt: Math.floor(root.startedAt) },
    rows.values(),
    capturedAt,
    'win32'
  )
  const registered = new Map(tree.processes.map(record => [record.pid, false]))
  for (const record of processes) {
    const native = rows.get(record.pid)
    if (!native) throw windowsTargetError(record, native, 'absent from native snapshot', capturedAt)
    if (registered.get(record.pid) !== false) {
      const reason = registered.has(record.pid) ? 'repeated' : 'outside application tree'
      throw windowsTargetError(record, native, reason, capturedAt)
    }
    if (native.exited || record.exited)
      throw windowsTargetError(record, native, 'marked exited', capturedAt)
    if (native.startedAt > capturedAt)
      throw windowsTargetError(record, native, 'started after registration', capturedAt)
    registered.set(record.pid, true)
    // Host-only registrations have no creation time until the native read.
    if (record.source === 'host' && record.startedAt === null) continue
    if (
      (record.source !== 'electron' && record.source !== 'host') ||
      !Number.isFinite(record.startedAt) ||
      !ownedProcessIdentityMatches(record, { ...native, precisionMs: 1 })
    ) {
      throw windowsTargetError(record, native, 'changed identity', capturedAt)
    }
  }
  return tree
}

// Read every thread-group leader once. A group filter misses detached services,
// and a leader's children file omits processes started by its other threads.
function* linuxProcessRows(openDir, readLinux, checkDeadline) {
  // Node may lstat an entry before returning it. Read one at a time so a
  // disappearing PID cannot discard the rest of a buffered directory batch.
  const directory = openDir('/proc', { bufferSize: 1 })
  try {
    for (;;) {
      let entry
      try {
        entry = directory.readSync()
      } catch (error) {
        checkDeadline()
        const match = error.syscall === 'lstat' && /^\/proc\/([1-9]\d*)$/.exec(error.path)
        if (match && confirmedLinuxExit(Number(match[1]), error)) continue
        throw error
      }
      if (!entry) break
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
      const pid = Number(entry.name)
      if (!Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== entry.name)
        throw new Error('Native process enumeration contains an invalid PID')
      const record = readLinux(pid)
      if (record) yield { ...record, source: 'native' }
    }
  } finally {
    directory.closeSync()
  }
}

function captureLinuxProcessSnapshot(
  applicationIdentity,
  capturedAt,
  {
    openDir = opendirSync,
    readFile = readFileSync,
    clock = linuxProcessClock,
    now = () => performance.now(),
    enumerationStartedAt = now(),
  }
) {
  const deadline = enumerationStartedAt + 1000
  const checkDeadline = () => {
    if (now() >= deadline)
      throw Object.assign(new Error('Linux process enumeration exceeded 1000 ms'), {
        code: 'ETIMEDOUT',
      })
  }
  if (!applicationIdentity.instanceToken)
    throw new Error('The isolated application has no Linux start token')
  checkDeadline()
  const processClock = clock()
  checkDeadline()
  const readLinux = pid => {
    checkDeadline()
    const identity = linuxIdentity(pid, readFile, processClock)
    checkDeadline()
    return identity
  }
  const rows = linuxProcessRows(openDir, readLinux, checkDeadline)
  const tree = ownedProcessTree(applicationIdentity, rows, capturedAt, 'linux', readLinux)
  checkDeadline()
  return tree
}

/** Enumerate the complete isolated application tree without any renderer action. */
export function captureOwnedProcessSnapshot(applicationIdentity, options = {}) {
  const { platform = process.platform, execute = execFileSync } = options
  const capturedAt = Date.now()
  if (platform === 'linux')
    return captureLinuxProcessSnapshot(applicationIdentity, capturedAt, options)
  const output = execute('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {
    encoding: 'utf8',
    timeout: 1000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  })
  const rows = []
  for (const line of output.split(/\r?\n/).filter(line => line.trim())) {
    const row = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
    const startedAt = row ? Date.parse(row[5]) : NaN
    if (!row || !Number.isFinite(startedAt))
      throw new Error('Native process enumeration is incomplete')
    const record = {
      pid: Number(row[1]),
      parentPid: Number(row[2]),
      processGroupId: Number(row[3]),
      startedAt,
      source: 'native',
    }
    if (['Z', 'X', 'x'].includes(row[4][0])) record.exited = true
    rows.push(record)
  }
  return ownedProcessTree(applicationIdentity, rows, capturedAt, platform)
}

export function ownedProcessTree(applicationIdentity, rows, capturedAt, platform, readLinux) {
  const records = new Map()
  const children = new Map()
  for (const record of rows) {
    if (records.has(record.pid))
      throw new Error('Native process enumeration contains duplicate identities')
    records.set(record.pid, record)
    const descendants = children.get(record.parentPid) ?? []
    descendants.push(record.pid)
    children.set(record.parentPid, descendants)
  }
  const processes = []
  const pending = [applicationIdentity.pid]
  for (let index = 0; index < pending.length; index++) {
    const pid = pending[index]
    const record = records.get(pid)
    if (!record) throw new Error('Native process enumeration omitted the application')
    if (platform === 'linux') verifyLinuxProcess(record, readLinux)
    processes.push(record)
    for (const child of children.get(pid) ?? []) {
      // Windows keeps a dead parent's numeric PID even after it is reused.
      if (platform === 'win32' && records.get(child).startedAt < record.startedAt) continue
      pending.push(child)
    }
    if (pending.length > records.size)
      throw new Error('Native process enumeration contains an ownership cycle')
  }
  const root = processes[0]
  if (
    root.exited ||
    (applicationIdentity.instanceToken
      ? root.instanceToken !== applicationIdentity.instanceToken
      : root.startedAt !== applicationIdentity.startedAt)
  ) {
    throw new Error('The isolated application changed identity before shutdown')
  }
  return { applicationPid: applicationIdentity.pid, platform, capturedAt, degraded: [], processes }
}

function verifyLinuxProcess(record, readLinux) {
  requireLinuxProcessGroup(record)
  // Keep exited nodes as ancestry evidence, but never authorize signalling them.
  if (record.exited) return
  const current = readLinux(record.pid)
  if (current) {
    requireLinuxProcessGroup(current)
    if (current.instanceToken !== record.instanceToken)
      throw new Error(`Process ${record.pid} changed identity during enumeration`)
    if (current.parentPid !== record.parentPid || current.processGroupId !== record.processGroupId)
      throw new Error(`Process ${record.pid} changed ownership during enumeration`)
  }
  if (!current || current.exited) record.exited = true
}
