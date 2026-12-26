// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

/**
 * Device Context Provider
 *
 * Manages local device state and real-time updates via WebSocket.
 * Provides device list and selection functionality for chat input.
 *
 * Devices are stored as Device CRD in the backend kinds table.
 * Online status is managed via Redis with heartbeat mechanism.
 */

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  ReactNode,
} from 'react'
import { useSocket } from './SocketContext'
import { isOpenClawDevice } from '@/features/devices/utils/device-status'
import { deviceApis, DeviceInfo } from '@/apis/devices'
import {
  DeviceOnlinePayload,
  DeviceOfflinePayload,
  DeviceStatusPayload,
  DeviceSlotUpdatePayload,
  DeviceUpgradeStatusPayload,
  ServerEvents,
} from '@/types/socket'

/** Device upgrade state */
export interface DeviceUpgradeState {
  status: string
  message: string
  progress?: number
}

function deviceInventory(devices: DeviceInfo[]) {
  const indices = new Map<string, number>()
  const registeredIds = new Set<string>()
  let onlineCount = 0
  let ordinaryOnlineCount = 0
  devices.forEach((device, index) => {
    indices.set(device.device_id, index)
    if (device.registered_device_id) registeredIds.add(device.registered_device_id)
    if (device.status === 'offline') return
    onlineCount++
    if (!isOpenClawDevice(device)) ordinaryOnlineCount++
  })
  return {
    devices,
    overviewDevices: devices,
    indices,
    registeredIds,
    onlineCount,
    ordinaryOnlineCount,
  }
}

function patchDevice(
  inventory: ReturnType<typeof deviceInventory>,
  id: string,
  patch: Partial<Pick<DeviceInfo, 'name' | 'status' | 'slot_used' | 'slot_max' | 'running_tasks'>>
) {
  const index = inventory.indices.get(id)
  if (index === undefined) return inventory
  const current = inventory.devices[index]
  const next = { ...current, ...patch }
  const delta = Number(next.status !== 'offline') - Number(current.status !== 'offline')
  const devices = inventory.devices.slice()
  devices[index] = next
  return {
    ...inventory,
    devices,
    // Keep the overview stable across slot and running-task events.
    overviewDevices:
      next.status === current.status && next.name === current.name
        ? inventory.overviewDevices
        : devices,
    onlineCount: inventory.onlineCount + delta,
    ordinaryOnlineCount: inventory.ordinaryOnlineCount + (isOpenClawDevice(current) ? 0 : delta),
  }
}

export type DeviceOverviewRow = Pick<
  DeviceInfo,
  'id' | 'device_id' | 'name' | 'status' | 'bind_shell'
>

interface DeviceContextType {
  overviewDevices: DeviceOverviewRow[]
  onlineCount: number
  ordinaryOnlineCount: number
  /** List of Wegent execution devices, including Wework and offline devices */
  devices: DeviceInfo[]
  /** Currently selected device ID (null = cloud executor) */
  selectedDeviceId: string | null
  /** Set selected device ID */
  setSelectedDeviceId: (id: string | null) => void
  /** Set a device as the default executor */
  setDefaultDevice: (deviceId: string) => Promise<void>
  /** Delete a device registration */
  deleteDevice: (recordId: number) => Promise<void>
  /** Refresh device list from server */
  refreshDevices: () => Promise<void>
  /** Loading state */
  isLoading: boolean
  /** Error message if any */
  error: string | null
  /** Map of device IDs to their upgrade states */
  upgradingDevices: Record<string, DeviceUpgradeState>
  /** Check if a device is currently upgrading */
  isDeviceUpgrading: (deviceId: string) => boolean
  /** Get upgrade status for a device */
  getUpgradeStatus: (deviceId: string) => DeviceUpgradeState | undefined
}

const DeviceContext = createContext<DeviceContextType | null>(null)

interface DeviceProviderProps {
  children: ReactNode
}

