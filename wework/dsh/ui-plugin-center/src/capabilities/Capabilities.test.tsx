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
    render(
      <CapabilityWorkspace>
        <div>Existing marketplace</div>
      </CapabilityWorkspace>
    )
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    expect(api.listStandaloneSkills).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
    await waitFor(() => expect(api.listStandaloneSkills).toHaveBeenCalled())
    expect(screen.getByTestId('skills-panel')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('capability-tab-plugins'))
    expect(screen.getByText('Existing marketplace')).toBeInTheDocument()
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
    render(
      <CapabilityWorkspace>
        <StatefulMarketplace />
      </CapabilityWorkspace>
    )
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
    render(
      <CapabilityWorkspace>
        <div>Existing marketplace</div>
      </CapabilityWorkspace>
    )
    fireEvent.click(screen.getByTestId('capability-tab-skills'))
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
