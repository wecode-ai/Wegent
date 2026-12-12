import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import { preloadDefaultDshUiTestModules } from '@/test/setup.dom'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { installGitUiTestContributions } from '../../ui-git/test-support'
import { CloudWorkPage } from './CloudWorkPage'
import ConnectionsDeviceSettingsPage from './ConnectionsDeviceSettingsPage'
import { WorkbenchContext } from '@/features/workbench/workbenchContexts'
import type { WorkbenchContextValue } from '@/features/workbench/workbenchContextTypes'
import type { CloudWorkStatus } from '@/types/workbench'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'

const getAllDevices = vi.hoisted(() => vi.fn())
const sidebarMock = vi.hoisted(() => ({ renderReal: false }))
const runtimeMock = vi.hoisted(() => ({ desktop: false }))

const workbenchMock = vi.hoisted(() => ({
  value: {
    services: {
      runtimeWorkApi: {
        prepareWorktree: vi.fn(),
        deleteWorktree: vi.fn().mockResolvedValue(undefined),
      },
    },
    state: {
      user: { id: 1, user_name: 'alice', preferences: {} },
      projects: [],
      devices: [
        {
          id: 1,
          device_id: 'local-device',
          name: 'Local',
          status: 'online',
          device_type: 'local',
        },
        {
          id: 2,
          device_id: 'cloud-device',
          name: 'Cloud Box',
          status: 'online',
          device_type: 'cloud',
          bind_shell: 'claudecode',
          executor_version: '1.8.5',
        },
      ],
      runtimeWork: {
        projects: [
          {
            project: {
              key: 'cloud-project',
              id: 21,
              name: 'Cloud Project',
              stateDeviceId: 'cloud-device',
            },
            deviceWorkspaces: [
              {
                deviceId: 'cloud-device',
                deviceName: 'Cloud Box',
                available: true,
                workspacePath: '/workspace/cloud-project',
                tasks: [],
              },
            ],
          },
          {
            project: {
              key: 'local-project',
              id: 22,
              name: 'Local Project',
              stateDeviceId: 'local-device',
            },
            deviceWorkspaces: [
              {
                deviceId: 'local-device',
                deviceName: 'Local',
                available: true,
                workspacePath: '/workspace/local-project',
                tasks: [],
              },
            ],
          },
        ],
        chats: [],
        totalTasks: 0,
      },
      currentProject: null,
      currentRuntimeTask: null,
      standaloneDeviceId: null,
      standaloneWorkspacePath: null,
    },
    cloudWorkStatus: {
      availability: 'available',
      deviceInventory: 'available' as CloudWorkStatus['deviceInventory'],
      checks: {
        teams: 'available',
        devices: 'available',
        runtimeWork: 'available',
      },
      error: null,
      updatedAt: null,
    },
    selectProject: vi.fn(),
    startNewChat: vi.fn(),
    startStandaloneChat: vi.fn(),
    startNewProjectChat: vi.fn(),
    openRuntimeTask: vi.fn(),
    renameRuntimeTask: vi.fn(),
    archiveRuntimeTask: vi.fn(),
    archiveProjectConversations: vi.fn(),
    archiveProjectsConversations: vi.fn(),
    archiveChatConversations: vi.fn(),
    selectStandaloneDevice: vi.fn(),
    openStandaloneWorkspace: vi.fn(),
    refreshDevices: vi.fn().mockResolvedValue(undefined),
    createProject: vi.fn(),
    createGitWorkspaceProject: vi.fn(),
    prepareDeviceWorkspace: vi.fn(),
    deleteDeviceWorkspace: vi.fn(),
    searchRuntimeWork: vi.fn(),
    listGitRepositories: vi.fn(),
    listGitBranches: vi.fn(),
    updateProjectName: vi.fn(),
    setRuntimeProjectPinned: vi.fn().mockResolvedValue(undefined),
    setRuntimeProjectAppearance: vi.fn().mockResolvedValue(undefined),
    removeProject: vi.fn(),
    getDeviceHomeDirectory: vi.fn(),
    getProjectWorkspaceRoot: vi.fn(),
    listDeviceDirectories: vi.fn(),
    createDeviceDirectory: vi.fn(),
    cloneGitRepository: vi.fn(),
  },
}))

