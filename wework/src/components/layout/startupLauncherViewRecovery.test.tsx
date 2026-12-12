import { fireEvent, render, screen } from '@testing-library/react'
import { useCallback, useState, useSyncExternalStore } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import { buildRuntimeTaskRoute, toBrowserPath } from '@/lib/navigation'
import { createDesktopPaneWorkspaceStateForPane } from './desktopPaneWorkspaceState'
import { StartupLauncherViewProvider } from './StartupLauncherViewProvider'
import { useStartupLauncherViewRecovery } from './startupLauncherViewRecovery'

vi.mock('@/desktop/localExecutor', async importOriginal => ({
  ...(await importOriginal<typeof import('@/desktop/localExecutor')>()),
  getKnownLocalExecutorDeviceId: () => 'local-device',
}))

const localTask: RuntimeTaskAddress = { deviceId: 'local-device', taskId: 'task-1' }
const emptyDevices: DeviceInfo[] = []

function Pane({
  address,
  ready,
  visible,
  devices,
}: {
  address: RuntimeTaskAddress | null
  ready: boolean
  visible: boolean
  devices: DeviceInfo[]
}) {
  const { view, remember, settle } = useStartupLauncherViewRecovery(
    address,
    visible,
    devices,
    ready
  )
  const [state] = useState(() => createDesktopPaneWorkspaceStateForPane(undefined, {}, view))
  const subscribe = useCallback(
    (listener: () => void) => {
      settle()
      return state.subscribe(() => {
        remember?.(state.getSnapshot())
        listener()
      })
    },
    [state, settle, remember]
  )
  const snapshot = useSyncExternalStore(subscribe, state.getSnapshot, state.getSnapshot)
  return (
    <>
      <button
        onClick={() => state.setRightPanelOpen(open => !open)}
        aria-pressed={snapshot.rightPanelOpen}
      >
        Launcher
      </button>
      {snapshot.rightPanelOpen && (
        <button
          onClick={() => state.setRightPanelExpanded(expanded => !expanded)}
          aria-pressed={snapshot.rightPanelExpanded}
        >
          Expand
        </button>
      )}
    </>
  )
}

function surface({
  ownershipKey = 'local',
  address = localTask,
  restoring = false,
  connected = false,
  ready = true,
  visible = true,
  generation = 0,
  devices = emptyDevices,
}: {
  ownershipKey?: string
  address?: RuntimeTaskAddress | null
  restoring?: boolean
  connected?: boolean
  ready?: boolean
  visible?: boolean
  generation?: number
  devices?: DeviceInfo[]
}) {
  return (
    <StartupLauncherViewProvider
      localUserId={0}
      ownershipKey={ownershipKey}
      restoring={restoring}
      connected={connected}
    >
      <Pane
        key={`${ownershipKey}:${address?.deviceId}:${address?.taskId}:${generation}`}
        address={address}
        ready={ready}
        visible={visible}
        devices={devices}
      />
    </StartupLauncherViewProvider>
  )
}

const launcher = () => screen.getByRole('button', { name: 'Launcher' })
const expanded = () => screen.getByRole('button', { name: 'Expand' })
const cloud = { ownershipKey: 'cloud-1', connected: true }

const originalLocation = window.location.href
afterEach(() => window.history.replaceState({}, '', originalLocation))

test('restores a local launcher click and expansion after the initial owner remount only once', () => {
  const { rerender } = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  fireEvent.click(expanded())
  rerender(surface(cloud))
  expect(launcher()).toHaveAttribute('aria-pressed', 'true')
  expect(expanded()).toHaveAttribute('aria-pressed', 'true')
  rerender(surface({ ...cloud, generation: 1 }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
})

test('does not transfer a remote task or leave an old click for a different recovered task', () => {
  const remoteTask = { ...localTask, deviceId: 'remote-device' }
  const { rerender, unmount } = render(surface({ restoring: true, address: remoteTask }))
  fireEvent.click(launcher())
  rerender(surface({ ...cloud, address: remoteTask }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  unmount()

  const otherTask = { ...localTask, taskId: 'task-2' }
  const second = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  second.rerender(surface({ ...cloud, address: otherTask }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  second.rerender(surface(cloud))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
})

test('preserves the intended launcher until the route target replaces the temporary blank pane', () => {
  window.history.replaceState({}, '', toBrowserPath(buildRuntimeTaskRoute(localTask)))
  const { rerender } = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  fireEvent.click(expanded())
  rerender(surface({ ...cloud, address: null }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  rerender(surface({ ...cloud, visible: false }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  rerender(surface({ ...cloud, generation: 1 }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'true')
  expect(expanded()).toHaveAttribute('aria-pressed', 'true')
})

test('clears an old launcher only after the selected route alias resolves unambiguously', () => {
  const alias = 'registered-local'
  const local: DeviceInfo = {
    id: 1,
    device_id: localTask.deviceId,
    device_type: 'local',
    status: 'online',
    name: 'Local executor',
    is_default: false,
    socket_device_id: alias,
    runtime_instance_id: 'runtime',
  }
  const conflicting: DeviceInfo = {
    ...local,
    id: 2,
    device_id: 'remote-device',
    device_type: 'remote',
    runtime_instance_id: 'other-runtime',
  }
  const otherTask = { ...localTask, taskId: 'task-2' }
  window.history.replaceState(
    {},
    '',
    toBrowserPath(buildRuntimeTaskRoute({ ...otherTask, deviceId: alias }))
  )
  const { rerender, unmount } = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  rerender(surface({ ...cloud, address: otherTask, devices: [local, conflicting] }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  rerender(surface({ ...cloud, ready: false }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'true')
  unmount()

  const resolved = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  resolved.rerender(surface({ ...cloud, address: otherTask, devices: [local, conflicting] }))
  resolved.rerender(surface({ ...cloud, address: otherTask, devices: [local] }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  resolved.rerender(surface({ ...cloud, devices: [local] }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
})

test('keeps a closed launcher closed and drops a view on an explicit account switch', () => {
  const { rerender, unmount } = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  fireEvent.click(launcher())
  rerender(surface(cloud))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(launcher())
  rerender(surface({ ownershipKey: 'cloud-2', connected: true }))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
  unmount()

  const explicitLogin = render(surface({ restoring: true }))
  fireEvent.click(launcher())
  explicitLogin.rerender(surface({}))
  explicitLogin.rerender(surface(cloud))
  expect(launcher()).toHaveAttribute('aria-pressed', 'false')
})
