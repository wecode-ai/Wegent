import { describe, expect, it, vi } from 'vitest'
import { createRuntimeComposerApi, decodeRuntimeSkills } from './runtime-composer-api'

const address = { deviceId: 'remote-device', taskId: 'side-task' }
const snapshot = {
  taskId: 'side-task',
  workspacePath: '/side-workspace',
  projectPluginIds: ['tool@local'],
  apps: [],
  marketplaces: [],
  skills: [],
  store: { storePath: '/executor/store', plugins: [] },
}

describe('addressed composer catalogs', () => {
  it('reads a workspace catalog before task creation and rejects mismatched scopes', async () => {
    const target = {
      deviceId: 'remote-device',
      scope: 'workspace' as const,
      workspacePath: '/repo',
    }
    const request = vi.fn().mockResolvedValue({
      ...snapshot,
      taskId: null,
      scope: 'workspace',
      workspacePath: '/repo',
    })
    const api = createRuntimeComposerApi({ request }, async () => [])
    expect(await api.readCatalog(target, true)).toMatchObject({
      taskId: null,
      workspacePath: '/repo',
    })
    expect(request).toHaveBeenCalledWith(
      'runtime.composer.catalog.read',
      { scope: 'workspace', workspacePath: '/repo', forceRefresh: true },
      'remote-device'
    )
    request.mockResolvedValueOnce(snapshot)
    await expect(api.readCatalog(target)).rejects.toThrow('another workspace')
    request.mockResolvedValueOnce({
      ...snapshot,
      taskId: null,
      scope: 'workspace',
      workspacePath: '/other',
    })
    await expect(api.readCatalog(target)).rejects.toThrow('another workspace')
    request.mockResolvedValueOnce({
      ...snapshot,
      taskId: null,
      scope: 'workspace',
      workspacePath: '',
    })
    expect(await api.readCatalog({ ...target, workspacePath: null })).toMatchObject({
      taskId: null,
      workspacePath: '',
    })
  })
  it('merges the addressed device cloud installs and keeps the runtime catalog when unavailable', async () => {
    const request = vi.fn().mockResolvedValue(snapshot)
    const listCloud = vi.fn().mockResolvedValue([])
    const api = createRuntimeComposerApi({ request }, listCloud)
    const device = await api.readCatalog({ ...address, runtime: 'codex' }, true, {
      deviceOnly: true,
    })
    expect(device.projectPluginIds).toEqual(['tool@local'])
    expect(listCloud).not.toHaveBeenCalled()
    expect((await api.readCatalog(address)).cloudInstalledPlugins).toEqual([])
    expect(listCloud).toHaveBeenCalledWith('remote-device')
    listCloud.mockRejectedValueOnce(new Error('cloud inventory unavailable'))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(api.readCatalog(address)).resolves.toMatchObject({
        taskId: 'side-task',
        projectPluginIds: ['tool@local'],
        cloudInstalledPlugins: [],
        partial: true,
        unavailableSources: ['cloud-installed-plugins'],
      })
      expect(warning).toHaveBeenCalledWith(
        '[Wework] Failed to read cloud plugin membership; keeping the runtime catalog.',
        expect.any(Error)
      )
    } finally {
      warning.mockRestore()
    }
  })
  it('uses the selected workspace runtime and surfaces provider-native capabilities', async () => {
    const target = {
      deviceId: 'remote-device',
      scope: 'workspace' as const,
      workspacePath: '/repo',
      runtime: 'claude_code',
    }
    const request = vi.fn().mockResolvedValue({
      ...snapshot,
      taskId: null,
      scope: 'workspace',
      workspacePath: '/repo',
      runtime: 'claude_code',
      localSkills: [
        { name: 'review', path: '/repo/.claude/skills/review/SKILL.md', source: 'claude_code' },
      ],
    })
    const listCloud = vi.fn()
    const api = createRuntimeComposerApi({ request }, listCloud)
    expect(await api.readCatalog(target)).toMatchObject({
      runtime: 'claude_code',
      skills: [{ name: 'review', source: 'claude_code' }],
    })
    expect(request).toHaveBeenCalledWith(
      'runtime.composer.catalog.read',
      { scope: 'workspace', workspacePath: '/repo', runtime: 'claude_code', forceRefresh: false },
      target.deviceId
    )
    expect(listCloud).not.toHaveBeenCalled()
  })
  it('uses the selected device and task, leaving workspace resolution to the executor', async () => {
    const request = vi.fn().mockResolvedValue(snapshot)
    const api = createRuntimeComposerApi({ request }, async () => [])
    expect(
      await api.readCatalog({ ...address, workspacePath: '/stale-client-path' }, true)
    ).toMatchObject({ workspacePath: '/side-workspace', projectPluginIds: ['tool@local'] })
    expect(request).toHaveBeenCalledWith(
      'runtime.composer.catalog.read',
      { taskId: 'side-task', forceRefresh: true },
      'remote-device'
    )
    await api.searchWorkspaceEntries('remote-device', '/side-workspace', 'readme', 'search-id')
    expect(request).toHaveBeenLastCalledWith(
      'runtime.workspace.search',
      {
        deviceId: 'remote-device',
        root: '/side-workspace',
        query: 'readme',
        cancellationToken: 'search-id',
      },
      'remote-device'
    )
  })
  it('preserves disabled installed membership and inaccessible app flags for later merging', async () => {
    const request = vi.fn().mockResolvedValue({
      ...snapshot,
      apps: [{ id: 'app', name: 'App', isAccessible: false }],
      marketplaces: [
        {
          name: 'local',
          plugins: [{ name: 'tool', enabled: false, interface: { displayName: 'Tool' } }],
        },
      ],
      skills: [
        {
          cwd: '/side-workspace',
          skills: [{ name: 'pdf', path: '/side-workspace/pdf', scope: 'repo' }],
        },
      ],
      store: {
        storePath: '/store',
        plugins: [
          {
            name: 'managed',
            packageId: 'managed-id',
            enabled: true,
            marketplace: 'wegent',
            pluginPath: '/store/managed',
          },
        ],
      },
    })
    const result = await createRuntimeComposerApi({ request }, async () => []).readCatalog(address)
    expect(result.apps[0]).toMatchObject({ id: 'app', isAccessible: false })
    expect(result.marketplaces[0].plugins[0]).toMatchObject({ name: 'tool', enabled: false })
    expect(result.skills[0]).toMatchObject({ name: 'pdf', path: '/side-workspace/pdf' })
    expect(result.store.plugins[0]).toMatchObject({ packageId: 'managed-id' })
    expect(result).toMatchObject({ partial: false, unavailableSources: [] })
  })
  it('preserves unavailable runtime sources while keeping local plugins usable', async () => {
    const request = vi.fn().mockResolvedValue({
      ...snapshot,
      partial: true,
      unavailableSources: ['codex-apps', 'codex-marketplaces'],
      store: {
        storePath: '/store',
        plugins: [
          {
            name: 'managed',
            packageId: 'managed-id',
            enabled: true,
            marketplace: 'wegent',
            pluginPath: '/store/managed',
          },
        ],
      },
    })
    const result = await createRuntimeComposerApi({ request }, async () => []).readCatalog(address)
    expect(result.partial).toBe(true)
    expect(result.unavailableSources).toEqual(['codex-apps', 'codex-marketplaces'])
    expect(result.store.plugins[0]).toMatchObject({ packageId: 'managed-id' })
  })
  it('rejects a snapshot for another task and malformed sources', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ...snapshot, taskId: 'main-task' })
      .mockResolvedValueOnce({ ...snapshot, store: { storePath: '/store', plugins: [{}] } })
      .mockRejectedValueOnce(new Error('offline'))
    const api = createRuntimeComposerApi({ request }, async () => [])
    await expect(api.readCatalog(address)).rejects.toThrow('another task')
    await expect(api.readCatalog(address)).rejects.toThrow('identifier')
    await expect(api.readCatalog(address)).rejects.toThrow('offline')
    await expect(api.readCatalog({ ...address, taskId: '' })).rejects.toThrow('required')
    expect(request).toHaveBeenCalledTimes(3)
  })
  it('reads and validates registered plugin images on the target device', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ mimeType: 'image/svg+xml', bytesBase64: 'PHN2Zy8+' })
      .mockResolvedValueOnce({ mimeType: 'image/png' })
    const api = createRuntimeComposerApi({ request }, async () => [])
    await expect(api.readPluginImage('device-b', '/plugins/pdf/icon.svg')).resolves.toEqual({
      mimeType: 'image/svg+xml',
      bytesBase64: 'PHN2Zy8+',
    })
    expect(request).toHaveBeenCalledWith(
      'runtime.composer.plugin_image.read',
      { path: '/plugins/pdf/icon.svg' },
      'device-b'
    )
    await expect(api.readPluginImage('device-b', '/plugins/pdf/bad.png')).rejects.toThrow()
    await expect(api.readPluginImage('', '/plugins/pdf/icon.svg')).rejects.toThrow('required')
    await expect(api.readPluginImage('device-b', '')).rejects.toThrow('required')
  })
  it('keeps the device command decoder used by other device tools', () => {
    const alpha = { name: 'Alpha', path: '/alpha', source_priority: 1, mtime: 2 }
    expect(
      decodeRuntimeSkills(
        JSON.stringify([
          { name: 'zeta', path: '/zeta' },
          alpha,
          { ...alpha, path: '/old', mtime: 1 },
          { ...alpha, path: '/lower', source_priority: 2, mtime: 10 },
        ])
      )
    ).toEqual([alpha, { name: 'zeta', path: '/zeta' }])
    expect(() => decodeRuntimeSkills({})).toThrow('Invalid runtime skill catalog')
  })
})
