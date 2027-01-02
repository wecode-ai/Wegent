import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useOptionalCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { SidebarDevicePopover } from './SidebarDevicePopover'
import type { DeviceInfo } from '@/types/devices'
import { requestCloudDevice } from './cloudDeviceNavigation'
import { CloudWorkDevices } from './CloudWorkDevices'

it('keeps a late current registration visible and recovers after deleting the last page of offline computers', () => {
  const registrations = Array.from(
    { length: 39 },
    (_, id): DeviceInfo => ({
      id,
      name: 'macOS-Device-' + id,
      device_type: 'app',
      device_id: 'app-' + id,
      execution_target_id: 'app-record-' + id,
      runtime_instance_id: 'instance-' + id,
      bind_shell: 'claudecode',
      is_default: false,
      status: id === 38 ? 'online' : id === 37 ? 'busy' : 'offline',
    })
  )
  const view = (devices: DeviceInfo[]) => (
    <CloudWorkDevices
      currentInstance="instance-38"
      registrations={devices}
      cloud={[]}
      deviceStatus="ready"
      computerStatus="ready"
      onComputerChanged={async () => {}}
      onDeviceChanged={async () => {}}
    />
  )
  const { rerender } = render(view(registrations))
  const rows = () => screen.getAllByRole('heading', { level: 3 }).map(row => row.textContent)
  expect(rows()).toEqual(['macOS-Device-38', 'macOS-Device-37'])
  expect(screen.queryByTestId('connection-delete-button-app-record-38')).toBeNull()
  fireEvent.click(screen.getByTestId('cloud-work-filter-offline'))
  expect(rows()).toHaveLength(6)
  for (let i = 0; i < 6; i++) fireEvent.click(screen.getByTestId('cloud-work-devices-next'))
  expect(rows()).toEqual(['macOS-Device-36'])
  rerender(view(registrations.filter(device => device.id !== 36)))
  expect(rows()).toHaveLength(6)
  expect(screen.getByTestId('cloud-work-devices-next')).toBeDisabled()
  fireEvent.change(screen.getByTestId('cloud-work-device-search'), {
    target: { value: ' DEVICE-20 ' },
  })
  expect(rows()).toEqual(['macOS-Device-20'])
  expect(screen.getByTestId('connection-delete-button-app-record-20')).toBeEnabled()
  fireEvent.click(screen.getByTestId('cloud-work-search-clear'))
  expect(rows()[0]).toBe('macOS-Device-0')
})

it('reveals the requested registration once, after its account and page are ready', async () => {
  const records = Array.from(
    { length: 8 },
    (_, id): DeviceInfo => ({
      id,
      name: 'Device ' + id,
      device_id: 'app-' + id,
      device_type: 'app',
      runtime_instance_id: 'runtime-' + id,
      execution_target_id: 'target-' + id,
      bind_shell: 'claudecode',
      is_default: false,
      status: id === 7 ? 'offline' : 'online',
    })
  )
  const local: DeviceInfo = {
    ...records[7],
    device_type: 'local',
    device_id: 'native',
    execution_target_id: null,
  }
  type ConnectionStatus = 'connected' | 'expired' | 'error'
  function AccountList({ status }: { status: ConnectionStatus }) {
    const cloud = useOptionalCloudConnection()
    return (
      <CloudConnectionContext.Provider value={{ ...cloud, status, serviceKey: 'owner' }}>
        <div data-testid="desktop-sidebar-account">
          <SidebarDevicePopover
            devices={[local, records[0], records[1]]}
            inMenu
            count={2}
            cloudWorkStatus={{
              availability: 'unavailable',
              checks: { devices: 'available', teams: 'unavailable', runtimeWork: 'available' },
              deviceInventory: 'available',
              error: 'Teams could not be loaded',
              updatedAt: null,
            }}
            onAddDevice={() => {}}
            onOpenCloudWork={() => {}}
            renderEntry={() => null}
          />
        </div>
      </CloudConnectionContext.Provider>
    )
  }
  const view = (
    scope: string,
    registrations?: DeviceInfo[] | null,
    status: ConnectionStatus = 'connected'
  ) => (
    <>
      <AccountList status={status} />
      <CloudWorkDevices
        navigationScope={scope}
        registrations={registrations ?? undefined}
        cloud={[]}
        deviceStatus="ready"
        computerStatus={registrations === null ? 'error' : registrations ? 'ready' : 'loading'}
        onComputerChanged={async () => {}}
        onDeviceChanged={async () => {}}
      />
    </>
  )
  requestCloudDevice('owner', local)
  const { rerender } = render(view('other', records))
  expect(screen.queryByTestId('cloud-work-select-target-7')).toBeNull()
  fireEvent.click(screen.getByTestId('sidebar-devices-button'))
  const devices = await screen.findAllByTestId('sidebar-device-details')
  expect(devices.every(button => !button.hasAttribute('aria-current'))).toBe(true)
  rerender(view('owner', null))
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(view('owner'))
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(view('owner', records))
  expect(screen.getByTestId('cloud-work-select-target-7')).toHaveAttribute('aria-pressed', 'true')
  expect(devices[0]).toHaveAttribute('aria-current', 'true')
  for (const status of ['expired', 'error'] as const) {
    rerender(view('owner', records, status))
    fireEvent.click(devices[1])
    expect(screen.getByTestId('cloud-work-select-target-7')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('sidebar-devices-popover')).toBeVisible()
  }
  rerender(view('owner', records))
  fireEvent.click(devices[1])
  expect(screen.getByTestId('cloud-work-select-target-0')).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByTestId('cloud-work-select-target-1'))
  rerender(view('owner', records.slice()))
  expect(screen.getByTestId('cloud-work-select-target-1')).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByTestId('sidebar-devices-button'))
  expect((await screen.findAllByTestId('sidebar-device-details'))[2]).toHaveAttribute(
    'aria-current',
    'true'
  )
})

