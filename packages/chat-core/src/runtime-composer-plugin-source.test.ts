import { describe, expect, it, vi } from 'vitest'
import {
  composerAppsFromRuntimeSnapshot,
  installedPluginsFromRuntimeSnapshot,
  createRuntimeComposerPluginSource,
} from './runtime-composer-plugin-source'
import { decodeRuntimeComposerSnapshot } from './runtime-composer-snapshot'
import { toInstalledPlugin } from './codex-installed-plugins'
import { isComposerAppSelectable } from './composer-plugin-metadata'
import {
  indexPluginMatches,
  mergeInstalledPlugins,
  mergeLocalInstalledWithStorePackages,
} from './installed-plugin-merge'

const address = { deviceId: 'device-b', taskId: 'task-b' }
const translate = (key: string) => key
const wire = {
  taskId: 'task-b',
  workspacePath: '/workspace-b',
  projectPluginIds: [],
  apps: [],
  skills: [],
  marketplaces: [],
  store: { storePath: '/store', plugins: [] },
}
const plugin = {
  id: 'pdf',
  name: 'pdf',
  enabled: true,
  source: { path: './plugins/pdf' },
  interface: {
    displayName: 'PDF',
    logo: 'assets/icon.svg',
    defaultPrompt: 'Read this document',
  },
}
const snapshot = () =>
  decodeRuntimeComposerSnapshot(address, {
    ...wire,
    marketplaces: [{ name: 'local-tools', path: '/plugins', plugins: [plugin] }],
  })

