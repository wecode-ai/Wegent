import '@/i18n'
import type { CloudDeviceMetricsResponse, DeviceInfo } from '@/types/devices'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { Cloud } from 'lucide-react'
import { expect, test, vi } from 'vitest'
import { useProjectDeviceVisibility } from '@/features/cloud-devices/useProjectDeviceVisibility'
import * as persistence from '@/desktop/localStoragePersistence'
import { DeviceSection } from './DeviceSection'

const cloud = vi.hoisted(() => ({
  connection: {
    isConnected: true,
    user: { id: 1 },
    apiBaseUrl: 'https://cloud.example.test',
    serviceKey: 'account-1',
    token: 'test-token',
  },
}))
const getMetrics = vi.hoisted(() => vi.fn())

vi.mock('@/features/cloud-connection/useCloudConnection', () => ({
  useOptionalCloudConnection: () => cloud.connection,
}))
vi.mock('@/components/settings/settings-cloud-api', () => ({
  createSettingsDeviceApi: () => ({ getMetrics }),
}))

test('keeps readings during inventory updates, refreshes after reconnect, and isolates cloud scopes', async () => {
  const device: DeviceInfo = {
    id: 1,
    device_id: 'cloud-device',
    name: 'Cloud device',
    device_type: 'cloud',
    status: 'online',
    is_default: false,
    bind_shell: 'claudecode',
  }
  const nextMetrics = Promise.withResolvers<CloudDeviceMetricsResponse>()
  getMetrics
    .mockResolvedValueOnce({ cpu_usage: 24, memory_usage: 36, disk_usage: 67 })
    .mockResolvedValueOnce({ cpu_usage: 30, memory_usage: 36, disk_usage: 67 })
    .mockReturnValueOnce(nextMetrics.promise)
  const deviceSection = (entry: DeviceInfo) => (
    <DeviceSection title="Devices" devices={[entry]} icon={Cloud} onChanged={vi.fn()} />
  )
  const view = render(deviceSection(device))
  const cpu = screen.getByTestId('connection-device-metric-cpu-cloud-device')
  await waitFor(() => expect(cpu).toHaveTextContent('24%'))

  const updatedDevice = { ...device, slot_used: 1 }
  await act(async () => view.rerender(deviceSection(updatedDevice)))
  expect(cpu).toHaveTextContent('24%')
  expect(getMetrics).toHaveBeenCalledOnce()

  view.rerender(deviceSection({ ...updatedDevice, status: 'offline' }))
  expect(cpu).toHaveTextContent('-')
  view.rerender(deviceSection(updatedDevice))
  await waitFor(() => expect(cpu).toHaveTextContent('30%'))

  cloud.connection = { ...cloud.connection, serviceKey: 'account-2' }
  view.rerender(deviceSection(updatedDevice))
  expect(cpu).toHaveTextContent('-')
  await act(async () => nextMetrics.resolve({ cpu_usage: 42, memory_usage: 35, disk_usage: 67 }))
  expect(cpu).toHaveTextContent('42%')
})

test('preserves committed visibility across subscribers and writes when the browser mirror stays stale', async () => {
  const commit = vi.spyOn(persistence, 'commitLocalStorageValue').mockResolvedValue(undefined)
  try {
    const first = renderHook(useProjectDeviceVisibility)
    const second = renderHook(useProjectDeviceVisibility)
    await act(() => first.result.current.setVisible('device-a', false))
    expect(second.result.current.hidden.has('device-a')).toBe(true)
    cloud.connection.user = { id: 2 }
    second.rerender()
    expect(second.result.current.hidden.size).toBe(0)
    cloud.connection.user = { id: 1 }
    second.rerender()
    expect(second.result.current.hidden.has('device-a')).toBe(true)
    await act(() => second.result.current.setVisible('device-b', false))
    expect(first.result.current.hidden).toEqual(new Set(['device-a', 'device-b']))
    expect(JSON.parse(commit.mock.calls.at(-1)![1])).toEqual(['device-a', 'device-b'])
  } finally {
    cloud.connection.user = { id: 1 }
    commit.mockRestore()
  }
})
