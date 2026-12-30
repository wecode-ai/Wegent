import { isRemoteDevice } from '@/lib/device-capabilities'
import type { DeviceInfo } from '@/types/api'
import { joinDevicePath, normalizeDevicePath } from '@/lib/device-workspace-path'

export function usesDockerProjectStorage(device: DeviceInfo | null): boolean {
  if (!device || !isRemoteDevice(device)) return false
  const provider = device.remote_config?.provider
  return !provider || provider === 'docker'
}

// The device image provisions this directory in the data volume at startup.
export function dockerProjectsDirectory(home: string): string {
  return joinDevicePath(home, '.wegent', 'workspace', 'projects')
}

// Check the generated Docker command's named volumes. Custom mounts are unknown.
export function inDockerProjectVolume(home: string, path: string): boolean {
  try {
    if (path.includes('\\') && !home.includes('\\')) return false
    const target = normalizeDevicePath(path)
    const root = normalizeDevicePath(home).replace(/\/$/, '')
    return ['/.wegent', '/.wecode/wegent-executor'].some(suffix => {
      const volume = root + suffix
      return target === volume || target.startsWith(volume + '/')
    })
  } catch {
    return false
  }
}
