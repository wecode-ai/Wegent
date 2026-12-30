import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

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

function linuxIdentity(pid, readFile = readFileSync) {
  let stat
  try {
    stat = readFile(`/proc/${pid}/stat`, 'utf8')
  } catch (error) {
    // A process may exit between opening its procfs stat file and reading it.
    if (error.code === 'ENOENT' || error.code === 'ESRCH') {
      try {
        process.kill(pid, 0)
      } catch (probeError) {
        if (probeError.code === 'ESRCH') return null
      }
    }
    throw error
  }
  const end = stat.lastIndexOf(')')
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/)
  if (
    !stat.startsWith(`${pid} (`) ||
    end <= stat.indexOf('(') ||
    !/^\d+$/.test(fields[19] ?? '') ||
    !Number.isSafeInteger(Number(fields[19])) ||
    !Number.isSafeInteger(Number(fields[1])) ||
    Number(fields[1]) < 0 ||
    !Number.isSafeInteger(Number(fields[2])) ||
    Number(fields[2]) <= 0
  ) {
    throw new Error(`Process ${pid} has no readable kernel start identity`)
  }
  if (['Z', 'X', 'x'].includes(fields[0])) return null
  return {
    instanceToken: fields[19],
    parentPid: Number(fields[1]),
    processGroupId: Number(fields[2]),
  }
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
  try {
    if (platform === 'linux') {
      const { bootSeconds, ticksPerSecond } = clock()
      // Derive ps lstart and the exact instance token from the same kernel record.
      const identity = linuxIdentity(pid, readFile)
      if (!identity) return null
      const startedAt =
        (bootSeconds + Math.floor(Number(identity.instanceToken) / ticksPerSecond)) * 1000
      return { pid, startedAt, precisionMs: 1000, ...identity }
    }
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
    try {
      process.kill(pid, 0)
    } catch (probeError) {
      if (probeError.code === 'ESRCH') return null
    }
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
    rows,
    capturedAt,
    'win32'
  )
  const remaining = new Map(tree.processes.map(record => [record.pid, record]))
  for (const record of processes) {
    const native = remaining.get(record.pid)
    if (!native || native.exited || record.exited || native.startedAt > capturedAt) {
      throw new Error(`Missing, repeated or replaced Windows crash target ${record.pid}`)
    }
    remaining.delete(record.pid)
    // Host-only registrations have no creation time until the native read.
    if (record.source === 'host' && record.startedAt === null) continue
    if (
      (record.source !== 'electron' && record.source !== 'host') ||
      !Number.isFinite(record.startedAt) ||
      !ownedProcessIdentityMatches(record, { ...native, precisionMs: 1 })
    ) {
      throw new Error(`Windows crash target ${record.pid} changed identity`)
    }
  }
  return tree
}

/** Enumerate the complete isolated application tree without any renderer action. */
export function captureOwnedProcessSnapshot(
  applicationIdentity,
  { platform = process.platform, execute = execFileSync, readLinux = linuxIdentity } = {}
) {
  const capturedAt = Date.now()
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
  return ownedProcessTree(applicationIdentity, rows, capturedAt, platform, readLinux)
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
    if (platform === 'linux' && !record.exited) {
      const current = readLinux(pid)
      if (current === null) record.exited = true
      else {
        if (
          current.parentPid !== record.parentPid ||
          current.processGroupId !== record.processGroupId
        ) {
          throw new Error(`Process ${pid} changed ownership during enumeration`)
        }
        record.instanceToken = current.instanceToken
      }
    }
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