describe('runtime composer plugin source', () => {
  it('isolates missing managed packages and preserves the author runtime instead of the retained release', () => {
    const broken = {
      name: 'broken',
      marketplace: 'wegent',
      packageId: 'broken',
      pluginPath: '',
      runtimeRecoveryError: 'missing',
    }
    const authored = {
      name: 'author',
      marketplace: 'wegent',
      packageId: 'author',
      pluginPath: '/artifact',
      version: '1',
      materialization: 'author_source',
      authorSource: {
        source_path: '/source',
        runtime_path: '/native',
        installed: true,
        enabled: false,
        version: '2',
      },
    }
    const decode = () =>
      decodeRuntimeComposerSnapshot(address, {
        ...wire,
        store: { ...wire.store, plugins: [broken, authored] },
      })
    expect(installedPluginsFromRuntimeSnapshot(decode(), translate)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: expect.objectContaining({ state: 'recovery_required' }),
        }),
        expect.objectContaining({
          spec: expect.objectContaining({ version: '2', enabled: false }),
        }),
      ])
    )
    broken.runtimeRecoveryError = ''
    expect(decode).toThrow()
  })

  it('retains the binding of an uninstalled author source without treating it as a local copy', () => {
    const row = () => toInstalledPlugin({ name: 'tools', plugins: [] }, plugin, null, translate)
    const cloud = row()
    cloud.spec.pluginId = 7
    const source = row()
    source.spec.sourcePayload = {
      cloudPluginId: 7,
      materialization: 'author_source',
      authorSource: { installed: false },
    }
    const matches = indexPluginMatches([cloud], [source])
    expect(matches.hasLocal(0)).toBe(true)
    expect(matches.hasCloud(0)).toBe(true)
    expect(matches.preferred(0)).toBeUndefined()
  })

  it('prefers the first compatible store directory and respects explicit cloud bindings', () => {
    const row = (name: string, id: string, localVersion = '') =>
      toInstalledPlugin(
        { name: 'tools', plugins: [] },
        { ...plugin, name, id, localVersion, installed: true },
        null,
        translate
      )
    const reader = row('pdf-reader', '42')
    Object.assign(reader.spec, { pluginId: 7, releaseId: 1 })
    const pdf = row('pdf', '43')
    Object.assign(pdf.spec, { pluginId: 8, releaseId: 2 })
    const bound = row('mirror', '7-wegent-pdf-reader-1', '1')
    bound.spec.sourcePayload = { cloudPluginId: '8', cloudInstalledPluginId: '42' }
    const first = row('mirror', '90-wegent-pdf-reader-2', '2')
    const next = row('mirror', '90-wegent-pdf-reader-3', '3')
    const native = row('pdf-reader', 'pdf-reader@tools', '4')
    const independent = row('independent', 'extra')
    const result = mergeInstalledPlugins([reader, pdf], [native, bound, first, next, independent])

    expect(result.map(item => item.spec.sourcePayload?.localVersion)).toEqual(['2', '1', undefined])
    expect(result[2]).toBe(independent)
  })

  it('uses the first compatible store package per installation and keeps independent sources', () => {
    const row = (market = 'tools') =>
      toInstalledPlugin({ name: market, plugins: [] }, plugin, null, translate)
    const store = (market: string, cloudPluginId: number, cloudInstalledPluginId: number) => {
      const item = row(market)
      item.spec.sourcePayload = { managedByWegent: true, cloudPluginId, cloudInstalledPluginId }
      return item
    }
    const bound = row()
    bound.spec.sourcePayload = { cloudPluginId: '7', cloudInstalledPluginId: '42' }
    const author = row()
    author.spec.origin = 'created'
    author.spec.sourcePayload = { cloudPluginId: 7, cloudReleaseId: 19 }
    const other = store('other', 7, 42)
    const nameOnly = store('tools', 7, 11)
    nameOnly.metadata.labels = {}
    const idOnly = store('', 7, 42)
    const result = mergeLocalInstalledWithStorePackages(
      [row(), bound, author],
      [other, nameOnly, store('tools', 8, 42), idOnly, store('other', 7, 42)]
    )

    expect(result[0].spec.sourcePayload?.cloudInstalledPluginId).toBe(11)
    expect(result[1].spec.sourcePayload).toMatchObject({
      cloudPluginId: 7,
      cloudInstalledPluginId: 42,
    })
    expect(result[2]).toBe(author)
    expect(result.slice(3)).toEqual([other])
  })

  it('merges a cloud installation with its device store package into one reference', () => {
    const value = snapshot()
    value.marketplaces = []
    const cloud = toInstalledPlugin(
      { name: 'wegent', plugins: [] },
      { ...plugin, installed: true },
      null,
      translate
    )
    cloud.spec.pluginId = 12
    cloud.spec.releaseId = 34
    cloud.metadata.labels = { id: 56 }
    value.cloudInstalledPlugins = [cloud]
    value.store.plugins = [
      {
        name: 'pdf',
        packageId: '12-wegent-pdf-1.0',
        marketplace: 'wegent',
        pluginPath: '/store/pdf',
        enabled: true,
        installedPluginId: 56,
      },
    ]
    const apps = composerAppsFromRuntimeSnapshot(value, address.deviceId, translate)
    expect(apps).toHaveLength(1)
    expect(apps[0]).toMatchObject({ id: 'plugin:pdf', name: 'PDF' })
    expect(apps[0].skillPath).toContain('pdf@')
  })
  it('uses PC normalization for installed references, metadata and local assets', () => {
    const apps = composerAppsFromRuntimeSnapshot(snapshot(), address.deviceId, translate)
    expect(apps).toHaveLength(1)
    expect(apps[0]).toMatchObject({
      id: 'plugin:pdf',
      name: 'PDF',
      logoUrl: '/plugins/plugins/pdf/assets/icon.svg',
      logoUrlDark: '/plugins/plugins/pdf/assets/icon.svg',
      skillPath: 'plugin://pdf@local-tools',
      trialTemplates: [{ name: 'Read this document', description: 'Read this document' }],
    })
  })

  it('limits the Wework inventory to plugins registered in the selected runtime', () => {
    const value = snapshot()
    value.marketplaces = []
    value.store.plugins = [
      {
        name: 'pdf',
        packageId: 'pdf-1',
        marketplace: 'wegent',
        pluginPath: '/store/pdf',
        enabled: true,
      },
      {
        name: 'another',
        packageId: 'another-1',
        marketplace: 'wegent',
        pluginPath: '/store/another',
        enabled: true,
      },
    ]
    value.runtime = 'claude_code'
    value.runtimePluginIds = ['pdf@wegent']
    expect(
      composerAppsFromRuntimeSnapshot(value, address.deviceId, translate).map(app => app.id)
    ).toEqual(['plugin:pdf'])
    value.runtime = 'acp'
    expect(composerAppsFromRuntimeSnapshot(value, address.deviceId, translate)).toEqual([])
  })

  it('coalesces menu readers, addresses the task and refreshes after settlement', async () => {
    const read = vi.fn().mockResolvedValue(snapshot())
    const resolveAsset = vi.fn().mockResolvedValue('data:image/svg+xml;base64,PHN2Zy8+')
    const source = createRuntimeComposerPluginSource(read, address, translate, resolveAsset)
    const [apps, skills] = await Promise.all([source.listApps(), source.listSkills()])
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(address, true)
    expect(apps[0].logoUrl).toBe('data:image/svg+xml;base64,PHN2Zy8+')
    expect(skills).toEqual([])
    read.mockResolvedValueOnce(decodeRuntimeComposerSnapshot(address, wire))
    expect(await source.listApps()).toEqual([])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('returns skills while plugin asset reads are still pending', async () => {
    const value = snapshot()
    value.skills = [{ name: 'review', path: '/skills/review/SKILL.md' }]
    const read = vi.fn().mockResolvedValue(value)
    let finishAsset!: (url: string) => void
    const asset = new Promise<string>(resolve => {
      finishAsset = resolve
    })
    const source = createRuntimeComposerPluginSource(read, address, translate, () => asset)
    const apps = source.listApps()
    expect(await source.listSkills()).toEqual(value.skills)
    expect(read).toHaveBeenCalledTimes(1)
    finishAsset('data:image/svg+xml;base64,PHN2Zy8+')
    expect((await apps)[0].logoUrl).toBe('data:image/svg+xml;base64,PHN2Zy8+')
  })

  it('surfaces failures and allows a fresh request without retaining partial catalogs', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(snapshot())
    const resolveAsset = vi
      .fn()
      .mockRejectedValueOnce(new Error('image offline'))
      .mockResolvedValue('data:image/png;base64,AA==')
    const source = createRuntimeComposerPluginSource(read, address, translate, resolveAsset)
    await expect(source.listApps()).rejects.toThrow('offline')
    await expect(source.listApps()).rejects.toThrow('image offline')
    expect(await source.listApps()).toHaveLength(1)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('offers retry for an unavailable installed inventory without hiding known plugins or skills', async () => {
    const incomplete = decodeRuntimeComposerSnapshot(address, {
      ...wire,
      skills: [{ skills: [{ name: 'review', path: '/skills/review/SKILL.md' }] }],
      partial: true,
      unavailableSources: ['codex-marketplaces'],
    })
    const available = { ...snapshot(), unavailableSources: incomplete.unavailableSources }
    const read = vi.fn().mockResolvedValueOnce(incomplete).mockResolvedValue(available)
    const source = createRuntimeComposerPluginSource(read, address, translate, async path => path)

    const failedApps = expect(source.listApps()).rejects.toThrow(
      'Could not read the installed Codex plugins'
    )
    await Promise.all([
      failedApps,
      expect(source.listSkills()).resolves.toEqual(incomplete.skills),
      expect(source.listCapabilities({ skills: true, plugins: true })).rejects.toThrow(
        'Could not read the installed Codex plugins'
      ),
      expect(source.listCapabilities({ skills: true, plugins: false })).resolves.toEqual({
        skills: incomplete.skills,
        apps: [],
      }),
    ])
    expect(read).toHaveBeenCalledTimes(1)
    expect(await source.listApps()).toHaveLength(1)
    await expect(source.listCapabilities({ skills: false, plugins: true })).rejects.toThrow(
      'Could not read the installed Codex plugins'
    )
  })

  it('keeps confirmed app bindings usable when only skill discovery failed', async () => {
    const value = snapshot()
    value.apps = [{ id: 'pdf', name: 'PDF', isAccessible: true }]
    value.unavailableSources = ['codex-skills']
    const source = createRuntimeComposerPluginSource(
      async () => value,
      address,
      translate,
      async path => path
    )
    await expect(source.listCapabilities({ skills: true, plugins: false })).rejects.toThrow(
      'Could not read the installed Codex skills'
    )
    const { apps } = await source.listCapabilities({ skills: false, plugins: true })
    expect(apps).toMatchObject([{ id: 'pdf', pluginUri: 'plugin://pdf@local-tools' }])
  })

  it('exposes the installed package for chat authorization without enabling the inaccessible app', () => {
    const value = snapshot()
    value.apps = [{ id: 'pdf', name: 'PDF', isAccessible: false }]
    const apps = composerAppsFromRuntimeSnapshot(value, address.deviceId, translate)
    expect(apps).toHaveLength(1)
    expect(apps[0].isAccessible).toBe(false)
    expect(apps[0].source).toBe('installed-plugin')
    expect(apps[0].skillPath).toBe('plugin://pdf@local-tools')
    expect(isComposerAppSelectable(apps[0])).toBe(true)
    expect(value.apps[0].isAccessible).toBe(false)
  })

  it('uses explicit project enablement and the PC personal-marketplace preference', () => {
    const value = decodeRuntimeComposerSnapshot(address, {
      ...wire,
      marketplaces: [
        { name: 'personal', plugins: [plugin] },
        { name: 'wework-personal', plugins: [{ ...plugin, enabled: false }] },
      ],
    })
    expect(composerAppsFromRuntimeSnapshot(value, address.deviceId, translate)).toEqual([])
    value.projectPluginIds = ['pdf@wework-personal']
    const apps = composerAppsFromRuntimeSnapshot(value, address.deviceId, translate)
    expect(apps).toHaveLength(1)
    expect(apps[0].skillPath).toContain('wework-personal')
  })
})
