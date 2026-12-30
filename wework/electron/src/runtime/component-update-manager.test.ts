import { lstat, mkdir, readFile, readlink, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { ComponentUpdateManager, hashComponentPath } from './component-update-manager.js'

import {
  temporaryDirectories,
  appVersion,
  updateBaseUrl,
  createFixture,
  createManager,
  createExecutorUpdate,
  createCorePluginUpdate,
  createCodexUpdate,
  componentFetch,
  writePackagedManifest,
  sha256,
} from '../../test/fixtures/component-update-manager.js'

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true }))
  )
})

describe('ComponentUpdateManager', () => {
  test.each(['missing binary', 'omitted component'])(
    'opens the installed workbench with Codex unavailable: %s',
    async mode => {
      const fixture = await createFixture()
      if (mode === 'omitted component') {
        await rm(join(fixture.resources, 'codex'), { recursive: true })
        const manifest = join(fixture.resources, 'components.json')
        const metadata = JSON.parse(await readFile(manifest, 'utf8'))
        delete metadata.components.codex
        await writeFile(manifest, JSON.stringify(metadata))
      } else {
        await rm(join(fixture.resources, 'codex', 'vendor', 'test-target', 'bin', 'codex'))
      }
      const manager = new ComponentUpdateManager({
        resourcesRoot: fixture.resources,
        dataDirectory: fixture.data,
        updateBaseUrl,
        currentAppVersion: appVersion,
        platform: 'darwin',
        arch: 'arm64',
        allowUnavailableCodex: true,
      })

      const components = await manager.prepareStartup()

      expect(components.codex).toBeUndefined()
      expect(components.contentSha256.codex).toBeUndefined()
      expect(await readFile(components.executor, 'utf8')).toBe('executor-v1')
      expect(
        await readFile(join(components.weworkCorePlugins, 'wework-app', 'web', 'code.js'), 'utf8')
      ).toBe('plugin code')
      const releasePreparation = createManager(
        fixture,
        async () => new Response(null, { status: 404 })
      )
      await expect(releasePreparation.prepareStartup()).rejects.toThrow(/codex/i)
    }
  )

  test('publishes complete plugin content and shares concurrent initialization', async () => {
    const fixture = await createFixture()
    const manager = createManager(fixture, async () => new Response(null, { status: 404 }))
    const [first, concurrent] = await Promise.all([
      createManager(fixture, async () => new Response(null, { status: 404 })).prepareStartup(),
      manager.prepareStartup(),
    ])
    expect(concurrent.weworkCorePlugins).toBe(first.weworkCorePlugins)
    expect((await lstat(first.weworkCorePlugins)).isSymbolicLink()).toBe(true)
    const content = await readlink(first.weworkCorePlugins)
    expect(await readFile(join(content, 'wework-app', 'web', 'code.js'), 'utf8')).toBe(
      'plugin code'
    )
    expect(await readFile(join(content, 'wework-app', 'web', 'vendor', 'static.js'), 'utf8')).toBe(
      'stable static'
    )
    const cache = dirname(first.weworkCorePlugins)
    const before = await readdir(cache)
    const restarted = createManager(fixture, async () => new Response(null, { status: 404 }))
    expect((await restarted.prepareStartup()).weworkCorePlugins).toBe(first.weworkCorePlugins)
    expect(await readdir(cache)).toEqual(before)
  })

  test('reuses bundled programs across isolated component activation states', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'shared-parent-executor-v2')
    const fetch = componentFetch(update.manifest, update.assetName, update.archive)
    const parent = createManager(fixture, fetch)
    await parent.stageUpdateForApp(appVersion, 'beta')
    const selected = await parent.prepareStartup()
    await parent.confirmStartup()
    const parentState = join(fixture.data, 'managed-components', 'state.json')
    const beforeState = await readFile(parentState, 'utf8')
    const beforeProgram = await stat(selected.weworkCorePlugins)
    const childData = join(fixture.root, 'development-profile')
    const child = new ComponentUpdateManager({
      resourcesRoot: fixture.resources,
      dataDirectory: childData,
      bundledComponentDirectory: join(fixture.data, 'managed-components'),
      updateBaseUrl,
      currentAppVersion: appVersion,
      platform: 'darwin',
      arch: 'arm64',
      fetch,
    })

    const initial = await child.prepareStartup()

    expect(initial.weworkCorePlugins).toBe(selected.weworkCorePlugins)
    expect((await stat(initial.weworkCorePlugins)).ino).toBe(beforeProgram.ino)
    expect((await stat(initial.weworkCorePlugins)).mtimeMs).toBe(beforeProgram.mtimeMs)
    expect(await readFile(initial.executor, 'utf8')).toBe('executor-v1')
    expect(await readFile(selected.executor, 'utf8')).toBe('shared-parent-executor-v2')
    await child.stageUpdateForApp(appVersion, 'beta')
    await child.prepareStartup()
    await child.confirmStartup()
    expect(await readFile(parentState, 'utf8')).toBe(beforeState)
    expect(await readFile(join(childData, 'managed-components', 'state.json'), 'utf8')).not.toBe('')
  })

  test('removes incomplete composition without publishing a cache entry', async () => {
    const fixture = await createFixture()
    await rm(join(fixture.resources, 'wework-app-static', 'wasm'), { recursive: true })
    const manager = createManager(fixture, async () => new Response(null, { status: 404 }))
    await expect(manager.prepareStartup()).rejects.toThrow()
    expect(
      await readdir(join(fixture.data, 'managed-components', 'composed', 'wework-core-plugins'))
    ).toEqual([])
    await mkdir(join(fixture.resources, 'wework-app-static', 'wasm'))
    expect((await stat((await manager.prepareStartup()).weworkCorePlugins)).isDirectory()).toBe(
      true
    )
  })

  test('rejects an incompatible packaged executor instead of returning startup paths', async () => {
    const fixture = await createFixture()
    const manager = createManager(
      fixture,
      async () => new Response(null, { status: 404 }),
      appVersion,
      async () => {
        throw new Error('incompatible Workbench schema')
      }
    )
    await expect(manager.prepareStartup()).rejects.toThrow('incompatible Workbench schema')
  })

  test.each(['explicit', 'interrupted-startup'])(
    'refuses %s component rollback before changing the selected set',
    async mode => {
      const fixture = await createFixture()
      const update = await createExecutorUpdate(fixture.root, 'executor-v2')
      const fetch = componentFetch(update.manifest, update.assetName, update.archive)
      const initial = createManager(fixture, fetch)
      await initial.stageUpdateForApp(appVersion, 'beta')
      await initial.prepareStartup()
      const statePath = join(fixture.data, 'managed-components', 'state.json')
      const before = await readFile(statePath, 'utf8')
      const selected: string[] = []
      const manager = createManager(fixture, fetch, appVersion, async path => {
        selected.push(path)
        throw new Error('incompatible Workbench schema')
      })
      await expect(
        mode === 'explicit' ? manager.rollbackStartup() : manager.prepareStartup()
      ).rejects.toThrow('incompatible Workbench schema')
      expect(selected).toEqual([join(fixture.resources, 'bin', 'wegent-executor')])
      expect(await readFile(statePath, 'utf8')).toBe(before)
    }
  )

  test('checks the packaged fallback when the newly selected executor is incompatible', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-incompatible')
    const fetch = componentFetch(update.manifest, update.assetName, update.archive)
    const checked: string[] = []
    const manager = createManager(fixture, fetch, appVersion, async path => {
      const content = await readFile(path, 'utf8')
      checked.push(content)
      if (content === 'executor-incompatible') throw new Error('incompatible Workbench schema')
    })
    await manager.stageUpdateForApp(appVersion, 'beta')
    const statePath = join(fixture.data, 'managed-components', 'state.json')
    const before = await readFile(statePath, 'utf8')
    const paths = await manager.prepareStartup()
    expect(paths.executor).toBe(join(fixture.resources, 'bin', 'wegent-executor'))
    expect(checked).toEqual(['executor-incompatible', 'executor-v1'])
    await manager.confirmStartup()
    expect(await manager.rollbackStartup()).toBe(false)
    expect(await readFile(statePath, 'utf8')).toBe(before)
  })

  test.each([true, false])(
    'preserves a thin release index when packaged fallback succeeds: %s',
    async fallbackSucceeds => {
      const release = await createFixture()
      const targetVersion = '1.2.3-beta.5'
      const update = await createExecutorUpdate(release.root, 'release-executor', targetVersion)
      const fetch = componentFetch(update.manifest, update.assetName, update.archive)
      await createManager(release, fetch).stageUpdateForApp(targetVersion, 'beta')
      await writePackagedManifest(release, targetVersion)
      const installed = createManager(release, fetch, targetVersion)
      await installed.prepareStartup()
      await installed.confirmStartup()
      for (const component of Object.values(release.components)) {
        await rm(join(release.resources, component.path), { recursive: true, force: true })
      }
      const statePath = join(release.data, 'managed-components', 'state.json')
      const before = await readFile(statePath, 'utf8')
      const local = { ...(await createFixture()), data: release.data }
      await writePackagedManifest(local, targetVersion)
      const manager = createManager(local, fetch, targetVersion, async path => {
        if (!fallbackSucceeds || (await readFile(path, 'utf8')) === 'release-executor') {
          throw new Error('incompatible Workbench schema')
        }
      })

      if (fallbackSucceeds) {
        expect((await manager.prepareStartup()).executor).toBe(
          join(local.resources, 'bin', 'wegent-executor')
        )
      } else {
        await expect(manager.prepareStartup()).rejects.toThrow('incompatible Workbench schema')
      }
      await manager.confirmStartup()
      expect(await manager.rollbackStartup()).toBe(false)
      expect(await readFile(statePath, 'utf8')).toBe(before)
      const restarted = createManager(release, fetch, targetVersion)
      const paths = await restarted.prepareStartup()
      expect(await readFile(paths.executor, 'utf8')).toBe('release-executor')
      expect(await readFile(paths.codex, 'utf8')).toBe('codex')
    }
  )

  test('stages updates from the running packaged components after a managed fallback', async () => {
    const fixture = await createFixture()
    let update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const fetch: typeof globalThis.fetch = async input =>
      componentFetch(update.manifest, update.assetName, update.archive)(input)
    const installed = createManager(fixture, fetch)
    await installed.stageUpdateForApp(appVersion, 'beta')
    const active = await installed.prepareStartup()
    await installed.confirmStartup()
    await writeFile(active.executor, 'corrupt executor')
    const statePath = join(fixture.data, 'managed-components', 'state.json')
    const before = JSON.parse(await readFile(statePath, 'utf8'))
    const manager = createManager(fixture, fetch)
    expect((await manager.prepareStartup()).executor).toBe(
      join(fixture.resources, 'bin', 'wegent-executor')
    )

    update = await createExecutorUpdate(fixture.root, 'executor-v3')
    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const staged = JSON.parse(await readFile(statePath, 'utf8'))
    expect(staged.current).toEqual(before.current)
    expect(staged.pending.components.executor.contentSha256).toBe(
      update.manifest.components.executor.contentSha256
    )
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v3')
  })

  test('uses packaged components when no update has been staged', async () => {
    const fixture = await createFixture()
    const manager = createManager(fixture, async () => new Response(null, { status: 404 }))

    const paths = await manager.prepareStartup()

    expect(paths.coreDsh).toBe(join(fixture.resources, 'harness-runtime'))
    expect(paths.bundledPlugins).toBe(join(fixture.resources, 'bundled-plugins'))
    expect(paths.executor).toBe(join(fixture.resources, 'bin', 'wegent-executor'))
    expect(paths.codex).toBe(
      join(fixture.resources, 'codex', 'vendor', 'test-target', 'bin', 'codex')
    )
    expect(paths.dws).toBe(join(fixture.resources, 'bin', 'dws'))
    expect(paths.dwsSource).toBe('bundled')
    await expect(
      readFile(join(paths.weworkCorePlugins, 'wework-app', 'web', 'code.js'), 'utf8')
    ).resolves.toBe('plugin code')
    await expect(
      readFile(join(paths.weworkCorePlugins, 'wework-app', 'web', 'vendor', 'static.js'), 'utf8')
    ).resolves.toBe('stable static')
    expect(
      (await lstat(join(paths.weworkCorePlugins, 'wework-terminal-runtime'))).isSymbolicLink()
    ).toBe(false)
  })

  test('downloads changed components and atomically activates them on next startup', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const fetch = componentFetch(update.manifest, update.assetName, update.archive)
    const manager = createManager(fixture, fetch)

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const activated = await manager.prepareStartup()
    expect(await readFile(activated.executor, 'utf8')).toBe('executor-v2')
    expect(activated.contentSha256.executor).toBe(update.manifest.components.executor.contentSha256)
    if (process.platform !== 'win32') {
      expect((await stat(activated.executor)).mode & 0o111).not.toBe(0)
    }
    await manager.confirmStartup()

    const restarted = createManager(fixture, fetch)
    expect(await readFile((await restarted.prepareStartup()).executor, 'utf8')).toBe('executor-v2')
  })

  test('removes component blobs that the committed state no longer references', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v3')
    const fetch = componentFetch(update.manifest, update.assetName, update.archive)
    const manager = createManager(fixture, fetch)

    const blobs = join(fixture.data, 'managed-components', 'blobs', 'executor')
    const superseded = join(blobs, 'a'.repeat(64))
    await mkdir(superseded, { recursive: true })
    await writeFile(join(superseded, 'payload'), 'superseded component')

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    // Staging publishes blob directories before it commits the pending
    // reference, so it must never sweep the directory it is writing into.
    expect(await readdir(blobs)).toContain('a'.repeat(64))

    await manager.prepareStartup()
    await manager.confirmStartup()

    const retained = update.manifest.components.executor.archiveSha256
    expect(await readdir(blobs)).toContain(retained)
    await expect(lstat(superseded)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('keeps the rollback component set until the activation settles', async () => {
    const fixture = await createFixture()
    const first = await createExecutorUpdate(fixture.root, 'executor-a')
    const firstManager = createManager(
      fixture,
      componentFetch(first.manifest, first.assetName, first.archive)
    )
    expect(await firstManager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    await firstManager.prepareStartup()
    await firstManager.confirmStartup()

    const second = await createExecutorUpdate(fixture.root, 'executor-b')
    const manager = createManager(
      fixture,
      componentFetch(second.manifest, second.assetName, second.archive)
    )
    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)

    const blobs = join(fixture.data, 'managed-components', 'blobs', 'executor')
    const previous = first.manifest.components.executor.archiveSha256
    const next = second.manifest.components.executor.archiveSha256
    expect(await readdir(blobs)).toEqual(expect.arrayContaining([previous, next]))

    await manager.prepareStartup()
    expect(await readdir(blobs)).toEqual(expect.arrayContaining([previous, next]))

    await manager.confirmStartup()
    const settled = await readdir(blobs)
    expect(settled).toContain(next)
    expect(settled).not.toContain(previous)
  })

  test('measures and reclaims superseded blobs on demand', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v3')
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )
    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    await manager.prepareStartup()
    await manager.confirmStartup()

    const blobs = join(fixture.data, 'managed-components', 'blobs', 'executor')
    const superseded = join(blobs, 'b'.repeat(64))
    await mkdir(superseded, { recursive: true })
    await writeFile(join(superseded, 'payload'), 'x'.repeat(2048))

    expect(await manager.componentCacheUsage()).toEqual({ directories: 1, bytes: 2048 })
    // Measuring is read-only: the caller decides whether to reclaim.
    expect(await readdir(blobs)).toContain('b'.repeat(64))

    expect(await manager.pruneCache()).toEqual({ directories: 1, bytes: 2048 })
    await expect(lstat(superseded)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await manager.componentCacheUsage()).toEqual({ directories: 0, bytes: 0 })
  })

  test('defers measurement instead of claiming nothing is reclaimable', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v3')
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )
    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    // Leaves activationInProgress set, which is the same window a trial occupies.
    await manager.prepareStartup()

    expect(await manager.componentCacheUsage()).toEqual({
      directories: 0,
      bytes: 0,
      deferred: true,
    })
    expect(await manager.pruneCache()).toEqual({ directories: 0, bytes: 0, deferred: true })

    await manager.confirmStartup()
    expect(await manager.componentCacheUsage()).toEqual({ directories: 0, bytes: 0 })
  })

  test('downloads only changed plugin code and composes it with unchanged static resources', async () => {
    const fixture = await createFixture()
    const update = await createCorePluginUpdate(fixture.root, 'updated plugin code')
    const requests: string[] = []
    const fetch = componentFetch(update.manifest, update.assetName, update.archive, requests)
    const manager = createManager(fixture, fetch)

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const activated = await manager.prepareStartup()

    expect(requests).toEqual([
      `${updateBaseUrl}/components-beta-macos-arm64.json`,
      `${updateBaseUrl}/${update.assetName}`,
    ])
    await expect(
      readFile(join(activated.weworkCorePlugins, 'wework-app', 'web', 'code.js'), 'utf8')
    ).resolves.toBe('updated plugin code')
    await expect(
      readFile(
        join(activated.weworkCorePlugins, 'wework-app', 'web', 'vendor', 'static.js'),
        'utf8'
      )
    ).resolves.toBe('stable static')
  })

  test.each(['pending', 'confirmed'])(
    'starts a same-version thin app from a full app %s update',
    async phase => {
      const fixture = await createFixture()
      const update = await createExecutorUpdate(fixture.root, 'executor-v2')
      const fetch = componentFetch(update.manifest, update.assetName, update.archive)
      const manager = createManager(fixture, fetch)
      await manager.stageUpdateForApp(appVersion, 'beta')
      if (phase === 'confirmed') {
        await manager.prepareStartup()
        await manager.confirmStartup()
      }
      for (const component of Object.values(fixture.components)) {
        await rm(join(fixture.resources, component.path), { recursive: true, force: true })
      }

      const thin = createManager(fixture, fetch)
      const paths = await thin.prepareStartup()
      expect(await readFile(paths.executor, 'utf8')).toBe('executor-v2')
      expect(await readFile(join(paths.bundledPlugins, 'marketplace.json'), 'utf8')).toBe(
        'bundled plugins'
      )
      expect(await readFile(join(dirname(paths.codex), 'codex-code-mode-host'), 'utf8')).toBe(
        'code-mode-host'
      )
      await thin.confirmStartup()
      expect((await createManager(fixture, fetch).prepareStartup()).contentSha256).toEqual(
        paths.contentSha256
      )
    }
  )

  test.each(['packaged', 'installed'])(
    'caches post-processed binaries for a thin app when remote hashes match %s content',
    async hashSource => {
      const fixture = await createFixture()
      const update = await createCorePluginUpdate(fixture.root, 'updated plugin code')
      await writeFile(join(fixture.resources, 'bin', 'wegent-executor'), 'stripped executor')
      if (hashSource === 'installed') {
        update.manifest.components.executor.contentSha256 = await hashComponentPath(
          join(fixture.resources, 'bin', 'wegent-executor')
        )
      }
      const requests: string[] = []
      const manager = createManager(
        fixture,
        componentFetch(update.manifest, update.assetName, update.archive, requests)
      )

      expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)

      expect(requests).toEqual([
        `${updateBaseUrl}/components-beta-macos-arm64.json`,
        `${updateBaseUrl}/${update.assetName}`,
      ])
      for (const component of Object.values(fixture.components)) {
        await rm(join(fixture.resources, component.path), { recursive: true, force: true })
      }
      const thin = createManager(fixture, async () => {
        throw new Error('Startup must not need the update server')
      })
      expect(await readFile((await thin.prepareStartup()).executor, 'utf8')).toBe(
        'stripped executor'
      )
    }
  )

  test('stages a future app component set and reuses unchanged local components', async () => {
    const fixture = await createFixture()
    const targetVersion = '1.2.3-beta.5'
    const update = await createExecutorUpdate(fixture.root, 'executor-v2', targetVersion)
    const requests: string[] = []
    const fetch = componentFetch(update.manifest, update.assetName, update.archive, requests)
    const manager = createManager(fixture, fetch)

    expect(await manager.stageUpdateForApp(targetVersion, 'beta')).toBe(true)
    expect(requests).toEqual([
      `${updateBaseUrl}/components-beta-macos-arm64.json`,
      `${updateBaseUrl}/${update.assetName}`,
    ])

    await writePackagedManifest(fixture, targetVersion)
    await Promise.all(
      [
        'harness-runtime',
        'wework-core-plugins',
        'wework-app-static',
        'bundled-plugins',
        'bin',
        'codex',
      ].map(path => rm(join(fixture.resources, path), { recursive: true, force: true }))
    )
    const updatedManager = createManager(fixture, fetch, targetVersion)
    const activated = await updatedManager.prepareStartup()
    expect(await readFile(activated.executor, 'utf8')).toBe('executor-v2')
    expect(await readFile(activated.codex, 'utf8')).toBe('codex')
    expect(await readFile(join(dirname(activated.codex), 'codex-code-mode-host'), 'utf8')).toBe(
      'code-mode-host'
    )
    expect(await updatedManager.rollbackStartup()).toBe(false)
    expect(await readFile((await updatedManager.prepareStartup()).executor, 'utf8')).toBe(
      'executor-v2'
    )
  })

  test('rejects a component manifest that does not match the requested app version', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2', '1.2.3-beta.5')
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).rejects.toThrow(
      'Component manifest is incompatible with this application'
    )
  })

  test('downloads a changed component outside the manifest origin and path', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    update.manifest.components.executor.downloadUrl = `http://components.example/independent-release/${update.assetName}`
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v2')
  })

  test('downloads changed content even when the component version is unchanged', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-rebuilt')
    update.manifest.components.executor.version = fixture.components.executor.version
    const requests: string[] = []
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive, requests)
    )

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    expect(requests).toContain(`${updateBaseUrl}/${update.assetName}`)
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe(
      'executor-rebuilt'
    )
  })

  test('activates a complete Codex runtime component with its code-mode host', async () => {
    const fixture = await createFixture()
    const update = await createCodexUpdate(fixture.root, true)
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const activated = await manager.prepareStartup()

    expect(await readFile(activated.codex, 'utf8')).toBe('codex-v2')
    expect(await readFile(join(dirname(activated.codex), 'codex-code-mode-host'), 'utf8')).toBe(
      'code-mode-host-v2'
    )
  })

  test('falls back to packaged Codex when an active component omits its code-mode host', async () => {
    const fixture = await createFixture()
    const update = await createCodexUpdate(fixture.root, false)
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const activated = await manager.prepareStartup()

    expect(activated.codex).toBe(
      join(fixture.resources, 'codex', 'vendor', 'test-target', 'bin', 'codex')
    )
    expect(await readFile(activated.codex, 'utf8')).toBe('codex')
  })

  test('rolls back an unconfirmed component set after a failed startup', async () => {
    const fixture = await createFixture()
    const first = await createExecutorUpdate(fixture.root, 'executor-v2')
    let activeUpdate = first
    const fetch: typeof globalThis.fetch = async input =>
      componentFetch(activeUpdate.manifest, activeUpdate.assetName, activeUpdate.archive)(input)
    const manager = createManager(fixture, fetch)
    await manager.stageUpdateForApp(appVersion, 'beta')
    await manager.prepareStartup()
    await manager.confirmStartup()

    activeUpdate = await createExecutorUpdate(fixture.root, 'executor-v3')
    await manager.stageUpdateForApp(appVersion, 'beta')
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v3')
    expect(await manager.rollbackStartup()).toBe(true)

    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v2')
  })

  test('automatically rolls back when the previous process did not confirm startup', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const fetch = componentFetch(update.manifest, update.assetName, update.archive)
    const manager = createManager(fixture, fetch)
    await manager.stageUpdateForApp(appVersion, 'beta')
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v2')

    const restarted = createManager(fixture, fetch)
    expect(await readFile((await restarted.prepareStartup()).executor, 'utf8')).toBe('executor-v1')
  })

  test('stages and activates a nested directory using the installed updater digest', async () => {
    const fixture = await createFixture()
    const content = 'updated plugin code'
    const update = await createCorePluginUpdate(fixture.root, content)
    // Freeze the original updater's serialized paths independently of the release hasher.
    const separator = process.platform === 'win32' ? '\\' : '/'
    const codePath = ['wework-app', 'web', 'code.js'].join(separator)
    const webPath = ['wework-app', 'web'].join(separator)
    const webHash = sha256(Buffer.from(`file:${codePath}\0${sha256(Buffer.from(content))}\0`))
    const appHash = sha256(Buffer.from(`directory:${webPath}\0${webHash}\0`))
    const expected = sha256(Buffer.from(`directory:wework-app\0${appHash}\0`))
    update.manifest.components.weworkCorePlugins.contentSha256 = expected
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    const paths = await manager.prepareStartup()
    await expect(
      readFile(join(paths.weworkCorePlugins, 'wework-app', 'web', 'code.js'), 'utf8')
    ).resolves.toBe(content)
    await manager.confirmStartup()
    const state = JSON.parse(
      await readFile(join(fixture.data, 'managed-components', 'state.json'), 'utf8')
    )
    expect(state.current.components.weworkCorePlugins.contentSha256).toBe(expected)
    expect(state.pending).toBeUndefined()
    expect(state.activationInProgress).toBeUndefined()
  })

  test('rejects incorrect extracted content and recovers after the manifest is corrected', async () => {
    const fixture = await createFixture()
    const update = await createCorePluginUpdate(fixture.root, 'updated plugin code')
    const correct = update.manifest.components.weworkCorePlugins.contentSha256
    update.manifest.components.weworkCorePlugins.contentSha256 = 'f'.repeat(64)
    const manager = createManager(
      fixture,
      componentFetch(update.manifest, update.assetName, update.archive)
    )

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).rejects.toThrow(
      'Extracted component checksum mismatch: weworkCorePlugins'
    )
    await expect(
      stat(join(fixture.data, 'managed-components', 'state.json'))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      await readdir(join(fixture.data, 'managed-components', 'blobs', 'weworkCorePlugins'))
    ).toEqual([])

    update.manifest.components.weworkCorePlugins.contentSha256 = correct
    expect(await manager.stageUpdateForApp(appVersion, 'beta')).toBe(true)
    await manager.prepareStartup()
    await manager.confirmStartup()
  })

  test('rejects a corrupt archive without staging it', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const corrupt = Buffer.from('corrupt')
    const fetch = componentFetch(update.manifest, update.assetName, corrupt)
    const manager = createManager(fixture, fetch)

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).rejects.toThrow(
      'archive size mismatch'
    )
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v1')
  })

  test('retries transient component download failures before failing the update', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const logs: Array<Record<string, unknown>> = []
    let assetRequests = 0
    const manager = new ComponentUpdateManager({
      resourcesRoot: fixture.resources,
      dataDirectory: fixture.data,
      updateBaseUrl,
      currentAppVersion: appVersion,
      platform: 'darwin',
      arch: 'arm64',
      retryDelay: async () => undefined,
      log: event => logs.push(event),
      fetch: async input => {
        const url = String(input)
        if (url.endsWith('.json')) return Response.json(update.manifest)
        assetRequests++
        if (assetRequests < 3) {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
          })
        }
        return new Response(update.archive)
      },
    })

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).resolves.toBe(true)

    expect(assetRequests).toBe(3)
    expect(logs.filter(event => event.event === 'component-download-retry')).toHaveLength(2)
    expect(await readFile((await manager.prepareStartup()).executor, 'utf8')).toBe('executor-v2')
  })

  test('retries component downloads that Chromium reports as network errors', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    const logs: Array<Record<string, unknown>> = []
    let assetRequests = 0
    const manager = new ComponentUpdateManager({
      resourcesRoot: fixture.resources,
      dataDirectory: fixture.data,
      updateBaseUrl,
      currentAppVersion: appVersion,
      platform: 'darwin',
      arch: 'arm64',
      retryDelay: async () => undefined,
      log: event => logs.push(event),
      fetch: async input => {
        const url = String(input)
        if (url.endsWith('.json')) return Response.json(update.manifest)
        assetRequests++
        if (assetRequests < 3) throw new Error('net::ERR_CONNECTION_RESET')
        return new Response(update.archive)
      },
    })

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).resolves.toBe(true)

    expect(assetRequests).toBe(3)
    expect(logs.filter(event => event.event === 'component-download-retry')).toHaveLength(2)
  })

  test('does not retry component integrity failures', async () => {
    const fixture = await createFixture()
    const update = await createExecutorUpdate(fixture.root, 'executor-v2')
    let assetRequests = 0
    const manager = new ComponentUpdateManager({
      resourcesRoot: fixture.resources,
      dataDirectory: fixture.data,
      updateBaseUrl,
      currentAppVersion: appVersion,
      platform: 'darwin',
      arch: 'arm64',
      retryDelay: async () => undefined,
      fetch: async input => {
        const url = String(input)
        if (url.endsWith('.json')) return Response.json(update.manifest)
        assetRequests++
        return new Response(Buffer.from('corrupt'))
      },
    })

    await expect(manager.stageUpdateForApp(appVersion, 'beta')).rejects.toThrow(
      'archive size mismatch'
    )
    expect(assetRequests).toBe(1)
  })
})

