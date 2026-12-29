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
      pending={false}
      failed={false}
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
  function AccountList() {
    const cloud = useOptionalCloudConnection()
    return (
      <CloudConnectionContext.Provider value={{ ...cloud, serviceKey: 'owner' }}>
        <div data-testid="desktop-sidebar-account">
          <SidebarDevicePopover
            devices={[local, records[0], records[1]]}
            count={2}
            onAddDevice={() => {}}
            onOpenCloudWork={() => {}}
            renderEntry={() => null}
          />
        </div>
      </CloudConnectionContext.Provider>
    )
  }
  const view = (scope: string, registrations?: DeviceInfo[]) => (
    <>
      <AccountList />
      <CloudWorkDevices
        navigationScope={scope}
        registrations={registrations}
        cloud={[]}
        pending={!registrations}
        failed={false}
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
  rerender(view('owner'))
  expect(screen.queryByRole('alert')).toBeNull()
  rerender(view('owner', records))
  expect(screen.getByTestId('cloud-work-select-target-7')).toHaveAttribute('aria-pressed', 'true')
  expect(devices[0]).toHaveAttribute('aria-current', 'true')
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
        pending={false}
        failed={false}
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
        pending={false}
        failed={false}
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