export function DeviceProvider({ children }: DeviceProviderProps) {
  const [inventory, setInventory] = useState(() => deviceInventory([]))
  const { devices, indices, registeredIds, onlineCount, ordinaryOnlineCount } = inventory
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [upgradingDevices, setUpgradingDevices] = useState<Record<string, DeviceUpgradeState>>({})
  const { socket, isConnected } = useSocket()

  /**
   * Check if a device is currently upgrading.
   *
   * @param deviceId - Device unique identifier
   * @returns True if the device is upgrading
   */
  const isDeviceUpgrading = useCallback(
    (deviceId: string): boolean => {
      return !!upgradingDevices[deviceId]
    },
    [upgradingDevices]
  )

  /**
   * Get upgrade status for a device.
   *
   * @param deviceId - Device unique identifier
   * @returns Upgrade state or undefined if not upgrading
   */
  const getUpgradeStatus = useCallback(
    (deviceId: string): DeviceUpgradeState | undefined => {
      return upgradingDevices[deviceId]
    },
    [upgradingDevices]
  )

  // Fetch all Wegent execution devices (including Wework and offline devices)
  const refreshDevices = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    try {
      const response = await deviceApis.getAllDevices()
      setInventory(
        deviceInventory(
          (response.items || []).map(device =>
            device.execution_target_id
              ? {
                  ...device,
                  registered_device_id: device.device_id,
                  device_id: device.execution_target_id || device.device_id,
                }
              : device
          )
        )
      )
    } catch (err) {
      console.error('[DeviceContext] Failed to fetch devices:', err)
      setError('Failed to load devices')
    } finally {
      setIsLoading(false)
    }
  }, [])

  // Set a device as the default executor
  const setDefaultDevice = useCallback(async (deviceId: string) => {
    try {
      await deviceApis.setDefaultDevice(deviceId)
      // Update local state
      setInventory(prev => ({
        ...prev,
        devices: prev.devices.map(d => ({
          ...d,
          is_default: d.device_id === deviceId,
        })),
      }))
    } catch (err) {
      console.error('[DeviceContext] Failed to set default device:', err)
      throw err
    }
  }, [])

  // Delete a device registration
  const deleteDevice = useCallback(async (recordId: number) => {
    try {
      await deviceApis.deleteDevice(recordId)
      // Update local state
      setInventory(prev => deviceInventory(prev.devices.filter(d => d.id !== recordId)))
    } catch (err) {
      console.error('[DeviceContext] Failed to delete device:', err)
      throw err
    }
  }, [])

  // Load devices on mount
  useEffect(() => {
    refreshDevices()
  }, [refreshDevices])

  // Drop stale selections that no longer exist.
  useEffect(() => {
    if (
      !isLoading &&
      selectedDeviceId &&
      !indices.has(selectedDeviceId) &&
      !registeredIds.has(selectedDeviceId)
    ) {
      setSelectedDeviceId(null)
    }
  }, [indices, registeredIds, isLoading, selectedDeviceId])

  // Handle real-time device events via WebSocket
  useEffect(() => {
    if (!socket || !isConnected) return

    function setStatus(id: string, status: DeviceInfo['status'], name?: string) {
      setInventory(prev => patchDevice(prev, id, name == null ? { status } : { status, name }))
    }
    const handleDeviceOnline = (data: DeviceOnlinePayload) => {
      setStatus(data.device_id, data.status as DeviceInfo['status'], data.name)
      void refreshDevices()
    }
    const handleDeviceOffline = (data: DeviceOfflinePayload) => {
      setStatus(data.device_id, 'offline')
    }
    const handleDeviceStatus = (data: DeviceStatusPayload) => {
      setStatus(data.device_id, data.status as DeviceInfo['status'])
    }

    // Device slot usage updated
    const handleDeviceSlotUpdate = (data: DeviceSlotUpdatePayload) => {
      setInventory(prev =>
        patchDevice(prev, data.device_id, {
          slot_used: data.slot_used,
          slot_max: data.slot_max,
          running_tasks: data.running_tasks,
        })
      )
    }

    // Device upgrade status updated
    const handleDeviceUpgradeStatus = (data: DeviceUpgradeStatusPayload) => {
      setUpgradingDevices(prev => ({
        ...prev,
        [data.device_id]: {
          status: data.status,
          message: data.message,
          progress: data.progress,
        },
      }))

      // Clear state on terminal status after a delay
      // Note: We don't refresh devices here on success because the device
      // needs to restart after upgrade. The refresh will happen automatically
      // when the device comes back online via handleDeviceOnline event.
      if (['success', 'error', 'skipped'].includes(data.status)) {
        setTimeout(() => {
          setUpgradingDevices(prev => {
            const next = { ...prev }
            delete next[data.device_id]
            return next
          })
        }, 5000)
      }
    }

    // Subscribe to device events
    socket.on(ServerEvents.DEVICE_ONLINE, handleDeviceOnline)
    socket.on(ServerEvents.DEVICE_OFFLINE, handleDeviceOffline)
    socket.on(ServerEvents.DEVICE_STATUS, handleDeviceStatus)
    socket.on(ServerEvents.DEVICE_SLOT_UPDATE, handleDeviceSlotUpdate)
    socket.on(ServerEvents.DEVICE_UPGRADE_STATUS, handleDeviceUpgradeStatus)

    return () => {
      socket.off(ServerEvents.DEVICE_ONLINE, handleDeviceOnline)
      socket.off(ServerEvents.DEVICE_OFFLINE, handleDeviceOffline)
      socket.off(ServerEvents.DEVICE_STATUS, handleDeviceStatus)
      socket.off(ServerEvents.DEVICE_SLOT_UPDATE, handleDeviceSlotUpdate)
      socket.off(ServerEvents.DEVICE_UPGRADE_STATUS, handleDeviceUpgradeStatus)
    }
  }, [socket, isConnected, refreshDevices])

  const value: DeviceContextType = {
    devices,
    overviewDevices: inventory.overviewDevices,
    onlineCount,
    ordinaryOnlineCount,
    selectedDeviceId,
    setSelectedDeviceId,
    setDefaultDevice,
    deleteDevice,
    refreshDevices,
    isLoading,
    error,
    upgradingDevices,
    isDeviceUpgrading,
    getUpgradeStatus,
  }

  return <DeviceContext.Provider value={value}>{children}</DeviceContext.Provider>
}

/**
 * Hook to use device context.
 * Must be used within a DeviceProvider.
 */
export function useDevices() {
  const context = useContext(DeviceContext)
  if (!context) {
    throw new Error('useDevices must be used within a DeviceProvider')
  }
  return context
}