vi.mock('@/features/workbench/useWorkbench', async importOriginal => ({
  ...(await importOriginal<typeof import('@/features/workbench/useWorkbench')>()),
  useWorkbench: () => workbenchMock.value,
}))

vi.mock('@/features/auth/useAuth', () => ({
  useAuth: () => ({ logout: vi.fn() }),
}))

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}))

vi.mock('@/lib/runtime-environment', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/runtime-environment')>()
  return {
    ...original,
    isElectronRuntime: () => runtimeMock.desktop,
  }
})

vi.mock('@/components/layout/useDesktopSidebarCollapsed', () => ({
  useDesktopSidebarCollapsed: () => ({
    sidebarCollapsed: false,
    setSidebarCollapsed: vi.fn(),
  }),
}))

vi.mock('@/components/layout/DesktopSidebar', async importOriginal => {
  const { DesktopSidebar } =
    await importOriginal<typeof import('@/components/layout/DesktopSidebar')>()
  return {
    DesktopSidebar: (props: Parameters<typeof DesktopSidebar>[0]) =>
      sidebarMock.renderReal ? (
        <DesktopSidebar {...props} />
      ) : (
        <aside data-testid="desktop-sidebar" />
      ),
  }
})

vi.mock('@/components/layout/WorkbenchSearchDialog', () => ({
  WorkbenchSearchDialog: () => null,
}))

vi.mock('@/components/settings/settings-cloud-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/components/settings/settings-cloud-api')>()),
  createSettingsDeviceApi: () => ({ getAllDevices }),
}))

vi.mock('./DeviceSection', () => ({
  DeviceSection: ({
    devices,
    onChanged,
  }: {
    devices: Array<{ device_id: string; name: string; status: string }>
    onChanged: () => void | Promise<void>
  }) => (
    <div data-testid="cloud-device-section">
      {devices.map(device => (
        <span key={device.device_id} data-status={device.status}>
          {device.device_id} {device.name}
        </span>
      ))}
      <button type="button" onClick={() => void onChanged()}>
        Complete device change
      </button>
    </div>
  ),
}))

vi.mock('@/lib/navigation', async importOriginal => {
  const original = await importOriginal<typeof import('@/lib/navigation')>()
  return {
    ...original,
    navigateTo: vi.fn(),
  }
})

vi.mock('@/components/layout/workbenchShellEvents', () => ({
  requestProjectCreateMode: vi.fn(),
}))

await preloadDefaultDshUiTestModules()

