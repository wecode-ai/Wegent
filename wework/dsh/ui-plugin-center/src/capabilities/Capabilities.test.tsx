import { createDeviceInventory } from '@/features/device-management/deviceInventorySource'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { rememberOrigin } from './skillOrigin'
import JSZip from 'jszip'
import type {
  PluginMarketplaceItem,
  PluginAccessTarget,
  PluginSubmissionInitRequest,
} from '@/types/api'
import type { createPluginApi } from '@/api/plugins'
import { sharedSkill, verifyShare, publishSkill } from '@/api/skillSharing'
import { SkillManagementList } from './SkillManagementWorkspace'
import { createDeviceSkills } from './deviceSkills'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { localIndex } from './skillMarket'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import '@/i18n'
import * as api from '@/api/local/capabilities'
import { hiddenByDefault, localCompatibility, needsSetup } from './skillCompatibility'
import type { SkillCatalogEntry } from '@/api/wegentSkillSource'
import { CapabilityWorkspace } from './CapabilityWorkspace'
import { SkillInstallDialog } from './SkillInstallDialog'
vi.mock('@/api/local/capabilities', async original => ({
  ...(await original<typeof api>()),
  listStandaloneSkills: vi.fn(),
  readCapabilityHome: vi.fn(),
  previewSkills: vi.fn(),
  installSkills: vi.fn(),
  discardSkillPreview: vi.fn(),
}))
vi.mock('@/components/layout/MacOSTitleBarDragRegion', () => ({
  MacOSTitleBarDragRegion: () => null,
}))
beforeEach(() => {
  vi.clearAllMocks()
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open')
  }
  vi.mocked(api.listStandaloneSkills).mockResolvedValue({ skills: [], errors: [] })
  vi.mocked(api.readCapabilityHome).mockResolvedValue('/isolated/codex')
  vi.mocked(api.discardSkillPreview).mockResolvedValue({})
})
function renderWorkspace(children: React.ReactNode) {
  const workbench = { state: { devices: [] }, services: {} } as unknown as WorkbenchContextValue
  return render(
    <WorkbenchContext.Provider value={workbench}>
      <CapabilityWorkspace>{children}</CapabilityWorkspace>
    </WorkbenchContext.Provider>
  )
}

