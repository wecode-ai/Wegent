import { execFile, spawn } from 'node:child_process'
import { getEventListeners, once } from 'node:events'
import { link, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, expect, test, vi } from 'vitest'
import { ComputerUseAppAccess, ComputerUseAppResolver } from './computer-use-app-access.js'

vi.mock('node:child_process', async importOriginal => {
  const api = await importOriginal<typeof import('node:child_process')>()
  return { ...api, spawn: vi.fn(api.spawn) }
})

const directories: string[] = []
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'app-access-'))
  directories.push(dir)
  return dir
}

afterEach(async () => {
  vi.clearAllMocks()
  vi.useRealTimers()
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

const app = { id: 'f'.repeat(64), name: 'Example', executable: join(tmpdir(), 'Example') }

test('rejects invalid process IDs before an OS query', async () => {
  const owner = new AbortController()
  const resolver = new ComputerUseAppResolver(process.platform, owner.signal)
  for (const pid of [Number.NaN, -1, 0, 1.2, 2 ** 31])
    await expect(resolver.resolve([process.pid, pid])).rejects.toThrow(
      'Invalid application process'
    )
  expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
  expect(spawn).not.toHaveBeenCalled()
  owner.abort()
  await expect(resolver.resolve([process.pid])).rejects.toThrow()
})

test.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'reuses one OS helper for a whole action, aborts pending work and releases the child and listener',
  async () => {
    const owner = new AbortController()
    const resolver = new ComputerUseAppResolver(process.platform, owner.signal)
    try {
      const [current] = await resolver.resolve([process.pid])
      expect(current.executable).toBe(await realpath(process.execPath))
      expect(await resolver.resolve([process.pid, process.pid])).toEqual([current, current])
      expect(getEventListeners(owner.signal, 'abort')).toHaveLength(1)
      expect(spawn).toHaveBeenCalledTimes(1)
      const helper = vi.mocked(spawn).mock.results[0].value
      const closed = once(helper, 'close')
      const pending = resolver.resolve([process.pid])
      owner.abort()
      await expect(pending).rejects.toThrow('aborted')
      await closed
      expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
      await expect(resolver.resolve([process.pid])).rejects.toThrow()
    } finally {
      owner.abort()
    }
  }
)

test.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'rejects an unavailable process without returning OS commands or paths',
  async () => {
    const owner = new AbortController()
    const resolver = new ComputerUseAppResolver(process.platform, owner.signal)
    await expect(resolver.resolve([process.pid, 0x7fffffff])).rejects.toThrow(
      /^The application exited or its identity could not be verified$/
    )
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
    await expect(resolver.resolve([process.pid])).rejects.toThrow('could not be verified')
    owner.abort()
  }
)

test.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'rejects stale helper output and a stalled helper without starting a replacement',
  async () => {
    for (const stalled of [false, true]) {
      const owner = new AbortController()
      const resolver = new ComputerUseAppResolver(process.platform, owner.signal)
      const worker = spawn(process.execPath, [
        '-e',
        stalled
          ? 'process.stdin.resume()'
          : 'process.stdin.once("data", () => process.stdout.write(JSON.stringify({id:0,apps:[]})+"\\n"))',
      ])
      const closed = once(worker, 'close')
      vi.mocked(spawn).mockReturnValueOnce(worker)
      try {
        if (stalled) vi.useFakeTimers()
        const pending = resolver.resolve([process.pid])
        if (stalled) vi.advanceTimersByTime(5000)
        await expect(pending).rejects.toThrow(
          stalled ? 'timed out' : 'Invalid application identity response'
        )
        await expect(resolver.resolve([process.pid])).rejects.toThrow()
        expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
        await closed
      } finally {
        vi.useRealTimers()
        owner.abort()
        worker.kill()
      }
    }
  }
)