describe('CloudWorkPage', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    getAllDevices.mockReset().mockResolvedValue([])
    sidebarMock.renderReal = false
    runtimeMock.desktop = false
    await preloadDefaultDshUiTestModules()
    await installGitUiTestContributions()
  }, 60_000)

  test('keeps local recovery available on desktop even with no cloud devices', async () => {
    runtimeMock.desktop = true
    const originalDevices = workbenchMock.value.state.devices
    workbenchMock.value.state.devices = []
    try {
      const { navigateTo } = await import('@/lib/navigation')
      render(<CloudWorkPage />)
      expect(screen.getByTestId('cloud-work-devices-empty')).toBeVisible()
      expect(screen.getByTestId('cloud-work-local-device-guidance')).toHaveTextContent(
        '本机执行环境由当前 Wework 管理'
      )
      const localVersion = screen.getByRole('button', { name: '查看本机版本' })
      expect(navigateTo).not.toHaveBeenCalled()
      localVersion.focus()
      await userEvent.keyboard('{Enter}')
      expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/settings/about')
    } finally {
      workbenchMock.value.state.devices = originalDevices
    }
  })

  test('renders before the workbench owner is ready and displays inventory as it arrives', () => {
    const { state, refreshDevices } = workbenchMock.value
    const devices = state.devices
    refreshDevices.mockImplementation(() => {
      throw new Error('Workbench owner has closed')
    })
    state.devices = []
    try {
      const view = render(<CloudWorkPage />)
      expect(screen.getByTestId('cloud-work-devices-empty')).toBeVisible()
      expect(screen.getByTestId('cloud-work-projects-empty')).toBeVisible()

      state.devices = devices
      view.rerender(<CloudWorkPage />)
      expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('cloud-device')
      expect(screen.getByRole('button', { name: /Cloud Project/ })).toBeVisible()
    } finally {
      state.devices = devices
      refreshDevices.mockReset().mockResolvedValue(undefined)
    }
  })

  test('retries failed cloud device inventory without blocking registered computers', async () => {
    const { state, cloudWorkStatus, refreshDevices } = workbenchMock.value
    const initialDevices = state.devices
    const initialCheck = cloudWorkStatus.deviceInventory
    state.devices = []
    cloudWorkStatus.deviceInventory = 'unavailable'
    try {
      const view = render(<CloudWorkPage />)
      expect(screen.getByRole('alert')).toHaveTextContent('无法加载云端与远程设备')
      expect(screen.queryByTestId('cloud-work-devices-empty')).not.toBeInTheDocument()
      await screen.findByText('此账号暂无已注册的电脑。')

      refreshDevices.mockClear()
      refreshDevices.mockImplementationOnce(async () => {
        cloudWorkStatus.deviceInventory = 'syncing'
        view.rerender(<CloudWorkPage />)
      })
      await userEvent.click(screen.getByTestId('cloud-work-devices-retry'))
      expect(refreshDevices).toHaveBeenCalledExactlyOnceWith({ cloudOnly: true })
      expect(getAllDevices).toHaveBeenCalledOnce()
      expect(screen.getByText('正在加载云端与远程设备…')).toBeVisible()

      state.devices = initialDevices
      cloudWorkStatus.deviceInventory = 'available'
      view.rerender(<CloudWorkPage />)
      expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('Cloud Box')
      expect(screen.queryByTestId('cloud-work-devices-retry')).not.toBeInTheDocument()
    } finally {
      state.devices = initialDevices
      cloudWorkStatus.deviceInventory = initialCheck
    }
  })

  test('shows the updated device on return from connection settings after a device change', async () => {
    const { state, refreshDevices } = workbenchMock.value
    const initialDevices = state.devices
    const cloudDevice = initialDevices[1]
    const updatedDevice = { ...cloudDevice, name: 'Renamed Box' }
    const tree = (settings: boolean) => (
      <WorkbenchContext.Provider value={workbenchMock.value as unknown as WorkbenchContextValue}>
        {settings ? <ConnectionsDeviceSettingsPage /> : <CloudWorkPage />}
      </WorkbenchContext.Provider>
    )
    getAllDevices.mockResolvedValue([cloudDevice])
    try {
      const view = render(tree(false))
      expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('Cloud Box')
      view.rerender(tree(true))
      refreshDevices.mockClear()
      const completed = await screen.findByRole('button', { name: 'Complete device change' })
      getAllDevices.mockResolvedValue([updatedDevice])
      refreshDevices.mockImplementationOnce(async () => {
        state.devices = [initialDevices[0], updatedDevice]
      })
      await userEvent.click(completed)
      await waitFor(() =>
        expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('Renamed Box')
      )
      expect(refreshDevices).toHaveBeenCalledExactlyOnceWith({ cloudOnly: true })

      refreshDevices.mockClear()
      const offlineDevice = { ...updatedDevice, status: 'offline' }
      state.devices = [initialDevices[0], offlineDevice]
      refreshDevices.mockImplementationOnce(async () => {
        state.devices = [initialDevices[0], updatedDevice]
        view.rerender(tree(false))
      })
      view.rerender(tree(false))
      expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('Renamed Box')
      expect(screen.getByText('cloud-device Renamed Box')).toHaveAttribute('data-status', 'online')
      expect(refreshDevices).toHaveBeenCalledExactlyOnceWith({ cloudOnly: true })
    } finally {
      state.devices = initialDevices
    }
  })

  test('keeps disconnect progress and retry visible in connection settings', async () => {
    const disconnect = vi.fn().mockResolvedValue(false)
    const tree = (status: CloudConnectionContextValue['status']) => (
      <CloudConnectionContext.Provider
        value={{
          ...DISCONNECTED_STATE,
          status,
          isConnected: false,
          serviceKey: status,
          disconnect,
          connectWithAuthorization: vi.fn(),
          refreshUser: vi.fn(),
        }}
      >
        <ConnectionsDeviceSettingsPage />
      </CloudConnectionContext.Provider>
    )
    const view = render(tree('disconnecting'))
    expect(screen.getByTestId('settings-cloud-disconnect-button')).toBeDisabled()
    expect(screen.queryByTestId('settings-cloud-connect-button')).not.toBeInTheDocument()

    view.rerender(tree('disconnect_failed'))
    expect(screen.getByRole('alert')).toBeVisible()
    await userEvent.click(screen.getByTestId('settings-cloud-disconnect-button'))
    expect(disconnect).toHaveBeenCalledOnce()

    view.rerender(tree('disconnected'))
    expect(screen.queryByTestId('settings-cloud-disconnect-button')).not.toBeInTheDocument()
    expect(screen.getByTestId('settings-cloud-connect-button')).toBeEnabled()
  })

  test('keeps local guidance separate from cloud device management', () => {
    runtimeMock.desktop = true
    render(<CloudWorkPage />)
    expect(screen.getByTestId('cloud-work-local-device-guidance')).toBeVisible()
    expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('cloud-device')
    expect(screen.getByTestId('cloud-device-section')).not.toHaveTextContent('local-device')
  })

  test('shows loading while retrying the first failed computer inventory request', async () => {
    const retry = Promise.withResolvers<[]>()
    getAllDevices.mockRejectedValueOnce(new Error('Device inventory unavailable'))
    getAllDevices.mockReturnValueOnce(retry.promise)
    render(<CloudWorkPage />)

    await userEvent.click(await screen.findByTestId('cloud-work-computers-retry'))
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('正在加载已注册的电脑…')
    expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('cloud-device')

    await act(async () => retry.resolve([]))
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent('此账号暂无已注册的电脑。')
  })

  test('lets desktop users return to their stand-in from the real sidebar', async () => {
    runtimeMock.desktop = true
    sidebarMock.renderReal = true
    const { navigateTo } = await import('@/lib/navigation')
    render(
      <RuntimeTaskLifecycleProvider
        store={new RuntimeTaskLifecycleStore('cloud-work-stand-in-return')}
      >
        <CloudWorkPage />
      </RuntimeTaskLifecycleProvider>
    )
    await userEvent.click(await screen.findByTestId('personal-stand-in-button'))
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/stand-in')
  })

  test('does not offer local Wework recovery in a web browser', () => {
    render(<CloudWorkPage />)
    expect(screen.queryByTestId('cloud-work-local-device-guidance')).not.toBeInTheDocument()
    expect(screen.queryByTestId('cloud-work-local-version-button')).not.toBeInTheDocument()
    expect(screen.getByTestId('cloud-device-section')).toHaveTextContent('cloud-device')
  })

  test.each([
    {
      action: 'pin-project',
      update: workbenchMock.value.setRuntimeProjectPinned,
      change: { pinned: true },
    },
    {
      action: 'change-project-appearance',
      update: workbenchMock.value.setRuntimeProjectAppearance,
      change: { appearance: { color: 'blue' } },
    },
  ])('handles $action from the cloud work sidebar', async ({ action, update, change }) => {
    runtimeMock.desktop = true
    sidebarMock.renderReal = true
    const user = userEvent.setup()
    render(
      <RuntimeTaskLifecycleProvider store={new RuntimeTaskLifecycleStore(action)}>
        <CloudWorkPage />
      </RuntimeTaskLifecycleProvider>
    )

    await user.click(screen.getByTestId('project-menu-21'))
    await user.click(await screen.findByTestId(`${action}-21`))

    expect(update).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'local-device',
      projectKey: 'cloud-project',
      ...change,
    })
  })

  test.each(['success', 'failure'] as const)(
    'creates a permanent cloud worktree from the sidebar and handles registration %s',
    async registration => {
      runtimeMock.desktop = true
      sidebarMock.renderReal = true
      const user = userEvent.setup()
      const { prepareWorktree, deleteWorktree } = workbenchMock.value.services.runtimeWorkApi
      const { openStandaloneWorkspace } = workbenchMock.value
      const worktreePath = '/workspace/cloud-project-worktree'
      const registrationError = 'Could not register the worktree project'
      prepareWorktree.mockResolvedValueOnce({ path: worktreePath })
      if (registration === 'failure') {
        openStandaloneWorkspace.mockRejectedValueOnce(new Error(registrationError))
      }
      render(
        <RuntimeTaskLifecycleProvider
          store={new RuntimeTaskLifecycleStore('cloud-work-permanent-worktree')}
        >
          <CloudWorkPage />
        </RuntimeTaskLifecycleProvider>
      )

      await user.click(screen.getByTestId('project-menu-21'))
      await user.click(await screen.findByTestId('create-permanent-worktree-21'))
      expect(screen.getByTestId('permanent-worktree-name-21')).toHaveValue('Cloud Project_2')
      await user.click(screen.getByTestId('confirm-create-permanent-worktree-21'))

      expect(prepareWorktree).toHaveBeenCalledExactlyOnceWith({
        deviceId: 'cloud-device',
        sourcePath: '/workspace/cloud-project',
        permanent: true,
        worktreeId: expect.stringMatching(/^permanent-/),
      })
      expect(openStandaloneWorkspace).toHaveBeenCalledExactlyOnceWith(
        'cloud-device',
        worktreePath,
        'Cloud Project_2'
      )
      if (registration === 'failure') {
        expect(await screen.findByText(registrationError)).toBeVisible()
        expect(deleteWorktree).toHaveBeenCalledExactlyOnceWith({
          deviceId: 'cloud-device',
          path: worktreePath,
          preserveSnapshot: false,
        })
        expect(screen.getByTestId('confirm-create-permanent-worktree-21')).toBeEnabled()
      } else {
        await waitFor(() =>
          expect(screen.queryByTestId('permanent-worktree-name-21')).not.toBeInTheDocument()
        )
        expect(deleteWorktree).not.toHaveBeenCalled()
      }
    }
  )

  test('clones from the cloud work sidebar and recovers from a clone failure', async () => {
    sidebarMock.renderReal = true
    let rejectClone!: (error: Error) => void
    const clonePending = new Promise<void>((_resolve, reject) => {
      rejectClone = reject
    })
    workbenchMock.value.getDeviceHomeDirectory.mockResolvedValue('/home/ubuntu')
    workbenchMock.value.cloneGitRepository
      .mockReturnValueOnce(clonePending)
      .mockResolvedValueOnce(undefined)
    const store = new RuntimeTaskLifecycleStore('cloud-work-project-clone')
    render(
      <RuntimeTaskLifecycleProvider store={store}>
        <CloudWorkPage />
      </RuntimeTaskLifecycleProvider>
    )

    await userEvent.click(screen.getByTestId('projects-create-button'))
    await userEvent.click(screen.getByTestId('project-create-remote-option'))
    await userEvent.click(screen.getByTestId('remote-project-source-git'))
    await waitFor(() =>
      expect(screen.getByTestId('remote-project-git-parent-input')).toHaveValue('/home/ubuntu')
    )
    const url = 'ssh://git@git.example.com:2222/team/repository.git'
    await userEvent.type(screen.getByTestId('remote-project-git-url-input'), url)
    await userEvent.click(screen.getByTestId('remote-project-git-submit'))

    expect(workbenchMock.value.cloneGitRepository).toHaveBeenCalledWith('cloud-device', {
      url,
      targetPath: '/home/ubuntu/repository',
    })
    expect(screen.getByTestId('remote-project-git-submit')).toBeDisabled()
    expect(workbenchMock.value.openStandaloneWorkspace).not.toHaveBeenCalled()

    await act(async () => rejectClone(new Error('SSH authentication failed')))
    expect(await screen.findByTestId('remote-project-git-error')).toHaveTextContent(
      'SSH authentication failed'
    )
    expect(screen.getByTestId('remote-project-git-url-input')).toHaveValue(url)
    expect(screen.getByTestId('remote-project-git-submit')).toBeEnabled()
    expect(workbenchMock.value.openStandaloneWorkspace).not.toHaveBeenCalled()

    await userEvent.click(screen.getByTestId('remote-project-git-submit'))
    await waitFor(() =>
      expect(workbenchMock.value.openStandaloneWorkspace).toHaveBeenCalledWith(
        'cloud-device',
        '/home/ubuntu/repository',
        'repository'
      )
    )
    expect(workbenchMock.value.cloneGitRepository).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('standalone-folder-project-dialog')).not.toBeInTheDocument()
  }, 15_000)
})