describe('Plugins capability workspace', () => {
  test('keeps same-name copies and unreviewed releases visible and trusts the actual archive', () => {
    const item: SkillCatalogEntry = {
      id: 42,
      name: 'mermaid-diagram',
      version: '2.0.0',
      namespace: 'default',
      description: '',
      origin: 'published',
      official: true,
      downloadHint: 'check',
      bindShells: ['Chat'],
    }
    expect(localCompatibility(item)).toBe('provider')
    expect(needsSetup(localCompatibility({ ...item, official: false }))).toBe(false)
    expect(needsSetup(localCompatibility({ ...item, version: '3.0.0' }))).toBe(false)
    const flags = { provider: false, mcp: false, scripts: false }
    expect(needsSetup(localCompatibility(item, flags))).toBe(false)
    expect(localCompatibility(item, { ...flags, mcp: true })).toBe('mcp')
    expect(localCompatibility(item, { ...flags, mcp: true, provider: true })).toBe('both')
    expect(hiddenByDefault('likely', localCompatibility(item))).toBe(true)
    expect(hiddenByDefault('downloaded', localCompatibility(item, flags))).toBe(false)
    expect(hiddenByDefault('check', localCompatibility({ ...item, official: false }))).toBe(false)
    const implicit = { ...item, name: 'wegent-knowledge', version: '1.2.0' }
    expect(localCompatibility(implicit, flags)).toBe('toolSetup')
    expect(needsSetup(localCompatibility(implicit))).toBe(true)
    expect(hiddenByDefault('likely', localCompatibility(implicit))).toBe(false)
    expect(hiddenByDefault('restricted', 'localSample')).toBe(true)
    expect(hiddenByDefault('unavailable', 'unchecked')).toBe(true)
  })
  test('switches between plugins and skills without loading unused panels', async () => {
    renderWorkspace(<div>Existing marketplace</div>)
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    expect(api.listStandaloneSkills).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    await waitFor(() => expect(api.listStandaloneSkills).toHaveBeenCalled())
    expect(screen.getByTestId('skills-panel')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('capability-tab-plugins'))
    expect(screen.getByText('Existing marketplace')).toBeInTheDocument()
  })
  test('groups local imports with personal skills without relabeling shared or imported copies', async () => {
    const skills = ['imported', 'created', 'shared', 'wegent'].map(name => ({
      name,
      path: '/isolated/codex/skills/' + name + '/SKILL.md',
      enabled: true,
      scope: 'user' as const,
      description: '',
    }))
    rememberOrigin(skills[1].path, { kind: 'created' })
    rememberOrigin(skills[2].path, { kind: 'shared' })
    rememberOrigin(skills[3].path, { kind: 'wegent' })
    vi.mocked(api.listStandaloneSkills).mockResolvedValue({ skills, errors: [] })
    renderWorkspace(null)
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    fireEvent.click(await screen.findByTestId('skills-source-created'))
    expect(await screen.findByTestId('skill-row-0')).toHaveTextContent('本地导入')
    expect(screen.getByTestId('skill-row-1')).toHaveTextContent('个人创建')
    expect(screen.queryByTestId('skill-row-2')).not.toBeInTheDocument()
    expect(screen.queryByTestId('skill-shortcut-2')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('skills-source-shared'))
    expect(screen.getByTestId('skill-row-0')).toHaveTextContent('他人分享')
    expect(screen.getByTestId('skill-shortcut-0')).toHaveAccessibleName('shared')
    expect(screen.queryByTestId('skill-row-1')).not.toBeInTheDocument()
    // Leave before the debounce expires, then clear the restored query and switch again.
    fireEvent.change(screen.getByTestId('skills-search'), { target: { value: 'shared' } })
    fireEvent.click(screen.getByTestId('capability-tab-plugins'))
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    expect(await screen.findByTestId('skills-search')).toHaveValue('shared')
    fireEvent.click(screen.getByTestId('skills-search-clear'))
    fireEvent.click(screen.getByTestId('capability-tab-plugins'))
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    expect(await screen.findByTestId('skills-search')).toHaveValue('')
    expect(await screen.findByTestId('skill-row-0')).toHaveTextContent('他人分享')
    expect(screen.queryByTestId('skill-row-1')).not.toBeInTheDocument()
  })
  test('preserves marketplace state while another capability tab is active', () => {
    function StatefulMarketplace() {
      const [value, setValue] = useState('')
      return (
        <input
          data-testid="marketplace-state"
          value={value}
          onChange={event => setValue(event.target.value)}
        />
      )
    }
    renderWorkspace(<StatefulMarketplace />)
    fireEvent.change(screen.getByTestId('marketplace-state'), { target: { value: 'cached query' } })
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    expect(screen.getByTestId('capability-panel-skills')).toBeInTheDocument()
    expect(screen.getByTestId('capability-panel-plugins')).toHaveAttribute('hidden')
    fireEvent.click(screen.getByTestId('capability-tab-plugins'))
    expect(screen.getByTestId('marketplace-state')).toHaveValue('cached query')
  })
  test('locks skill source controls while a preview is pending', async () => {
    let resolvePreview: (preview: api.SkillPreview) => void = () => undefined
    vi.mocked(api.previewSkills).mockReturnValue(
      new Promise(resolve => {
        resolvePreview = resolve
      })
    )
    render(<SkillInstallDialog kind="git" projectPath="" onClose={vi.fn()} onInstalled={vi.fn()} />)
    fireEvent.change(screen.getByTestId('skill-source'), {
      target: { value: 'git@git.example.test:company/skills.git' },
    })
    fireEvent.click(screen.getByTestId('skill-install-submit'))
    await waitFor(() => expect(api.previewSkills).toHaveBeenCalled())
    expect(screen.getByTestId('skill-source')).toBeDisabled()
    expect(screen.getByTestId('skill-git-ref')).toBeDisabled()
    expect(screen.getByTestId('skill-remember-source')).toBeDisabled()
    resolvePreview({ token: 'preview', skills: [] })
    await waitFor(() => expect(screen.queryByTestId('skill-source')).not.toBeInTheDocument())
  })
  test('shares one peer catalog read while keeping bundled skills out of the marketplace', async () => {
    const readCatalog = vi.fn().mockResolvedValue({
      skills: [
        { name: 'weekly', path: '/skills/weekly/SKILL.md', description: 'Summary' },
        {
          name: 'bundled',
          path: '/skills/bundled/SKILL.md',
          description: '',
          plugin_name: 'tools',
        },
      ],
      runtimePluginIds: [],
      marketplaces: [],
      store: { plugins: [] },
    })
    const services = { composerCatalogApi: { readCatalog } } as unknown as WorkbenchServices
    const inventory = createDeviceInventory(services, 'peer', 'peer', 'scope', key => key)
    const resource = createDeviceSkills(
      services,
      'peer',
      'peer',
      '',
      'peer',
      inventory.readDeviceCatalog
    )
    const stopPlugins = inventory.plugins.subscribe(() => {})
    const stopSkills = resource.subscribe(() => {})
    try {
      await waitFor(() => expect(inventory.plugins.getSnapshot().status).toBe('ready'))
      await waitFor(() => expect(resource.getSnapshot().status).toBe('ready'))
      expect(resource.getSnapshot().data?.rows.map(row => row.title)).toEqual(['weekly'])
      expect(resource.getSnapshot().data?.setEnabled).toBeUndefined()
      expect(readCatalog).toHaveBeenCalledTimes(1)
      readCatalog.mockResolvedValue({ skills: [] })
      inventory.refresh()
      await resource.reload()
      expect(resource.getSnapshot().data?.rows).toEqual([])
    } finally {
      stopSkills()
      stopPlugins()
    }
  })
  test('labels enabled skill switches with their disabling action', async () => {
    vi.mocked(api.listStandaloneSkills).mockResolvedValue({
      skills: [
        {
          name: 'weekly-report',
          description: 'Weekly summary',
          path: '/isolated/codex/skills/weekly-report/SKILL.md',
          scope: 'user',
          enabled: true,
        },
      ],
      errors: [],
    })
    const resource = createDeviceSkills({} as WorkbenchServices, 'here', 'local', '')
    const unsubscribe = resource.subscribe(() => {})
    await waitFor(() => expect(resource.getSnapshot().status).toBe('ready'))
    const data = resource.getSnapshot().data!
    unsubscribe()
    render(<SkillManagementList rows={data.rows} busy={false} toggle={vi.fn()} />)
    expect(await screen.findByTestId('skill-toggle-0')).toHaveAccessibleName(
      /Disable weekly-report|停用 weekly-report/
    )
  })
  test('previews before installation and leaves conflicts visible for recovery', async () => {
    const onInstalled = vi.fn()
    vi.mocked(api.previewSkills).mockResolvedValue({
      token: 'preview',
      skills: [
        { name: 'weekly-report', path: 'skills/weekly-report', description: 'Weekly summary' },
      ],
    })
    vi.mocked(api.installSkills).mockRejectedValueOnce(new Error('Skill already exists'))
    render(
      <SkillInstallDialog kind="git" projectPath="" onClose={vi.fn()} onInstalled={onInstalled} />
    )
    fireEvent.change(screen.getByTestId('skill-source'), {
      target: { value: 'git@git.example.test:company/skills.git' },
    })
    fireEvent.click(screen.getByTestId('skill-install-submit'))
    await screen.findByTestId('skill-candidate-0')
    expect(api.installSkills).not.toHaveBeenCalled()
    expect(screen.getByTestId('skill-install-submit')).toBeDisabled()
    fireEvent.click(screen.getByTestId('skill-candidate-0'))
    fireEvent.click(screen.getByTestId('skill-install-submit'))
    await screen.findByRole('alert')
    expect(api.installSkills).toHaveBeenCalledWith('preview', ['skills/weekly-report'], undefined)
    expect(onInstalled).not.toHaveBeenCalled()
    expect(screen.queryByTestId('skill-source')).not.toBeInTheDocument()
  })
})