test.runIf(process.platform === 'darwin')(
  'binds approvals to the kernel image despite a false argv[0] and re-prompts for replacement',
  async ({ onTestFinished }) => {
    const path = join(await fixture(), 'Fixture')
    const owner = new AbortController()
    onTestFinished(() => owner.abort())
    const resolver = new ComputerUseAppResolver('darwin', owner.signal)
    // macOS may invalidate the signature of a relocated system executable.
    // Build our own image and only inspect it after its first successful write.
    const source = path + '.c'
    await writeFile(
      source,
      `#include <unistd.h>
int main(void) {
  char byte;
  if (write(1, "!", 1) != 1) return 1;
  return read(0, &byte, 1) < 0;
}
`
    )
    const build = () => promisify(execFile)('/usr/bin/xcrun', ['clang', source, '-o', path])
    await build()
    const launch = async () => {
      const child = spawn(path, [], { argv0: '/bin/echo' })
      const exit = once(child, 'exit')
      try {
        const [ready, signal] = await Promise.race([once(child.stdout, 'data'), exit])
        if (!Buffer.isBuffer(ready))
          throw new Error(`Fixture exited before startup: ${signal ?? ready}`)
        expect(ready.toString()).toBe('!')
        const [actual, host] = await resolver.resolve([child.pid!, process.pid])
        expect(host.executable).toBe(await realpath(process.execPath))
        return actual
      } finally {
        child.stdin.end()
        expect(await exit).toEqual([0, null])
      }
    }
    const original = await launch()
    expect(original.name).toBe('Fixture')
    expect(original.executable).toBe(await realpath(path))
    const second = await launch()
    expect(second.id).toBe(original.id)
    expect(second.instance).not.toBe(original.instance)
    await rm(path)
    await build()
    expect((await launch()).id).not.toBe(original.id)
  }
)

test('serializes grants and revocations across callers, isolates homes and only stores public fields', async () => {
  const home = await fixture()
  const access = new ComputerUseAppAccess(home)
  const other = new ComputerUseAppAccess(home)
  const second = { ...app, id: 'b'.repeat(64) }
  const resolved = { ...app, instance: 'private' }
  expect(await access.list()).toEqual([])
  expect(await readdir(home)).toEqual([])
  await Promise.all([access.allow(resolved), other.allow(second), other.revoke(app.id)])
  expect(await access.list()).toEqual([second])
  expect(await new ComputerUseAppAccess(await fixture()).has(second.id)).toBe(false)
  await access.allow(resolved)
  expect(await new ComputerUseAppAccess(home).list()).toEqual(expect.arrayContaining([second, app]))
  expect(await other.has(app.id)).toBe(true)
  expect(await other.approved([...Array(64).fill(app), second])).toEqual(
    new Set([app.id, second.id])
  )
  await expect(other.approved([app, { ...app, name: 'Changed' }])).rejects.toThrow('changed')
  await expect(other.approved([{ ...app, name: 'Changed' }])).rejects.toThrow('changed')
  await other.revoke(app.id)
  expect(await access.has(app.id)).toBe(false)
  expect(await access.has(second.id)).toBe(true)
  expect(await access.approved([app, second])).toEqual(new Set([second.id]))
})

test('fails closed on malformed input, a damaged row and a replaced database', async () => {
  const home = await fixture()
  const access = new ComputerUseAppAccess(home)
  await expect(access.allow({ ...app, name: 'Demo\u202e' })).rejects.toThrow('name')
  await expect(access.revoke(app.id.toUpperCase())).rejects.toThrow('ID')
  await access.allow(app)
  await expect(access.allow({ ...app, name: 'Other' })).rejects.toThrow('changed')
  const path = join(home, (await readdir(home))[0])
  const db = new DatabaseSync(path)
  try {
    db.exec("UPDATE approvals SET name = ''")
  } finally {
    db.close()
  }
  await expect(access.has(app.id)).rejects.toThrow('name')
  await expect(access.list()).rejects.toThrow('name')
  await writeFile(path, 'damaged')
  await expect(access.has(app.id)).rejects.toThrow()
  await expect(access.allow(app)).rejects.toThrow()
  await expect(access.revoke(app.id)).rejects.toThrow()
  expect(await readFile(path, 'utf8')).toBe('damaged')
})

test('rejects a linked approval file from another executor home', async () => {
  const home = await fixture()
  const target = await fixture()
  await new ComputerUseAppAccess(home).allow(app)
  const [file] = await readdir(home)
  await link(join(home, file), join(target, file))
  await expect(new ComputerUseAppAccess(target).has(app.id)).rejects.toThrow('file')
})

test('keeps same-name copies separate across an indexed page boundary and revocation', async () => {
  const access = new ComputerUseAppAccess(await fixture())
  const apps = Array.from({ length: 28 }, (_, i) => ({
    ...app,
    id: i.toString(16).padStart(64, '0'),
    executable: join(tmpdir(), String(i), 'Example'),
  }))
  for (const item of apps) await access.allow(item)
  expect(await access.list()).toEqual(apps.slice(0, 26))
  await access.revoke(apps[24].id)
  expect(await access.list(apps[24].id)).toEqual(apps.slice(25))
  await expect(access.list('bad-id')).rejects.toThrow('ID')
})
