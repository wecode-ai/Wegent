import type { DeviceInfo, ProjectWithTasks } from '@wegent/chat-core/execution-project'
import type { RuntimeDeviceWorkspace } from '@wegent/chat-core/runtime-task-api-types'
import { isLocalStandaloneDevice } from '@wegent/chat-core/device-selection'

export const PROJECT_MENU_ACTION_BUTTON_CLASS =
  'flex min-h-11 w-full items-center justify-start gap-3 rounded-lg px-3 text-left text-sm font-medium leading-[18px] text-text-secondary hover:bg-muted md:h-8 md:min-h-8'

export function workspacePathSummary(path: string): string {
  const parts = path
    .trim()
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .filter(Boolean)
  if (parts.length <= 2) return path
  return `…/${parts.slice(-2).join('/')}`
}

function extractNetworkHost(value?: string | null): string | null {
  if (!value) return null
  const trimmedValue = value.trim()
  if (!trimmedValue) return null

  const bracketMatch = trimmedValue.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketMatch?.[1]) return bracketMatch[1]

  const colonParts = trimmedValue.split(':')
  if (colonParts.length === 2 && /^\d+$/.test(colonParts[1])) {
    return colonParts[0]
  }

  return trimmedValue
}

function isLoopbackNetworkHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '::1' || normalized.startsWith('127.')
}

function getDisplayableNetworkHost(value?: string | null): string | null {
  const host = extractNetworkHost(value)
  if (!host || isLoopbackNetworkHost(host)) return null
  return host
}

export function getDisplayableIp(value?: string | null): string | null {
  const host = getDisplayableNetworkHost(value)
  if (!host) return null
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return host
  return null
}

export function getProjectDeviceId(project: ProjectWithTasks): string | undefined {
  return project.config?.execution?.deviceId ?? project.config?.device_id
}

export { isLocalStandaloneDevice }

export function isLocalProjectWorkspaceDevice(device: DeviceInfo | undefined): boolean {
  return Boolean(device && isLocalStandaloneDevice(device))
}

export function getProjectMenuDeviceLabel(
  device: DeviceInfo | undefined,
  workspace: RuntimeDeviceWorkspace | null
): string | null {
  if (isLocalProjectWorkspaceDevice(device)) return null

  return (
    getDisplayableIp(device?.runtime_transfer_host) ??
    getDisplayableIp(device?.client_ip) ??
    getDisplayableIp(workspace?.deviceName) ??
    getDisplayableIp(workspace?.deviceId)
  )
}

export function getProjectMenuDeviceName(
  device: DeviceInfo | undefined,
  workspace: RuntimeDeviceWorkspace | null,
  localLabel?: string
): string | null {
  if (isLocalProjectWorkspaceDevice(device)) return localLabel || null
  return getDisplayableNetworkHost(device?.name) ?? getDisplayableNetworkHost(workspace?.deviceName)
}
