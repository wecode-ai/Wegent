import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isJsonObject } from '../runtime/local-json.js'
import { macosApplication } from '../runtime/macos-installation-paths.js'

export type AppGrant = { id: string; name: string; executable: string }
export type ComputerUseApp = AppGrant & { instance: string }

const unsafeText = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u
const unavailable = 'The application exited or its identity could not be verified'
const invalidResponse = 'Invalid application identity response'

// ps(1) "comm" can be supplied by the caller as argv[0]. Read the actual
// executable and process start from libproc, without Apple events or AX.
const macProcess = `
ObjC.import('Foundation')
ObjC.bindFunction('proc_pidpath', ['int', ['int', 'void *', 'unsigned int']])
ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'unsigned long long', 'void *', 'int']])
function inspect(pid) {
  function started() {
    // sys/proc_info.h PROC_PIDTBSDINFO (3), 64-bit proc_bsdinfo ends in two
    // uint64_t fields pbi_start_tvsec and pbi_start_tvusec. Reject ABI drift.
    const data = $.NSMutableData.dataWithLength(136)
    if ($.proc_pidinfo(pid, 3, 0, data.mutableBytes, 136) !== 136) throw Error('Unknown process')
    return ObjC.unwrap(data.subdataWithRange($.NSMakeRange(120, 16)).base64EncodedStringWithOptions(0))
  }
  const start = started()
  const buffer = $.NSMutableData.dataWithLength(4096)
  const length = $.proc_pidpath(pid, buffer.mutableBytes, 4096)
  if (length <= 0 || length >= 4096 || started() !== start) throw Error('Unknown process image')
  const data = buffer.subdataWithRange($.NSMakeRange(0, length))
  const path = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding))
  return { pid, path, start }
}
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  let text = ''
  while (true) {
    const chunk = input.availableData
    if (!chunk.length) return
    text += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding))
    if (!text.endsWith('\\n')) continue
    const request = JSON.parse(text)
    text = ''
    const reply = JSON.stringify({ id: request.id, apps: request.pids.map(inspect) })
    output.writeData($(reply + '\\n').dataUsingEncoding($.NSUTF8StringEncoding))
  }
}
`

