import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { SmartAppRuntimeHost } from './smart-app-manager.js'
import { SmartAppWindows } from './smart-app-windows.js'
import * as workbenchDshRuntime from '../runtime/workbench-dsh-runtime.js'
import { WorkbenchRuntimeManager } from '../runtime/workbench-runtime.js'
import { testNodeRuntime } from '../runtime/test-helpers.js'
import type { WorkbenchAppManifest } from '../runtime/workbench-dsh-runtime.js'
import {
  createManager,
  createSmartAppArchive,
  createSmartAppReleaseArchive,
  validManifest,
  verificationReport,
} from './smart-app-manager.test-helpers.js'

// The manager reaches the cloud through Chromium's network stack; unit tests exercise the HTTP
// protocol against loopback fixtures with Node's implementation instead.
vi.mock('electron', () => ({
  net: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) },
}))

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})

const roots: string[] = []
const runtimeManagers: WorkbenchRuntimeManager[] = []

const DECISION_ROUTE_TOKEN = `decision-${'a'.repeat(64)}`
const DECISION_ROUTE_URL = `http://127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}`

afterEach(async () => {
  await Promise.all(runtimeManagers.splice(0).map(runtime => runtime.stop()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('SmartAppManager', () => {
  test('drains only unconfirmed routes after the last owner leaves, unless a view returns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-release-'))
    roots.push(root)
    const windows = new SmartAppWindows()
    windows.setMainReady(true)
    const interrupted = new Set(['unused', 'reclaimed'])
    const attempts: string[] = []
    const close = vi.fn()
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close,
        runtime: () => null,
        unregister: async (_, token) => {
          attempts.push(token)
          if (token === 'reclaimed') windows.retainPreview(3, token, 'preview')
          if (interrupted.delete(token)) throw new Error('Release interrupted')
        },
      },
      windows
    )
    for (const id of ['unused', 'reclaimed']) {
      windows.retain(2, id)
      manager.storeProxyToken(id, id)
    }
    manager.storeAdditionalProxyTokens('unused', ['confirmed'])
    const result = await windows.stopUnused(windows.takeUnused(windows.close(2)), id =>
      manager.stop(id, 'unused')
    )
    expect(result).toEqual({ stopped: ['unused'], failed: ['reclaimed'] })
    expect(attempts.sort()).toEqual(['confirmed', 'reclaimed', 'unused', 'unused'])
    expect(close).toHaveBeenCalledTimes(2)
    expect(windows.takeUnused([])).toEqual([])
  })

  test('releases routes if the owning window closes before startup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-start-'))
    roots.push(root)
    const preparing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const prepare = vi
      .spyOn(workbenchDshRuntime, 'prepareWorkbenchDshLaunch')
      .mockImplementationOnce(async () => {
        preparing.resolve()
        await resume.promise
        throw new Error('Preparation failed')
      })
    const windows = new SmartAppWindows()
    const active = new Set(['primary'])
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close: vi.fn(),
        runtime: () => null,
        unregister: async (_kind, token) => {
          if (!active.delete(token)) throw new Error('Duplicate release')
        },
      },
      windows
    )
    try {
      const archivePath = await createSmartAppArchive(root, validManifest())
      const preview = await manager.preview(archivePath)
      const { id } = await manager.install({ archivePath, expectedSha256: preview.sha256 })
      windows.setMainReady(true)
      windows.retain(2, id)
      const start = manager.start({ installationId: id, proxyToken: 'primary' })
      await Promise.race([preparing.promise, start])
      const cleanup = windows.stopUnused(windows.takeUnused(windows.close(2)), key =>
        manager.stop(key, 'unused')
      )
      resume.resolve()
      await expect(start).rejects.toMatchObject({
        code: 'smart_app_start_failed',
        message: 'Preparation failed',
      })
      expect(await cleanup).toEqual({ stopped: [id], failed: [] })
      expect(active.size).toBe(0)
    } finally {
      resume.resolve()
      prepare.mockRestore()
    }
  })

  test('keeps only unconfirmed routes when the cleanup renderer is replaced', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-release-'))
    roots.push(root)
    const windows = new SmartAppWindows()
    const active = new Set<string>()
    const released: string[] = []
    let interrupted = false
    let failures = 0
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        runtime: () => null,
        unregister: async (_kind, token) => {
          if (token === 'secondary' && interrupted) {
            failures++
            throw new Error('Interrupted')
          }
          if (!active.delete(token)) throw new Error('Duplicate release')
          released.push(token)
        },
      },
      windows
    )
    for (const windowId of [2, 3]) {
      windows.setMainReady(true)
      windows.retain(windowId, 'canvas')
      for (const token of ['primary', 'context', 'secondary', 'other', 'decision'])
        active.add(token)
      manager.storeProxyToken('canvas', 'primary')
      manager.storeAdditionalProxyTokens('canvas', ['secondary', 'other'])
      manager.storeContextToken('canvas', 'context')
      manager.storeDecisionToken('canvas', 'decision')
      const first = windows.takeUnused(windows.close(windowId))
      interrupted = true
      expect(await windows.stopUnused(first, id => manager.stop(id, 'unused'))).toEqual({
        stopped: [],
        failed: ['canvas'],
      })
      expect(active).toEqual(new Set(['secondary']))
      windows.setMainReady(false)
      windows.setMainReady(true)
      const pending = windows.takeUnused([])
      interrupted = false
      expect(await windows.stopUnused(pending, id => manager.stop(id, 'unused'))).toEqual({
        stopped: ['canvas'],
        failed: [],
      })
      expect(active.size).toBe(0)
      expect(windows.cleaningUnused('canvas')).toBe(false)
    }
    expect(released).toHaveLength(10)
    expect(failures).toBe(4)
  })

  test('rechecks queued cleanup when another window takes over a running app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-reclaim-'))
    roots.push(root)
    const directory = join(root, 'data', 'harness-apps')
    await mkdir(directory, { recursive: true })
    const app = { id: 'canvas', state: 'running', webUrl: 'https://example.test/', error: null }
    await writeFile(join(directory, 'installations.json'), JSON.stringify([app]))
    const windows = new SmartAppWindows()
    const close = vi.fn().mockResolvedValue(undefined)
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close,
        runtime: () => null,
        unregister: vi.fn(),
      },
      windows
    )
    windows.setMainReady(true)
    windows.retain(2, app.id)
    for (const owner of [2, 3]) {
      const unused = windows.takeUnused(windows.close(owner))
      expect(unused).toEqual([app.id])
      const queued = windows.stopUnused(unused, id => manager.stop(id, 'unused'))
      windows.retain(owner + 1, app.id)
      expect(await queued).toEqual({ stopped: [], failed: [] })
      expect(close).not.toHaveBeenCalled()
      expect(await manager.readSettings(app.id, 0, 1)).toEqual([app])
    }
    // An explicit stop in the same batch still wins over automatic cleanup.
    await Promise.all([
      manager.stop(app.id, 'unused'),
      manager.stop(app.id),
      manager.stop(app.id, 'unused'),
    ])
    expect(close).toHaveBeenCalledExactlyOnceWith('smart-app:canvas')
    expect(await manager.readSettings(app.id, 0, 1)).toEqual([
      { ...app, state: 'installed', webUrl: null },
    ])
  })

  test('an explicit stop reaches other owners before route cleanup and does not hold unrelated work', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-owners-'))
    roots.push(root)
    const directory = join(root, 'data', 'harness-apps')
    await mkdir(directory, { recursive: true })
    const apps = ['alpha', 'beta'].map(id => ({
      id,
      state: 'running',
      webUrl: 'https://example.test/',
    }))
    await writeFile(join(directory, 'installations.json'), JSON.stringify(apps))
    const notify = vi.fn()
    const windows = new SmartAppWindows(notify)
    windows.retain(1, 'alpha')
    windows.retain(2, 'alpha')
    windows.retainPreview(3, 'alpha', 'preview')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const close = vi.fn(async () => {})
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close,
        runtime: () => null,
        unregister: async (_, token) => {
          if (token === 'alpha-route') {
            entered.resolve()
            await resume.promise
          }
        },
      },
      windows
    )
    await expect(manager.stop('alpha', 'edit')).rejects.toMatchObject({ code: 'smart_app_in_use' })
    expect(close).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    manager.storeProxyToken('alpha', 'alpha-route')
    manager.storeProxyToken('beta', 'beta-route')
    const first = manager.stop('alpha')
    const other = manager.stop('beta')
    try {
      await Promise.race([entered.promise, first])
      windows.close(1)
      expect(windows.canStart(2, 'alpha')).toBe(false)
      expect(notify).toHaveBeenCalledWith(2, 'alpha', [])
      expect(notify).toHaveBeenCalledWith(3, 'alpha', ['preview'])
      await other
      expect(await manager.readSettings('beta', 0, 1)).toMatchObject([{ state: 'installed' }])
      expect(windows.confirmStop(2, 'alpha')).toBe(true)
    } finally {
      resume.resolve()
      await Promise.all([first, other])
    }
    // The pinned tab still exists, but the next preview can reload its own runtime.
    windows.retainPreview(2, 'alpha', 'next')
    expect(windows.exclusivePreview(2, 'alpha', 'next')).toBe(true)
    expect(windows.releasePreview(2, 'alpha', 'next')).toBe(true)
  })

  test('reports finished window cleanups while another app still owns its routes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-batch-'))
    roots.push(root)
    const windows = new SmartAppWindows()
    const release = Promise.withResolvers<void>()
    const progress = Promise.withResolvers<{ completed: string[]; stopped: string[] }>()
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close: vi.fn(),
        runtime: () => null,
        unregister: async (_, token) => {
          if (token === 'canvas-0') await release.promise
          if (token === 'interrupted') throw new Error('Route interrupted')
        },
      },
      windows
    )
    const ids = Array.from({ length: 64 }, (_, i) => 'canvas-' + i)
    windows.setMainReady(true)
    for (const id of [...ids, 'interrupted']) {
      windows.retain(2, id)
      manager.storeProxyToken(id, id)
    }
    const closing = windows.stopUnused(
      windows.takeUnused(windows.close(2)),
      id => manager.stop(id, 'unused'),
      (completed, stopped) => progress.resolve({ completed, stopped })
    )
    try {
      const { completed, stopped } = await progress.promise
      expect(new Set(stopped)).toEqual(new Set(ids.slice(1)))
      expect(new Set(completed)).toEqual(new Set([...ids.slice(1), 'interrupted']))
      expect(windows.cleaningUnused('interrupted')).toBe(true)
      expect(windows.cleaningUnused(ids[0])).toBe(true)
      expect(ids.slice(1).some(id => windows.cleaningUnused(id))).toBe(false)
    } finally {
      release.resolve()
      await closing
    }
    const result = await closing
    expect(result.failed).toEqual(['interrupted'])
    expect(new Set(result.stopped)).toEqual(new Set(ids))
  })

  test('coalesces concurrent closes, isolates failures and preserves intervening reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'workbench-close-'))
    roots.push(root)
    const directory = join(root, 'data', 'harness-apps')
    await mkdir(directory, { recursive: true })
    const apps = Array.from({ length: 64 }, (_, index) => ({
      id: 'canvas-' + index,
      state: 'running',
      webUrl: 'https://example.test/',
      error: null,
    }))
    const registry = join(directory, 'installations.json')
    await writeFile(registry, JSON.stringify(apps))
    const release = Promise.withResolvers<void>()
    const released = new Set<string>()
    let active = 0
    let peak = 0
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: vi.fn(),
        close: async id => {
          if (id === 'smart-app:canvas-1') throw new Error('Close interrupted')
        },
        runtime: () => null,
        unregister: async (_, token) => {
          active++
          peak = Math.max(peak, active)
          await release.promise
          active--
          released.add(token)
        },
      }
    )
    for (const { id } of apps) manager.storeProxyToken(id, id)
    const pending = Promise.allSettled(apps.slice(0, -1).map(app => manager.stop(app.id)))
    const middle = manager.readSettings(undefined, 0, 64)
    const last = manager.stop('canvas-63')
    try {
      await middle
      expect(active).toBeGreaterThan(1)
      expect(active).toBeLessThan(apps.length - 2)
    } finally {
      release.resolve()
    }
    const outcomes = await pending
    expect(outcomes.filter(item => item.status === 'rejected')).toHaveLength(1)
    expect(outcomes[1]).toMatchObject({
      status: 'rejected',
      reason: new Error('Close interrupted'),
    })
    expect((await middle).filter(app => app.state === 'running').map(app => app.id)).toEqual([
      'canvas-1',
      'canvas-63',
    ])
    await last
    expect(peak).toBeLessThanOrEqual(4)
    expect(active).toBe(0)
    expect(released.size).toBe(63)
    expect(released.has('canvas-1')).toBe(false)
    expect((await manager.readSettings(undefined, 0, 64)).filter(app => app.webUrl)).toEqual([
      apps[1],
    ])
  })

  test('starts on an OS-assigned port and persists the runtime listening URL', async ({
    onTestFinished,
  }) => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-dynamic-port-'))
    roots.push(root)
    const runtimes = new WorkbenchRuntimeManager()
    runtimeManagers.push(runtimes)
    const node = await testNodeRuntime(root)
    const launch = vi
      .spyOn(workbenchDshRuntime, 'prepareWorkbenchDshLaunch')
      .mockImplementation(async options => ({
        command: node.command,
        entry: 'fixture',
        args: [
          ...node.argsPrefix,
          '-e',
          `const server = require('node:http').createServer((_, response) => response.end('ready'))
           server.listen(0, '127.0.0.1', () => console.log('dsh web: http://127.0.0.1:' + server.address().port))`,
        ],
        cwd: root,
        dshHome: root,
        environment: node.environment,
        profile: options.manifest.entry.profile,
        url: `http://127.0.0.1:${options.port}/`,
        version: '0.1.0-rc.8',
        sourceFingerprint: 'fixture',
      }))
    const opening = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    onTestFinished(() => resume.resolve())
    const manager = createManager(
      root,
      undefined,
      {},
      {
        open: async input => {
          opening.resolve()
          await resume.promise
          return runtimes.open(input)
        },
        close: id => runtimes.close(id),
        runtime: id => runtimes.get(id),
        unregister: vi.fn().mockResolvedValue(undefined),
      }
    )
    try {
      const archivePath = await createSmartAppArchive(root, validManifest())
      const preview = await manager.preview(archivePath)
      const installation = await manager.install({ archivePath, expectedSha256: preview.sha256 })
      const startup = manager.start({
        installationId: installation.id,
        startupId: 'first-launch',
        modelBaseUrl: 'http://127.0.0.1:9000/v1/harness-router/default-model',
        proxyToken: 'default-model',
        additionalModels: [
          {
            modelKey: 'extra',
            displayName: 'Extra',
            baseUrl: 'http://127.0.0.1:9000/v1/harness-router/extra-model',
          },
        ],
        additionalProxyTokens: ['extra-model'],
      })
      try {
        await Promise.race([opening.promise, startup])
        const expected = [{ id: installation.id, displayName: installation.manifest.displayName }]
        await expect(manager.listSummaries()).resolves.toEqual(expected)
        await expect(manager.listSummaries()).resolves.toEqual(expected)
      } finally {
        resume.resolve()
      }
      const started = await startup

      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ port: 0 }))
      expect(Number(new URL(started.webUrl!).port)).toBeGreaterThan(0)
      expect(started.webUrl).toBe(runtimes.get(`smart-app:${installation.id}`)?.url)
      expect(await (await fetch(started.webUrl!)).text()).toBe('ready')
      // No follow-up renderer message is required to own or release these routes.
      await manager.start({ installationId: installation.id, proxyToken: 'stale-launch' })
      await expect(manager.startResult(installation.id, 'stale-launch')).rejects.toThrow(
        'A different Smart app launch is running'
      )
      await expect(manager.startResult(installation.id, 'first-launch')).resolves.toEqual(started)
      expect(manager.takeProxyToken(installation.id)).toBe('default-model')
      expect(manager.takeAdditionalProxyTokens(installation.id)).toEqual(['extra-model'])
      expect(manager.takeAdditionalProxyTokens(installation.id)).toEqual([])
      expect(await manager.list()).toContainEqual(
        expect.objectContaining({
          id: installation.id,
          state: 'running',
          webUrl: started.webUrl,
        })
      )
      await manager.stop(installation.id)
      await expect(manager.startResult(installation.id, 'first-launch')).resolves.toBeNull()
    } finally {
      await runtimes.stop()
      launch.mockRestore()
    }
  })

  test('creates a workbench under Documents/WeworkSmartApps when no parent is selected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-default-'))
    roots.push(root)
    const manager = createManager(root)

    const created = await manager.createDirectory({
      parentPath: '',
      name: 'default-app',
      displayName: '默认工作台',
      description: '',
      template: 'web',
    })

    expect(created.packagePath).toBe(
      join(await realpath(root), 'Documents', 'WeworkSmartApps', 'default-app')
    )
    expect(created.manifest.description).toBe('')
    expect((await stat(created.packagePath)).isDirectory()).toBe(true)
  })

  test('reports an unavailable default folder and accepts a chosen folder on retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-default-error-'))
    roots.push(root)
    await writeFile(join(root, 'Documents'), 'not a directory')
    const manager = createManager(root)
    const input = {
      parentPath: '',
      name: 'chosen-app',
      displayName: 'Chosen App',
      description: '',
      template: 'web',
    }

    await expect(manager.createDirectory(input)).rejects.toThrow(
      'Smart app default save location is unavailable'
    )
    const chosenParent = join(root, 'chosen')
    await mkdir(chosenParent)
    const created = await manager.createDirectory({ ...input, parentPath: chosenParent })
    expect(created.packagePath).toBe(join(await realpath(chosenParent), 'chosen-app'))
  })

  test('previews, installs and exports a compatible Smart app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)

    const preview = await manager.preview(archivePath)
    expect(preview).toMatchObject({
      valid: true,
      manifest: { name: 'fixture-app', version: '1.0.0' },
    })

    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      modelKey: 'fixture-model',
    })
    expect(installation).toMatchObject({
      id: 'fixture-app',
      modelKey: 'fixture-model',
      state: 'installed',
    })
    await expect(
      readFile(join(installation.packagePath, 'app', 'package.json'), 'utf8')
    ).resolves.toContain('"fixture-plugin"')

    const exported = await manager.export(installation.id)
    expect(exported.sizeBytes).toBeGreaterThan(0)
    await expect(manager.preview(exported.archivePath)).resolves.toMatchObject({
      valid: true,
      manifest: { name: 'fixture-app' },
    })

    const saved = await manager.exportToDownloads(installation.id)
    expect(saved.destinationPath).toBe(join(root, 'downloads', 'fixture-app-1.0.0.zip'))
    await expect(manager.preview(saved.destinationPath)).resolves.toMatchObject({
      valid: true,
      manifest: { name: 'fixture-app' },
    })

    const duplicate = await manager.exportToDownloads(installation.id)
    expect(duplicate.destinationPath).toBe(join(root, 'downloads', 'fixture-app-1.0.0 (1).zip'))
  })

  test('previews a standard DSH Release ZIP with declared npm tarballs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-release-'))
    roots.push(root)
    const manifest: WorkbenchAppManifest = {
      ...validManifest(),
      packages: [
        { name: 'fixture-profile', role: 'profile-bundle', path: 'app' },
        { name: 'fixture-host', role: 'host-and-web-plugin', path: 'plugins/host' },
      ],
    }
    const archivePath = await createSmartAppReleaseArchive(root, manifest)

    await expect(createManager(root).preview(archivePath)).resolves.toMatchObject({
      valid: true,
      manifest: { name: 'fixture-app', packages: manifest.packages },
      issues: [],
    })
  })

  test('rejects a DSH Release ZIP missing a declared npm tarball', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-release-'))
    roots.push(root)
    const manifest: WorkbenchAppManifest = {
      ...validManifest(),
      packages: [
        { name: 'fixture-profile', role: 'profile-bundle', path: 'app' },
        { name: 'fixture-host', role: 'host-and-web-plugin', path: 'plugins/host' },
      ],
    }
    const archivePath = await createSmartAppReleaseArchive(root, manifest, 'fixture-host')

    await expect(createManager(root).preview(archivePath)).resolves.toMatchObject({
      valid: false,
      issues: [expect.stringContaining('Smart app npm package is missing: fixture-host')],
    })
  })

  test('rejects package paths escaping the archive root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-invalid-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, {
      ...validManifest(),
      entry: {
        installPackage: '../outside',
        profile: 'fixture',
      },
      packages: [
        {
          name: 'fixture-plugin',
          role: 'profile-bundle',
          path: '../outside',
        },
      ],
    })

    await expect(createManager(root).preview(archivePath)).resolves.toMatchObject({
      valid: false,
      issues: [expect.stringContaining('incomplete identity or entry fields')],
    })
  })

  test('downloads Smart apps from a loopback HTTP marketplace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-download-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const archive = await readFile(archivePath)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        'content-length': archive.byteLength,
        'content-type': 'application/zip',
      })
      createReadStream(archivePath).pipe(response)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing server address')

    try {
      await expect(
        createManager(root).download({
          downloadUrl: `http://127.0.0.1:${address.port}/smart-app.zip`,
          sha256,
          sizeBytes: archive.byteLength,
          smartAppId: 1,
          releaseId: 2,
        })
      ).resolves.toMatchObject({
        valid: true,
        manifest: { name: 'fixture-app', version: '1.0.0' },
      })
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  })

  test('rejects Smart app downloads over non-loopback HTTP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-download-'))
    roots.push(root)

    await expect(
      createManager(root).download({
        downloadUrl: 'http://example.com/smart-app.zip',
        sha256: '0'.repeat(64),
        sizeBytes: 1,
        smartAppId: 1,
        releaseId: 2,
      })
    ).rejects.toThrow('Smart app download must use HTTPS')
  })

  test('uploads Smart apps through a loopback HTTP Backend', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-upload-'))
    roots.push(root)
    const archivePath = join(root, 'smart-app.zip')
    const archive = Buffer.from('smart-app-package')
    await writeFile(archivePath, archive)
    let uploaded = Buffer.alloc(0)
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        uploaded = Buffer.concat(chunks)
        response.writeHead(204)
        response.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing server address')

    try {
      await createManager(root).upload(
        archivePath,
        `http://127.0.0.1:${address.port}/api/smart-apps/submissions/1/artifact`
      )
      expect(uploaded).toEqual(archive)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  })

  test('rejects Smart app uploads over non-loopback HTTP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-upload-'))
    roots.push(root)
    const archivePath = join(root, 'smart-app.zip')
    await writeFile(archivePath, 'smart-app-package')

    await expect(
      createManager(root).upload(archivePath, 'http://example.com/smart-app.zip')
    ).rejects.toThrow('Smart app upload must use HTTPS')
  })

  test('rejects Smart app upload redirects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-upload-redirect-'))
    roots.push(root)
    const archivePath = join(root, 'smart-app.zip')
    await writeFile(archivePath, 'smart-app-package')
    let redirectedBytes = 0
    const redirectTarget = createServer((request, response) => {
      request.on('data', chunk => {
        redirectedBytes += Buffer.from(chunk).byteLength
      })
      request.on('end', () => {
        response.writeHead(204)
        response.end()
      })
    })
    await new Promise<void>(resolve => redirectTarget.listen(0, '127.0.0.1', resolve))
    const targetAddress = redirectTarget.address()
    if (!targetAddress || typeof targetAddress === 'string') {
      throw new Error('Missing server address')
    }
    const uploadServer = createServer((_request, response) => {
      response.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/redirected` })
      response.end()
    })
    await new Promise<void>(resolve => uploadServer.listen(0, '127.0.0.1', resolve))
    const uploadAddress = uploadServer.address()
    if (!uploadAddress || typeof uploadAddress === 'string') {
      throw new Error('Missing server address')
    }

    try {
      await expect(
        createManager(root).upload(
          archivePath,
          `http://127.0.0.1:${uploadAddress.port}/api/smart-apps/submissions/1/artifact`
        )
      ).rejects.toThrow()
      expect(redirectedBytes).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) =>
        uploadServer.close(error => (error ? reject(error) : resolve()))
      )
      await new Promise<void>((resolve, reject) =>
        redirectTarget.close(error => (error ? reject(error) : resolve()))
      )
    }
  })

  test('creates linked apps, adds local plugins and copies marketplace apps for editing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-editable-'))
    roots.push(root)
    const parent = join(root, 'projects')
    await mkdir(parent)
    const manager = createManager(root)

    const created = await manager.createDirectory({
      parentPath: parent,
      name: 'created-app',
      displayName: 'Created App',
      description: 'Editable app',
      template: 'web',
    })
    expect(created).toMatchObject({
      id: 'created-app',
      source: 'linked',
      state: 'installed',
    })

    const plugin = join(root, 'fixture-plugin')
    await mkdir(plugin)
    await writeFile(
      join(plugin, 'package.json'),
      `${JSON.stringify({
        name: '@fixture/local-plugin',
        version: '1.0.0',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      })}\n`
    )
    await writeFile(join(plugin, 'cordis.patch.yml'), '[]\n')
    const updated = await manager.addPlugin(created.id, plugin)
    expect(updated.manifest.plugins).toEqual([
      {
        spec: 'file:plugins/fixture-local-plugin',
        path: 'plugins/fixture-local-plugin',
      },
    ])

    const archivePath = await createSmartAppArchive(root, validManifest())
    const preview = await manager.preview(archivePath)
    const marketplace = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 7,
    })
    expect(marketplace.source).toBe('market')

    const copied = await manager.copyToDirectory(marketplace.id, {
      parentPath: parent,
      name: 'copied-app',
      displayName: 'Copied App',
    })
    expect(copied).toMatchObject({
      id: 'copied-app',
      source: 'linked',
      manifest: {
        displayName: 'Copied App',
        version: '0.1.0',
      },
    })

    manager.storeProxyToken(created.id, 'primary')
    manager.storeAdditionalProxyTokens(created.id, ['secondary'])
    manager.storeContextToken(created.id, 'context')
    manager.storeDecisionToken(created.id, 'decision')
    await expect(manager.delete(created.id, false, created)).rejects.toThrow('Installation changed')
    expect(await manager.list(created.id)).toMatchObject([{ id: created.id }])
    await expect(manager.delete(created.id, true, updated)).resolves.toEqual({
      proxyToken: 'primary',
      additionalProxyTokens: ['secondary'],
      contextToken: 'context',
      decisionToken: 'decision',
    })
    expect(manager.takeProxyToken(created.id)).toBeNull()
    await expect(
      readFile(join(created.packagePath, 'plugin-manifest.json'), 'utf8')
    ).resolves.toContain('"created-app"')
    await expect(manager.list()).resolves.not.toContainEqual(
      expect.objectContaining({ id: created.id })
    )
  })

  test('isolates missing workbench titles until the next valid registry update', async () => {
    const root = await mkdtemp(join(tmpdir(), 'smart-app-summaries-'))
    roots.push(root)
    const manager = createManager(root)
    const input = { parentPath: root, description: 'Summary fixture', template: 'web' }
    const first = await manager.createDirectory({ ...input, name: 'first', displayName: 'First' })
    const second = { id: 'second', displayName: 'Second' }
    await manager.createDirectory({ ...input, name: second.id, displayName: second.displayName })
    const updateTitle = async (displayName?: string) => {
      const path = join(first.packagePath, 'plugin-manifest.json')
      await writeFile(path, JSON.stringify({ ...first.manifest, displayName }))
      await manager.list(first.id)
    }

    await updateTitle()
    await expect(manager.listSummaries()).resolves.toEqual([second])
    await updateTitle('Restored')
    await expect(manager.listSummaries()).resolves.toEqual([
      { id: first.id, displayName: 'Restored' },
      second,
    ])
  })

  test('refreshes linked package metadata through the shared validator', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-refresh-'))
    roots.push(root)
    const parent = join(root, 'projects')
    await mkdir(parent)
    const manager = createManager(root)
    const created = await manager.createDirectory({
      parentPath: parent,
      name: 'refresh-app',
      displayName: 'Refresh App',
      description: 'Refresh fixture',
      template: 'web',
    })
    const manifestPath = join(created.packagePath, 'plugin-manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as WorkbenchAppManifest
    manifest.version = '0.2.0'
    manifest.displayName = 'Revised title'
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    await writeFile(join(created.packagePath, '.env.local'), 'TOKEN=development-only\n')

    await expect(manager.listSummaries()).resolves.toEqual([
      { id: created.id, displayName: 'Refresh App' },
    ])
    await expect(manager.list()).resolves.toContainEqual(
      expect.objectContaining({
        id: created.id,
        manifest: expect.objectContaining({ version: '0.2.0' }),
        state: 'installed',
      })
    )
    await expect(manager.listSummaries()).resolves.toEqual([
      { id: created.id, displayName: 'Revised title' },
    ])
    await manager.delete(created.id, false)
    await expect(manager.listSummaries()).resolves.toEqual([])
  })

  test('grants the decision capability from the manifest declaration alone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-capability-'))
    roots.push(root)
    const parent = join(root, 'projects')
    await mkdir(parent)

    const manager = createManager(root)
    const installation = await manager.createDirectory({
      parentPath: parent,
      name: 'decision-linked',
      displayName: 'Decision Linked',
      description: 'Requests the decision router',
      template: 'web',
    })
    expect(installation.grantedCapabilities).toEqual({ decisionModel: false })

    const manifestPath = join(installation.packagePath, 'plugin-manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as WorkbenchAppManifest
    manifest.capabilities = { decisionModel: true }
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    await expect(manager.list()).resolves.toContainEqual(
      expect.objectContaining({
        id: installation.id,
        grantedCapabilities: { decisionModel: true },
      })
    )

    // Neither a build-time allowlist nor a development switch takes part.
    const otherBuild = createManager(root, undefined, {
      WEWORK_DECISION_PROXY_GRANTED_SMART_APP_IDS_JSON: '[]',
      WEWORK_DECISION_PROXY_ALLOW_LINKED_APPS: 'false',
    })
    await expect(otherBuild.list()).resolves.toContainEqual(
      expect.objectContaining({
        id: installation.id,
        grantedCapabilities: { decisionModel: true },
      })
    )
  })

  test('grants a zip-imported install that declares the capability', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-market-capability-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, {
      ...validManifest(),
      capabilities: { decisionModel: true },
    })
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)

    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
    })

    expect(installation).toMatchObject({
      source: 'managed',
      grantedCapabilities: { decisionModel: true },
    })
  })

  test('never grants a capability the manifest does not request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-no-request-'))
    roots.push(root)
    const withoutRequest = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)

    const preview = await manager.preview(withoutRequest)
    const silent = await manager.install({
      archivePath: withoutRequest,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 1,
    })
    expect(silent.grantedCapabilities).toEqual({ decisionModel: false })
  })

  test('refuses a decision route when the manifest never requested the capability', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-decision-unauthorized-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 1,
    })
    expect(installation.grantedCapabilities).toEqual({ decisionModel: false })

    await expect(
      manager.start({
        installationId: installation.id,
        decisionBaseUrl: DECISION_ROUTE_URL,
        decisionProtocolVersion: 1,
      })
    ).rejects.toThrow('Smart app is not authorized to use the Wework decision router')
  })

  test('rejects malformed decision routes even for a granted installation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-decision-malformed-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, {
      ...validManifest(),
      capabilities: { decisionModel: true },
    })
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 1,
    })
    expect(installation.grantedCapabilities).toEqual({ decisionModel: true })

    const rejected = [
      `https://127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}`,
      `http://attacker.example.com/v1/decision-router/${DECISION_ROUTE_TOKEN}`,
      `http://user:pass@127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}`,
      `http://127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}?token=leak`,
      `http://127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}#fragment`,
      'http://127.0.0.1:9500/v1/decision-router/short',
      `http://127.0.0.1:9500/v2/decision-router/${DECISION_ROUTE_TOKEN}`,
      `http://127.0.0.1:9500/v1/decision-router/${DECISION_ROUTE_TOKEN}/extra`,
      'http://127.0.0.1:9500/v1/decision-router/',
    ]

    for (const decisionBaseUrl of rejected) {
      await expect(
        manager.start({
          installationId: installation.id,
          decisionBaseUrl,
          decisionProtocolVersion: 1,
        })
      ).rejects.toThrow(/Wework decision router base URL/)
    }
  })

  test('rejects an additional model route outside loopback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-extra-model-route-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      modelKey: 'default-model',
    })

    await expect(
      manager.start({
        installationId: installation.id,
        additionalModels: [
          {
            modelKey: 'extra-model',
            displayName: 'Extra model',
            baseUrl: 'http://attacker.example.com/v1/harness-router/route-token',
          },
        ],
      })
    ).rejects.toThrow('Wework model router base URL')

    await expect(
      manager.start({
        installationId: installation.id,
        additionalModels: [
          {
            modelKey: 'extra-model',
            displayName: 'Extra model',
            baseUrl: 'http://127.0.0.1:9000/v1/harness-router/route-token',
          },
        ],
      })
    ).rejects.toThrow('Wework model router requires a default model route')
  })

  test('normalizes control characters out of an accepted additional model URL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-normalized-model-route-'))
    roots.push(root)
    const runtimeHost: SmartAppRuntimeHost = {
      open: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:4173/' }),
      close: vi.fn().mockResolvedValue(undefined),
      runtime: () => null,
      unregister: vi.fn().mockResolvedValue(undefined),
    }
    const manager = createManager(root, undefined, {}, runtimeHost)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({ archivePath, expectedSha256: preview.sha256 })
    const prepare = vi.spyOn(workbenchDshRuntime, 'prepareWorkbenchDshLaunch').mockResolvedValue({
      command: process.execPath,
      entry: 'fixture',
      args: [],
      cwd: root,
      dshHome: root,
      environment: {},
      profile: 'web',
      url: 'http://127.0.0.1:4173/',
      version: '0.1.0-rc.8',
      sourceFingerprint: 'fixture',
    })
    const rawUrl = 'http://127.0.0.1:9000/v1/harness-router/abcdefgh\nij'
    try {
      await manager.start({
        installationId: installation.id,
        modelBaseUrl: 'http://127.0.0.1:9000/v1/harness-router/default-token',
        additionalModels: [{ modelKey: 'extra-model', displayName: 'Extra', baseUrl: rawUrl }],
      })

      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          additionalModels: [
            {
              modelKey: 'extra-model',
              displayName: 'Extra',
              baseUrl: new URL(rawUrl).href,
            },
          ],
        })
      )
    } finally {
      prepare.mockRestore()
    }
  })

  test('rejects an unsupported decision router protocol version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-decision-version-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, {
      ...validManifest(),
      capabilities: { decisionModel: true },
    })
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 1,
    })

    await expect(
      manager.start({
        installationId: installation.id,
        decisionBaseUrl: DECISION_ROUTE_URL,
        decisionProtocolVersion: 2,
      })
    ).rejects.toThrow('Wework decision router protocol version is not supported')
  })

  test('accepts a granted decision route and only then prepares the runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-decision-accepted-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, {
      ...validManifest(),
      capabilities: { decisionModel: true },
    })
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
      smartAppId: 42,
      releaseId: 1,
    })

    // The fixture has no bundled runtime, so the launch fails later; the point
    // is that the address passed validation instead of being rejected here.
    const failure = await manager
      .start({
        installationId: installation.id,
        decisionBaseUrl: DECISION_ROUTE_URL,
        decisionProtocolVersion: 1,
      })
      .then(() => null)
      .catch((error: unknown) => String(error))
    expect(failure).not.toBeNull()
    expect(failure).not.toMatch(/decision router/i)
  })

  test('keeps decision route tokens separate from the generic routes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-decision-token-'))
    roots.push(root)
    const manager = createManager(root)
    manager.storeProxyToken('app-1', 'proxy-token')
    manager.storeAdditionalProxyTokens('app-1', ['second-token'])
    manager.storeContextToken('app-1', 'context-token')
    manager.storeDecisionToken('app-1', 'decision-token')

    expect(manager.takeDecisionToken('app-1')).toBe('decision-token')
    expect(manager.takeDecisionToken('app-1')).toBeNull()
    // Taking the decision route must not consume the generic model routes.
    expect(manager.takeProxyToken('app-1')).toBe('proxy-token')
    expect(manager.takeAdditionalProxyTokens('app-1')).toEqual(['second-token'])
    expect(manager.takeAdditionalProxyTokens('app-1')).toEqual([])
    expect(manager.takeContextToken('app-1')).toBe('context-token')
  })

  test('keeps the installation and route registrations available after a failed package removal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-uninstall-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const app = await manager.install({ archivePath, expectedSha256: preview.sha256 })
    manager.storeContextToken(app.id, 'context-token')
    const busy = Object.assign(new Error('Package busy'), { code: 'EBUSY' })
    vi.mocked(rm).mockRejectedValueOnce(busy)
    await expect(manager.delete(app.id, false, app)).rejects.toBe(busy)
    expect(await manager.list(app.id)).toMatchObject([{ id: app.id }])
    await expect(manager.delete(app.id, false, app)).resolves.toMatchObject({
      contextToken: 'context-token',
    })
    expect(await manager.list(app.id)).toEqual([])
    await expect(stat(app.packagePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('drops cached route tokens when an installation is deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-token-cleanup-'))
    roots.push(root)
    const archivePath = await createSmartAppArchive(root, validManifest())
    const manager = createManager(root)
    const preview = await manager.preview(archivePath)
    const installation = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
    })
    manager.storeProxyToken(installation.id, 'proxy-token')
    manager.storeAdditionalProxyTokens(installation.id, ['second-token'])
    manager.storeContextToken(installation.id, 'context-token')
    manager.storeDecisionToken(installation.id, 'decision-token')

    await manager.delete(installation.id, false)

    expect(manager.takeProxyToken(installation.id)).toBeNull()
    expect(manager.takeAdditionalProxyTokens(installation.id)).toEqual([])
    expect(manager.takeContextToken(installation.id)).toBeNull()
    expect(manager.takeDecisionToken(installation.id)).toBeNull()
  })

  test('rejects unknown scaffold templates before creating a destination', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-template-'))
    roots.push(root)
    const parent = join(root, 'projects')
    await mkdir(parent)

    await expect(
      createManager(root).createDirectory({
        parentPath: parent,
        name: 'invalid-template',
        displayName: 'Invalid Template',
        description: 'Invalid fixture',
        template: 'browser-with-everything',
      })
    ).rejects.toThrow('Smart app template is invalid')
    await expect(stat(join(parent, 'invalid-template'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('exposes verification only for linked development projects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-verification-manager-'))
    roots.push(root)
    const parent = join(root, 'projects')
    await mkdir(parent)
    const report = verificationReport()
    const verificationService = {
      verify: vi.fn().mockResolvedValue(report),
      inspect: vi.fn().mockResolvedValue(report),
      pack: vi.fn().mockResolvedValue({
        archivePath: '/verified.zip',
        sha256: 'verified-sha',
        sizeBytes: 42,
        manifest: validManifest(),
        report,
      }),
    }
    const manager = createManager(root, verificationService)
    const linked = await manager.createDirectory({
      parentPath: parent,
      name: 'verified-app',
      displayName: 'Verified App',
      description: 'Verification fixture',
      template: 'web',
    })

    await expect(manager.verify(linked.id)).resolves.toBe(report)
    await expect(manager.inspectVerification(linked.id)).resolves.toBe(report)
    await expect(manager.verifyProject(linked.packagePath)).resolves.toBe(report)
    await expect(manager.inspectProject(linked.packagePath)).resolves.toBe(report)
    expect(verificationService.verify).toHaveBeenCalledWith(linked.packagePath)
    expect(verificationService.inspect).toHaveBeenCalledWith(linked.packagePath)

    await expect(manager.packProject(linked.packagePath, '/workspace/direct.zip')).resolves.toEqual(
      expect.objectContaining({ archivePath: '/verified.zip' })
    )
    expect(verificationService.pack).toHaveBeenCalledWith(
      linked.packagePath,
      '/workspace/direct.zip'
    )

    await expect(manager.export(linked.id)).resolves.toMatchObject({
      archivePath: '/verified.zip',
      sha256: 'verified-sha',
      sizeBytes: 42,
    })
    expect(verificationService.pack).toHaveBeenCalledWith(
      linked.packagePath,
      expect.stringMatching(/verified-app-0\.1\.0\.zip$/)
    )

    const archivePath = await createSmartAppArchive(root, validManifest())
    const preview = await manager.preview(archivePath)
    const managed = await manager.install({
      archivePath,
      expectedSha256: preview.sha256,
    })
    await expect(manager.verify(managed.id)).rejects.toThrow(
      'Smart app verification is only available for linked projects'
    )
    await expect(manager.export(managed.id)).resolves.toMatchObject({
      manifest: { name: 'fixture-app' },
    })
    expect(verificationService.pack).toHaveBeenCalledTimes(2)
    await expect(manager.inspectProject(parent)).rejects.toThrow(
      'Smart app project is not a linked project root'
    )
  })

  test('rejects and removes an oversized release archive', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wework-smart-app-oversized-export-'))
    roots.push(root)
    const parent = join(root, 'projects')
    const archivePath = join(root, 'oversized.zip')
    await mkdir(parent)
    await writeFile(archivePath, 'placeholder')
    const report = verificationReport()
    const manager = createManager(root, {
      verify: vi.fn().mockResolvedValue(report),
      inspect: vi.fn().mockResolvedValue(report),
      pack: vi.fn().mockResolvedValue({
        archivePath,
        sha256: 'a'.repeat(64),
        sizeBytes: 50 * 1024 * 1024 + 1,
        manifest: validManifest(),
        report,
      }),
    })
    const linked = await manager.createDirectory({
      parentPath: parent,
      name: 'oversized-app',
      displayName: 'Oversized App',
      description: 'Oversized export fixture',
      template: 'web',
    })

    await expect(manager.export(linked.id)).rejects.toThrow(
      '发布包超过 50 MB，请使用项目打包命令生成发布产物'
    )
    await expect(stat(archivePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