function device(device_type: DeviceInfo['device_type'], id: number): DeviceInfo {
  return {
    id,
    name: 'Machine ' + id,
    device_type,
    device_id: device_type + '-' + id,
    runtime_instance_id: 'runtime-' + id,
    status: 'offline',
    is_default: false,
    bind_shell: 'claudecode',
  }
}

it('reveals known devices immediately and preserves selection when computer registrations arrive', () => {
  const hosts = Array.from({ length: 5 }, (_, i) => device('cloud', i))
  const remote = device('remote', 6)
  const view = (registrations?: DeviceInfo[], cloud = [...hosts, remote]) => (
    <CloudWorkDevices
      navigationScope="offsets"
      currentInstance="runtime-5"
      cloud={cloud}
      registrations={registrations}
      deviceStatus="ready"
      computerStatus={registrations ? 'ready' : 'loading'}
      onComputerChanged={async () => {}}
      onDeviceChanged={async () => {}}
    />
  )
  requestCloudDevice('offsets', hosts[4])
  const first = render(view())
  expect(screen.getByTestId('cloud-work-select-cloud-4')).toHaveAttribute('aria-pressed', 'true')
  first.unmount()
  requestCloudDevice('offsets', remote)
  const { rerender } = render(view())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByTestId('cloud-work-select-remote-6')).toHaveAttribute('aria-pressed', 'true')
  const local = [device('local', 5)]
  rerender(view(local))
  expect(screen.getByTestId('cloud-work-select-remote-6')).toHaveAttribute('aria-pressed', 'true')
  const replacement = device('remote', 7)
  rerender(view(local, [...hosts, replacement]))
  expect(screen.getByTestId('cloud-work-select-remote-7')).toHaveAttribute('aria-pressed', 'true')
  rerender(view([], [...hosts, remote, replacement]))
  expect(screen.getByTestId('cloud-work-select-remote-7')).toHaveAttribute('aria-pressed', 'true')
})

it.each(['sidebar', 'assistant'])(
  'keeps the %s target across a failed registration retry until the user changes pages',
  origin => {
    const hosts = Array.from({ length: 5 }, (_, i) => device('cloud', i))
    const remote = device('remote', 6)
    const cloud = [...hosts, remote]
    const local = [device('local', 5)]
    const view = (registrations?: DeviceInfo[]) => (
      <CloudWorkDevices
        navigationScope={origin}
        currentInstance="runtime-5"
        cloud={cloud}
        registrations={registrations}
        deviceStatus="ready"
        computerStatus={registrations ? 'ready' : 'error'}
        onComputerChanged={async () => {}}
        onDeviceChanged={async () => {}}
        renderAssistant={locate => (
          <button
            type="button"
            data-testid="stand-in-device-locate"
            onClick={locate(remote.device_id)}
          >
            Locate
          </button>
        )}
      />
    )
    if (origin === 'sidebar') requestCloudDevice(origin, remote)
    const { rerender } = render(view())
    if (origin === 'assistant') fireEvent.click(screen.getByTestId('stand-in-device-locate'))
    expect(screen.getByTestId('cloud-work-select-remote-6')).toHaveAttribute('aria-pressed', 'true')
    rerender(view(local))
    expect(screen.getByTestId('cloud-work-select-remote-6')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByTestId('cloud-work-devices-previous'))
    rerender(view(local.slice()))
    expect(screen.getByTestId('cloud-work-select-cloud-0')).toHaveAttribute('aria-pressed', 'true')
  }
)