const windowsProcess = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
while ($null -ne ($line = [Console]::ReadLine())) {
  $request = ConvertFrom-Json -InputObject $line
  $apps = @(foreach ($target in $request.pids) {
    $p = [System.Diagnostics.Process]::GetProcessById([int]$target)
    try {
      $start = $p.StartTime.ToUniversalTime().Ticks.ToString()
      $path = $p.MainModule.FileName
      if ($p.HasExited) { throw 'Application exited' }
      @{pid=$p.Id;path=$path;start=$start}
    } finally {
      $p.Dispose()
    }
  })
  $reply = ConvertTo-Json -Compress -Depth 4 -InputObject @{id=$request.id;apps=$apps}
  [Console]::WriteLine($reply)
}
`

function spawnHelper(platform: NodeJS.Platform) {
  const options = {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore'],
  }
  if (platform === 'darwin')
    return spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macProcess], options)
  const root = process.env.SystemRoot
  if (platform !== 'win32' || !root || !isAbsolute(root))
    throw new Error('Unsupported application identity provider')
  const powershell = join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  return spawn(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsProcess],
    options
  )
}

function validateId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
    throw new Error('Invalid application ID')
}

function grant(value: unknown): AppGrant {
  if (!isJsonObject(value)) throw new Error('Invalid application approval')
  const { id, name } = value
  validateId(id)
  if (
    typeof name !== 'string' ||
    !name ||
    name !== name.trim() ||
    unsafeText.test(name) ||
    /[/\\]/u.test(name) ||
    name.length > 255
  )
    throw new Error('Invalid application name')
  const { executable } = value
  if (typeof executable !== 'string' || !isAbsolute(executable) || unsafeText.test(executable))
    throw new Error('Invalid application executable')
  return { id, name, executable }
}

async function identify(
  info: unknown,
  pid: number,
  platform: NodeJS.Platform
): Promise<ComputerUseApp> {
  if (
    !isJsonObject(info) ||
    info.pid !== pid ||
    typeof info.path !== 'string' ||
    !isAbsolute(info.path) ||
    unsafeText.test(info.path) ||
    typeof info.start !== 'string' ||
    !(platform === 'darwin'
      ? /^[a-zA-Z0-9+/]{22}==$/.test(info.start)
      : /^[1-9]\d{0,18}$/.test(info.start))
  )
    throw new Error('Invalid application identity')
  const app = await identifyExecutable(info.path, platform)
  return { ...app, instance: `${pid}:${info.start}` }
}

/** Running processes and installed launch targets share exactly one grant identity. */
export async function identifyExecutable(
  path: string,
  platform: NodeJS.Platform
): Promise<AppGrant> {
  const executable = await realpath(path)
  const file = await stat(executable, { bigint: true })
  if (!file.isFile() || unsafeText.test(executable))
    throw new Error('Invalid application executable')
  const name =
    platform === 'darwin' && dirname(executable).endsWith('.app/Contents/MacOS')
      ? basename(macosApplication(executable), '.app')
      : basename(executable, platform === 'win32' ? '.exe' : '')
  // File replacement or an in-place update must not inherit a grant. Avoid
  // streaming entire binaries or trusting process labels from the driver.
  const version = `${file.dev}:${file.ino}:${file.birthtimeNs}:${file.ctimeNs}:${file.mtimeNs}:${file.size}`
  const id = createHash('sha256')
    .update(JSON.stringify([platform, executable, version]))
    .digest('hex')
  return grant({ id, name, executable })
}

/** One lazy helper per active driver. Each step and post-prompt check reads fresh OS identities. */
export class ComputerUseAppResolver {
  private child?: ReturnType<typeof spawnHelper>
  private sequence = 0
  private failure?: Error
  private pending?: { receive: (line: string) => void; reject: (reason: Error) => void }

  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly signal: AbortSignal
  ) {}

  private readonly abort = () => this.stop('Application identity check aborted')

  // Never return the helper script, its diagnostics or a filesystem error to the caller.
  private stop(message = unavailable) {
    if (this.failure) return
    this.failure = new Error(message)
    this.signal.removeEventListener('abort', this.abort)
    this.pending?.reject(this.failure)
    this.child?.kill('SIGKILL')
    this.child = undefined
  }

  private start() {
    const child = spawnHelper(this.platform)
    this.child = child
    const stopped = () => this.stop()
    child.on('error', stopped)
    child.once('exit', stopped)
    child.stdin.on('error', stopped)
    child.stdout.on('error', stopped)
    let text = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      // One reply at a time. Bound incomplete replies even if no newline arrives.
      if (!this.pending || text.length + chunk.length > 4 * 1024 * 1024)
        return this.stop(invalidResponse)
      text += chunk
      if (text.endsWith('\n')) {
        this.pending.receive(text)
        text = ''
      }
    })
    this.signal.addEventListener('abort', this.abort, { once: true })
    return child
  }

  async resolve(pids: number[]): Promise<ComputerUseApp[]> {
    this.signal.throwIfAborted()
    if (this.failure) throw this.failure
    if (this.pending) throw new Error('Application identity check already pending')
    // run_steps permits 64 steps plus the initial and observation windows.
    if (
      this.platform !== process.platform ||
      !Array.isArray(pids) ||
      !pids.length ||
      pids.length > 66
    )
      throw new Error('Invalid application process')
    const targets = [...pids]
    if (targets.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff))
      throw new Error('Invalid application process')
    const id = ++this.sequence
    const timer = setTimeout(() => this.stop('Application identity check timed out'), 5000)
    try {
      return await new Promise<ComputerUseApp[]>((resolve, reject) => {
        let received = false
        const receive = (line: string) => {
          if (received) return this.stop(invalidResponse)
          received = true
          void this.parse(line, id, targets).then(resolve, () => this.stop(invalidResponse))
        }
        this.pending = { receive, reject }
        try {
          const child = this.child ?? this.start()
          child.stdin.write(JSON.stringify({ id, pids: targets }) + '\n')
        } catch {
          this.stop()
        }
      })
    } finally {
      clearTimeout(timer)
      this.pending = undefined
    }
  }

  private async parse(line: string, id: number, targets: number[]): Promise<ComputerUseApp[]> {
    const result: unknown = JSON.parse(line)
    if (
      !isJsonObject(result) ||
      result.id !== id ||
      !Array.isArray(result.apps) ||
      result.apps.length !== targets.length
    )
      throw new Error(invalidResponse)
    return Promise.all(
      result.apps.map((app, index) => identify(app, targets[index], this.platform))
    )
  }
}

const schema =
  'CREATE TABLE approvals(id TEXT PRIMARY KEY, name TEXT NOT NULL, executable TEXT NOT NULL) STRICT, WITHOUT ROWID'

/** Lazy, per-executor approval index. Never persist a PID or one-time decision. */
export class ComputerUseAppAccess {
  private readonly path: string

  constructor(executorHome: string) {
    this.path = join(executorHome, 'computer-use-app-access.sqlite')
  }

  /** The extra row tells the host whether there is another page. */
  async list(after?: string): Promise<AppGrant[]> {
    if (after !== undefined) validateId(after)
    return this.access('read', [], db =>
      db
        .prepare('SELECT id,name,executable FROM approvals WHERE id > ? ORDER BY id LIMIT 26')
        .all(after ?? '')
        .map(grant)
    )
  }

  async has(id: string, expected?: AppGrant): Promise<boolean> {
    validateId(id)
    return this.access('read', false, db => {
      const row = db.prepare('SELECT id,name,executable FROM approvals WHERE id=?').get(id)
      if (row === undefined) return false
      const app = grant(row)
      if (
        app.id !== id ||
        (expected &&
          (expected.id !== id ||
            app.executable !== expected.executable ||
            app.name !== expected.name))
      )
        throw new Error('Application approval changed')
      return true
    })
  }

  async approved(apps: AppGrant[]): Promise<Set<string>> {
    const expected = new Map<string, AppGrant>()
    for (const app of apps) {
      validateId(app.id)
      const prior = expected.get(app.id)
      if (prior && (prior.name !== app.name || prior.executable !== app.executable))
        throw new Error('Application approval changed')
      expected.set(app.id, app)
    }
    const ids = [...expected.keys()]
    const approved = new Set<string>()
    if (!ids.length) return approved
    return this.access('read', approved, db => {
      const placeholders = ids.map(() => '?').join(',')
      const rows = db
        .prepare(`SELECT id,name,executable FROM approvals WHERE id IN (${placeholders})`)
        .all(...ids)
      for (const row of rows) {
        const app = grant(row)
        const target = expected.get(app.id)
        if (!target || target.name !== app.name || target.executable !== app.executable)
          throw new Error('Application approval changed')
        approved.add(app.id)
      }
      return approved
    })
  }

  async allow(app: AppGrant): Promise<void> {
    const { id, name, executable } = grant(app)
    this.access('allow', undefined, db => {
      const current = db.prepare('SELECT id,name,executable FROM approvals WHERE id=?').get(id)
      if (!current)
        db.prepare('INSERT INTO approvals(id,name,executable) VALUES(?,?,?)').run(
          id,
          name,
          executable
        )
      else if (grant(current).name !== name || current.executable !== executable)
        throw new Error('Application approval changed')
    })
  }

  async revoke(id: string): Promise<void> {
    validateId(id)
    this.access('revoke', undefined, db => {
      db.prepare('DELETE FROM approvals WHERE id=?').run(id)
    })
  }

  // No await or lock wait between checking the file and the single indexed
  // query. All instances serialize on the main thread. Reopen to observe
  // replacement or revocation rather than retaining a stale positive cache.
  private access<T>(
    mode: 'read' | 'allow' | 'revoke',
    absent: T,
    action: (db: DatabaseSync) => T
  ): T {
    if (!isAbsolute(this.path)) throw new Error('Invalid application approval location')
    const file = lstatSync(this.path, { throwIfNoEntry: false })
    if (!file) {
      if (mode !== 'allow') return absent
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      closeSync(openSync(this.path, 'wx', 0o600))
    } else if (!file.isFile() || file.nlink !== 1)
      throw new Error('Invalid application approval file')
    const db = new DatabaseSync(this.path, { readOnly: mode === 'read', timeout: 0 })
    try {
      if (!file) db.exec(schema)
      const tables = db.prepare('SELECT sql FROM sqlite_schema LIMIT 2').all()
      if (tables.length !== 1 || tables[0].sql !== schema)
        throw new Error('Invalid application approval schema')
      return action(db)
    } finally {
      db.close()
    }
  }
}
