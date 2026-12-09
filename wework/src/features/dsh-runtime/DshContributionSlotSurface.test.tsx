import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { DshContributionSlotSurface } from './DshContributionSlotSurface'
import { getLoadedDshUiModule, importDshUiModule } from './dshUiModules'
import { WEWORK_DSH_SLOTS, type WeworkDshSlotEntry } from './dshUiSlots'

const source = vi.hoisted(() => ({
  entries: [{ id: 'view', module: 'first.js' }] as WeworkDshSlotEntry[],
}))
vi.mock('./useDshSlotEntries', () => ({ useDshSlotEntries: () => source.entries }))
vi.mock('./DshSlotSurface', () => ({ DshSlotSurface: () => null }))
vi.mock('./dshUiModules', () => ({
  getLoadedDshUiModule: vi.fn(),
  importDshUiModule: vi.fn(),
  retryUnloadedDshUiModule: vi.fn(),
}))
beforeEach(() => {
  source.entries = [{ id: 'view', module: 'first.js' }]
  vi.mocked(getLoadedDshUiModule).mockReset().mockReturnValue(null)
  vi.mocked(importDshUiModule).mockReset()
})

test('displays an already loaded module without waiting for the import read', () => {
  vi.mocked(getLoadedDshUiModule).mockReturnValue({ default: () => <span>Cached view</span> })
  vi.mocked(importDshUiModule).mockReturnValue(new Promise(() => {}))
  render(<DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.home} />)
  expect(screen.getByText('Cached view')).toBeInTheDocument()
})

test('a late module import cannot replace a newer contribution', async () => {
  let finishOld!: (module: unknown) => void
  vi.mocked(importDshUiModule)
    .mockReturnValueOnce(
      new Promise(resolve => {
        finishOld = resolve
      })
    )
    .mockResolvedValueOnce({ default: () => <span>Current view</span> })
  const view = render(<DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.home} />)
  source.entries = [{ id: 'view', module: 'second.js' }]
  view.rerender(<DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.home} />)
  await screen.findByText('Current view')
  await act(async () => {
    finishOld({ default: () => <span>Old view</span> })
  })
  expect(screen.queryByText('Old view')).not.toBeInTheDocument()
  expect(screen.getByText('Current view')).toBeInTheDocument()
})

test('keeps one summary owner and appends matching sections across workspace changes', () => {
  source.entries = [
    {
      id: 'git',
      module: 'git.js',
      when: { key: 'workspace.isGitRepository', notEquals: false },
    },
    { id: 'other', module: 'other.js' },
    {
      id: 'outputs',
      module: 'outputs.js',
      presentation: 'section',
      when: { key: 'conversation.available', equals: true },
    },
    {
      id: 'hidden',
      module: 'hidden.js',
      presentation: 'section',
      when: { key: 'conversation.available', equals: false },
    },
  ]
  vi.mocked(getLoadedDshUiModule).mockImplementation(module => ({
    default: () => <span>{module}</span>,
  }))
  vi.mocked(importDshUiModule).mockReturnValue(new Promise(() => {}))
  const props = (isGit: boolean | undefined) => ({
    context: { 'workspace.isGitRepository': isGit, 'conversation.available': true },
  })
  const view = render(
    <DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.conversationSummary} props={props(true)} />
  )
  expect(screen.getByText('git.js')).toBeInTheDocument()
  expect(screen.getByText('outputs.js')).toBeInTheDocument()
  expect(screen.queryByText('other.js')).not.toBeInTheDocument()
  expect(screen.queryByText('hidden.js')).not.toBeInTheDocument()
  view.rerender(
    <DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.conversationSummary} props={props(false)} />
  )
  expect(screen.queryByText('git.js')).not.toBeInTheDocument()
  expect(screen.getByText('other.js')).toBeInTheDocument()
  expect(screen.getAllByText('outputs.js')).toHaveLength(1)
  view.rerender(
    <DshContributionSlotSurface
      slot={WEWORK_DSH_SLOTS.conversationSummary}
      props={props(undefined)}
    />
  )
  expect(screen.getByText('git.js')).toBeInTheDocument()
  expect(screen.queryByText('other.js')).not.toBeInTheDocument()
  expect(screen.getAllByText('outputs.js')).toHaveLength(1)
  view.rerender(
    <DshContributionSlotSurface
      slot={WEWORK_DSH_SLOTS.conversationSummary}
      entryId="outputs"
      props={props(true)}
    />
  )
  expect(screen.queryByText('git.js')).not.toBeInTheDocument()
  expect(screen.getAllByText('outputs.js')).toHaveLength(1)
})

test('a failed summary section preserves the owner and can recover independently', async () => {
  source.entries = [
    { id: 'git', module: 'git.js' },
    { id: 'outputs', module: 'outputs.js', presentation: 'section' },
  ]
  let fail = true
  vi.mocked(getLoadedDshUiModule).mockImplementation(module =>
    module === 'git.js' ? { default: () => <span>Git controls</span> } : null
  )
  vi.mocked(importDshUiModule).mockImplementation(async module => {
    if (module === 'outputs.js' && fail) throw new Error('Section unavailable')
    return {
      default: () => <span>{module === 'git.js' ? 'Git controls' : module}</span>,
    }
  })
  const logging = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    render(<DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.conversationSummary} />)
    await screen.findByTestId('conversation-summary-section-error-outputs')
    expect(screen.getByText('Git controls')).toBeInTheDocument()
    fail = false
    fireEvent.click(screen.getByTestId('conversation-summary-section-retry-outputs'))
    await screen.findByText('outputs.js')
    expect(screen.getByText('Git controls')).toBeInTheDocument()
    expect(
      screen.queryByTestId('conversation-summary-section-error-outputs')
    ).not.toBeInTheDocument()
  } finally {
    logging.mockRestore()
  }
})