it('retains a device request across a failed inventory load, but reports a successful miss and respects a manual selection', () => {
  const target = device('remote', 7)
  const scope = 'inventory-retry'
  const view = (failed: boolean, cloud: DeviceInfo[] = []) => (
    <CloudWorkDevices
      navigationScope={scope}
      cloud={cloud}
      registrations={[]}
      deviceStatus={failed ? 'error' : 'ready'}
      computerStatus="ready"
      onComputerChanged={async () => {}}
      onDeviceChanged={async () => {}}
    />
  )
  requestCloudDevice(scope, target)
  const first = render(view(true))
  expect(screen.queryByRole('alert')).toBeNull()
  first.rerender(view(false, [target]))
  expect(screen.getByTestId('cloud-work-select-remote-7')).toHaveAttribute('aria-pressed', 'true')
  first.unmount()
  requestCloudDevice(scope, target)
  const empty = render(view(false))
  expect(screen.getByRole('alert')).toBeVisible()
  empty.unmount()
  const other: DeviceInfo = { ...device('remote', 1), status: 'online' }
  requestCloudDevice(scope, target)
  const manual = render(view(true, [other]))
  fireEvent.click(screen.getByTestId('cloud-work-select-remote-1'))
  manual.rerender(view(false, [other, target]))
  expect(screen.getByTestId('cloud-work-select-remote-1')).toHaveAttribute('aria-pressed', 'true')
})

it('cancels a stalled metrics read when the device leaves the results', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const second = Promise.withResolvers<AbortSignal>()
  const calls: string[] = []
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => {
    calls.push(url)
    if (!signal || !/\/cloud-devices\/cloud-[12]\/metrics$/.test(url)) {
      started.reject(new Error('Expected cancellable cloud metrics'))
      return Promise.reject(new Error('Unexpected request'))
    }
    const request = url.endsWith('/cloud-1/metrics') ? started : second
    request.resolve(signal)
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  try {
    render(
      <CloudWorkDevices
        cloud={[1, 2].map(
          (id): DeviceInfo => ({
            id,
            name: 'Dev',
            device_type: 'cloud',
            device_id: 'cloud-' + id,
            status: 'online',
            is_default: false,
            bind_shell: 'claudecode',
          })
        )}
        deviceStatus="ready"
        computerStatus="ready"
        onComputerChanged={async () => {}}
        onDeviceChanged={async () => {}}
      />
    )
    const signal = await started.promise
    expect(signal.aborted).toBe(false)
    expect(calls).toHaveLength(1)
    fireEvent.click(screen.getByTestId('cloud-work-select-cloud-2'))
    const nextSignal = await second.promise
    expect(signal.aborted).toBe(true)
    expect(nextSignal.aborted).toBe(false)
    expect(calls).toHaveLength(2)
    fireEvent.change(screen.getByTestId('cloud-work-device-search'), {
      target: { value: 'missing' },
    })
    expect(screen.getByTestId('cloud-work-devices-empty')).toBeVisible()
    expect(nextSignal.aborted).toBe(true)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps a pending terminal start scoped to its device while switching details', async () => {
  const pending = Promise.withResolvers<Response>()
  const fetch = vi.fn(() => pending.promise)
  vi.stubGlobal('fetch', fetch)
  try {
    render(
      <CloudWorkDevices
        cloud={[1, 2].map(
          (id): DeviceInfo => ({
            id,
            name: 'Runner ' + id,
            device_type: 'remote',
            device_id: 'runner-' + id,
            status: 'online',
            is_default: false,
            bind_shell: 'claudecode',
          })
        )}
        deviceStatus="ready"
        computerStatus="ready"
        onComputerChanged={async () => {}}
        onDeviceChanged={async () => {}}
      />
    )
    const terminal = (id: number) => screen.getByTestId('connection-terminal-button-runner-' + id)
    fireEvent.click(terminal(1))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('cloud-work-select-runner-2'))
    expect(terminal(2)).toBeEnabled()
    fireEvent.click(screen.getByTestId('cloud-work-select-runner-1'))
    expect(terminal(1)).toBeDisabled()
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
