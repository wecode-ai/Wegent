import { expect, it, vi } from 'vitest'
import { closeLocalTerminal, startLocalTerminal } from '@/lib/local-terminal'
import {
  createWorkspacePanelCardsState,
  type WorkspacePanelCardsContext,
} from './workspacePanelCardsState'

vi.mock('@/lib/terminal-start-error', () => ({ formatTerminalStartError: String }))
vi.mock('@/config/runtime', () => ({ getRuntimeConfig: () => ({ apiBaseUrl: '' }) }))
vi.mock('@/lib/local-terminal', () => ({
  getLocalExecutorDeviceId: async () => 'local',
  localPathExists: async () => true,
  startLocalTerminal: vi.fn(),
  closeLocalTerminal: vi.fn(),
}))

function workspace(path: string): WorkspacePanelCardsContext {
  return {
    launchKey: path,
    currentProject: null,
    activeWorkspaceDeviceId: 'local',
    activeWorkspaceTaskId: 'task',
    activeWorkspacePath: path,
    hasWorkspaceContext: true,
    localTerminalSupported: true,
    localTerminalRuntimeAvailable: true,
    localTerminalCheckKey: path,
    projectTerminalAvailable: true,
    useDeviceTerminalSession: false,
    panelActive: false,
    panelVisible: false,
    showTerminalEntry: true,
    deviceSurfaceAvailable: false,
    deviceSurfaceMenuItem: null,
    deviceOnline: true,
    unavailableMessage: '',
    localUnavailableMessage: '',
  }
}

it('releases a late launch without replacing or closing the shell already owned by the tab', async () => {
  const started = Promise.withResolvers<void>()
  const delayed = Promise.withResolvers<string>()
  const live = new Set<string>()
  vi.mocked(startLocalTerminal).mockImplementation(async ({ cwd } = {}) => {
    started.resolve()
    const id = cwd === '/project' ? await delayed.promise : 'current'
    live.add(id)
    return id
  })
  vi.mocked(closeLocalTerminal).mockImplementation(async id => {
    live.delete(id)
  })

  const tab = createWorkspacePanelCardsState()
  const closeTab = tab.subscribeSession(() => {})
  const leaveProject = tab.subscribeTools(() => {}, workspace('/project'))
  const opening = tab.startTerminal('/project')
  await started.promise
  leaveProject()
  const leaveWorktree = tab.subscribeTools(() => {}, workspace('/worktree'))
  await tab.startTerminal('/worktree')
  leaveWorktree()
  const leave = tab.subscribeTools(() => {}, workspace('/project'))
  delayed.resolve('late')
  await opening
  tab.exited('late')

  expect(tab.getSessionSnapshot()).toMatchObject({ sessionId: 'current', cwd: '/worktree' })
  expect(live).toEqual(new Set(['current']))
  leave()
  closeTab()
  expect(live.size).toBe(0)
})