describe('Stand-alone publication permissions', () => {
  const snapshot = {
    schema: 1,
    name: 'report',
    description: 'Summarize',
    body: 'Write the report.',
  }
  const item = {
    id: 7,
    name: 'wework-skill-test',
    displayName: 'Report',
    listingType: 'skill',
    visibility: 'personal',
    version: '1.0.0',
    accessRole: 'recipient',
    allowCopy: false,
    manifest: { weworkStandaloneSkill: snapshot },
  } as PluginMarketplaceItem
  test('keeps single-skill plugins and ungranted listings out of standalone skills', () => {
    expect(sharedSkill({ ...item, manifest: { skills: './skills/' } })).toBeUndefined()
    expect(sharedSkill({ ...item, accessRole: 'catalog' })).toBeUndefined()
    expect(
      sharedSkill({
        ...item,
        manifest: { weworkStandaloneSkill: { ...snapshot, name: '../escape' } },
      })
    ).toBeUndefined()
    const installed = { name: 'report', description: '', scope: 'user', enabled: true } as const
    const inventory = localIndex(
      [
        { ...installed, path: '/codex/plugins/foo/skills/report/SKILL.md' },
        { ...installed, path: '/codex/skills/other/SKILL.md', pluginId: 'foo' },
        { ...installed, path: '/codex/skills/report/SKILL.md' },
      ],
      '/codex',
      ''
    )
    expect([...inventory.rows.keys()]).toEqual(['/codex/skills/report/SKILL.md'])
  })
  test('refuses stale versions and revoked copy permissions before materializing a local copy', async () => {
    const expected = sharedSkill({ ...item, allowCopy: true })!
    const getSkillPublication = vi.fn().mockResolvedValue(item)
    const client = { getSkillPublication } as unknown as ReturnType<typeof createPluginApi>
    await expect(verifyShare(client, expected, true)).rejects.toThrow()
    await expect(verifyShare(client, expected)).resolves.toMatchObject({ allowCopy: false })
    getSkillPublication.mockResolvedValue({ ...item, version: '1.0.1' })
    await expect(verifyShare(client, expected)).rejects.toThrow()
    getSkillPublication.mockRejectedValue(new Error('access revoked'))
    await expect(verifyShare(client, expected)).rejects.toThrow('access revoked')
  })
  test('publishes to selected users and departments only and omits local metadata', async () => {
    const targets: PluginAccessTarget[] = [
      { entityType: 'user', entityId: '2', displayName: 'Test' },
      { entityType: 'namespace', entityId: '8', displayName: 'Department' },
    ]
    const publishSubmission = vi.fn(async (_file: File, request: PluginSubmissionInitRequest) => ({
      plugin: { ...item, name: request.slug, accessRole: 'owner' },
    }))
    const client = { publishSubmission } as unknown as ReturnType<typeof createPluginApi>
    const doc = { ...snapshot, digest: 'local-only', hasFiles: true }
    const access = {
      scope: 'private',
      targets: [],
      allowCopy: false,
      accessRevision: '',
      pluginId: 0,
      revocationPendingCount: 0,
    } as const
    await publishSkill(
      client,
      'Report',
      doc,
      undefined,
      { ...access, targets: [] },
      { scope: 'restricted', targets, allowCopy: false },
      () => {}
    )
    const [file, request] = publishSubmission.mock.calls[0]
    expect(request).toMatchObject({
      listingType: 'skill',
      visibility: 'personal',
      purpose: 'restricted_share',
      targets,
      allowCopy: false,
    })
    const zip = await JSZip.loadAsync(file)
    const manifest = JSON.parse(await zip.file('.codex-plugin/plugin.json')!.async('text'))
    expect(manifest.weworkStandaloneSkill).toEqual(snapshot)
    expect(
      Object.values(zip.files)
        .filter(f => !f.dir)
        .map(f => f.name)
        .sort()
    ).toEqual(['.codex-plugin/plugin.json', 'skills/report/SKILL.md'])
  })
})