test('shares a staging task and bounds component downloads to three while reporting every byte', async () => {
  const fixture = await createFixture()
  const ids: ManagedComponentId[] = ['executor', 'dws', 'bundledPlugins', 'coreDsh']
  const updates = await Promise.all(
    ids.map(id => createExecutorUpdate(fixture.root, `changed-${id}`))
  )
  const manifest = structuredClone(updates[0]!.manifest)
  const assets = new Map<string, Buffer>()
  for (let i = 0; i < ids.length; i++) {
    const update = updates[i]!
    manifest.components[ids[i]!] = update.manifest.components.executor
    assets.set(`${updateBaseUrl}/${update.assetName}`, update.archive)
  }
  let active = 0
  let maximum = 0
  let requests = 0
  let unlock!: () => void
  const gate = new Promise<void>(resolve => {
    unlock = resolve
  })
  const manager = createManager(fixture, async input => {
    const url = String(input)
    if (url.endsWith('.json')) return Response.json(manifest)
    const bytes = assets.get(url)
    if (!bytes) throw new Error(`Unexpected request: ${url}`)
    requests++
    active++
    maximum = Math.max(maximum, active)
    if (active === 3) unlock()
    await gate
    active--
    return new Response(new Uint8Array(bytes))
  })
  const reports: number[] = []
  const first = manager.stageUpdateForApp(appVersion, 'beta', p => reports.push(p.downloadedBytes))
  const duplicate = manager.stageUpdateForApp(appVersion, 'beta')
  await Promise.all([first, duplicate])
  expect(maximum).toBe(3)
  expect(requests).toBe(4)
  expect(reports.at(-1)).toBe([...assets.values()].reduce((sum, bytes) => sum + bytes.length, 0))
  await manager.stageUpdateForApp(appVersion, 'beta')
  expect(requests).toBe(4)
})
