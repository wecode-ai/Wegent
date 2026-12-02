import '@/i18n'
import type { CloudDeviceMetricsResponse, DeviceInfo } from '@/types/devices'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Cloud } from 'lucide-react'
import { beforeEach, expect, test, vi } from 'vitest'
import { DeviceSection } from './DeviceSection'

const cloud = vi.hoisted(() => ({
  connection: {
    isConnected: true,
    apiBaseUrl: 'https://cloud.example.test',
    serviceKey: 'account-1',
    token: 'test-token',
  },
}))
const getMetrics = vi.hoisted(() => vi.fn())
const deleteCloudDevice = vi.hoisted(() => vi.fn())
const deleteDevice = vi.hoisted(() => vi.fn())

vi.mock('@/features/cloud-connection/useCloudConnection', () => ({
  useOptionalCloudConnection: () => cloud.connection,
}))
vi.mock('@/components/settings/settings-cloud-api', () => ({
  createSettingsDeviceApi: () => ({ deleteCloudDevice, deleteDevice, getMetrics }),
}))

function cloudDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    id: 1,
    device_id: 'cloud-device',
    name: 'Cloud device',
    device_type: 'cloud',
    status: 'offline',
    is_default: false,
    bind_shell: 'claudecode',
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  getMetrics.mockResolvedValue({ cpu_usage: null, memory_usage: null, disk_usage: null })
})

async function deleteFromCard(deviceId: string) {
  fireEvent.keyDown(screen.getByTestId(`connection-more-button-${deviceId}`), {
    key: 'ArrowDown',
  })
  fireEvent.click(await screen.findByTestId(`connection-delete-menu-item-${deviceId}`))
  fireEvent.click(await screen.findByTestId('confirm-delete-device-button'))
}

test('releases provider-backed cloud devices through the cloud API', async () => {
  deleteCloudDevice.mockResolvedValue({ message: 'deleted' })
  const onChanged = vi.fn()
  render(
    <DeviceSection
      title="Devices"
      devices={[cloudDevice({ cloud_config: { sandboxId: 'sandbox-1' } })]}
      icon={Cloud}
      onChanged={onChanged}
    />
  )

  await deleteFromCard('cloud-device')

  await waitFor(() => expect(deleteCloudDevice).toHaveBeenCalledWith('cloud-device'))
  expect(deleteDevice).not.toHaveBeenCalled()
  expect(onChanged).toHaveBeenCalledOnce()
})

test('removes a bare cloud registration and keeps its failure visible', async () => {
  deleteDevice.mockRejectedValue(new Error('registration removal failed'))
  const onChanged = vi.fn()
  render(
    <DeviceSection title="Devices" devices={[cloudDevice()]} icon={Cloud} onChanged={onChanged} />
  )

  await deleteFromCard('cloud-device')

  await waitFor(() => expect(deleteDevice).toHaveBeenCalledWith('cloud-device'))
  expect(deleteCloudDevice).not.toHaveBeenCalled()
  expect(await screen.findByRole('alert')).toHaveTextContent(/删除设备失败|Failed to delete/)
  expect(onChanged).not.toHaveBeenCalled()
})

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
