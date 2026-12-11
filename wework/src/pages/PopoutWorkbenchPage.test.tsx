import { act, render, screen, waitFor } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import { createScopedDraftStore, useScopedDraft } from '@/features/workbench/scopedDraftStore'
import { useWorkbench, WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { PopoutWorkbenchPage } from './PopoutWorkbenchPage'

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: vi.fn(),
  subscribeDesktopHostEvents: vi.fn(() => () => undefined),
}))

vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => true,
  isDesktopRuntime: () => true,
  getDesktopWindowLabel: () => 'popout-window',
}))

vi.mock('@/components/layout/DesktopWorkbenchMain', () => ({
  DesktopWorkbenchMain: function DraftConsumer() {
    const { projectChat } = useWorkbench()
    const draft = useScopedDraft(projectChat.draftStore, projectChat.scopeKey)
    return (
      <output data-testid="popout-composer" data-scope={projectChat.scopeKey}>
        {draft.value}
      </output>
    )
  },
}))

const DROP_TEXT = 'Text dragged into a new chat'
const LOCAL_USER = { id: 0, user_name: 'Local', email: '' }
const LOCAL_DEVICE = {
  id: 0,
  device_id: 'local-device',
  device_type: 'local',
  status: 'online',
  name: 'Local Executor',
  is_default: true,
  executor_version: '1.8.5',
} as const

const emptyConnection: CloudConnectionContextValue = {
  ...DISCONNECTED_STATE,
  isConnected: false,
  desktopRestorePending: false,
  serviceKey: 'disconnected',
  connectWithAuthorization: vi.fn(),
  refreshUser: vi.fn(),
  disconnect: vi.fn(),
}

const restoringConnection: CloudConnectionContextValue = {
  ...emptyConnection,
  status: 'restoring',
  desktopRestorePending: true,
  serviceKey: 'restoring',
}

const connectedConnection: CloudConnectionContextValue = {
  ...emptyConnection,
  status: 'connected',
  isConnected: true,
  serviceKey: 'cloud:9001',
  apiBaseUrl: 'https://cloud.example/api',
  user: { id: 9001, user_name: 'Cloud', email: '' },
  token: 'fixture-token',
}

function PopoutOwner() {
  const [draftStore] = useState(createScopedDraftStore)
  const [standaloneChatKey, setStandaloneChatKey] = useState(0)
  const selectStandaloneDevice = useCallback(() => setStandaloneChatKey(key => key + 1), [])
  const scopeKey = `blank:${standaloneChatKey}`
  const context = {
    state: {
      isBootstrapping: false,
      currentRuntimeTask: null,
      currentProject: null,
      standaloneChatKey,
      standaloneDeviceId: 'local-device',
      standaloneWorkspacePath: null,
      projects: [],
      devices: [LOCAL_DEVICE],
      runtimeWork: { projects: [], chats: [], totalTasks: 0 },
    },
    projectChat: {
      scopeKey,
      draftStore,
      setInput: (value: string) => draftStore.write(scopeKey, value),
    },
    selectStandaloneDevice,
    selectProject: () => undefined,
    setWorkbenchError: () => undefined,
    startNewChat: () => undefined,
  } as unknown as WorkbenchContextValue
  return (
    <WorkbenchContext.Provider value={context}>
      <PopoutWorkbenchPage />
    </WorkbenchContext.Provider>
  )
}

function surface(connection: CloudConnectionContextValue) {
  const { key } = resolveWorkbenchOwnership(connection, LOCAL_USER)
  return (
    <CloudConnectionContext.Provider value={connection}>
      <PopoutOwner key={key} />
    </CloudConnectionContext.Provider>
  )
}

describe('Popout native drop ownership', () => {
  let pendingDrops: Array<{ action: 'new-chat'; text: string; paths: string[] }>
  const invoke = vi.mocked(invokeDesktopHost)

  beforeEach(() => {
    localStorage.clear()
    pendingDrops = [{ action: 'new-chat', text: DROP_TEXT, paths: [] }]
    invoke.mockReset()
    invoke.mockImplementation(async capability => {
      if (capability === 'systemDrag.takePending') return pendingDrops.splice(0)
      if (capability === 'preferences.get') return { systemDragEnabled: true }
      return undefined
    })
  })

  it.each([
    connectedConnection,
    { ...emptyConnection, status: 'error', serviceKey: 'error' } as const,
  ])(
    'holds the native payload during restoration and delivers it once after $status',
    async settledConnection => {
      const view = render(surface(restoringConnection))
      // Local bootstrap and workspace selection are complete, but account recovery is pending.
      await screen.findByTestId('popout-composer')
      await waitFor(() =>
        expect(screen.getByTestId('popout-composer')).toHaveAttribute('data-scope', 'blank:1')
      )
      await act(async () => {})
      expect(invoke).not.toHaveBeenCalledWith('systemDrag.takePending', {
        windowLabel: 'popout-window',
      })
      expect(pendingDrops).toHaveLength(1)

      view.rerender(surface({ ...restoringConnection, status: 'error', serviceKey: 'error' }))
      await act(async () => {})
      expect(invoke).not.toHaveBeenCalledWith('systemDrag.takePending', {
        windowLabel: 'popout-window',
      })
      expect(pendingDrops).toHaveLength(1)

      view.rerender(surface(restoringConnection))
      await act(async () => {})
      expect(pendingDrops).toHaveLength(1)

      view.rerender(surface({ ...restoringConnection, desktopRestorePending: false }))
      await act(async () => {})
      expect(pendingDrops).toHaveLength(1)

      view.rerender(surface(settledConnection))
      await waitFor(() =>
        expect(screen.getByTestId('popout-composer')).toHaveTextContent(DROP_TEXT)
      )
      expect(pendingDrops).toHaveLength(0)
      const calls = invoke.mock.calls.filter(
        ([capability]) => capability === 'systemDrag.takePending'
      )
      expect(calls).toHaveLength(1)
      expect(screen.getByTestId('popout-composer')).toHaveTextContent(new RegExp(`^${DROP_TEXT}$`))
    }
  )
})
