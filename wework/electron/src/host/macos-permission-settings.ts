import { shell } from 'electron'

/** Request from the foreground host that owns the grants, never a driver subprocess. */
export async function requestMacOsPermissions(beforeRequest?: () => void) {
  const { requestMacOSPermissions } = await import('@trycua/cua-driver/electron')
  beforeRequest?.()
  return requestMacOSPermissions()
}

export function openMacOsAccessibilitySettings(): Promise<void> {
  // A previously answered permission prompt may not appear again.
  return shell.openExternal(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
  )
}

export async function openMacOsScreenRecordingSettings(
  stillCurrent?: () => boolean
): Promise<void> {
  const { openMacOSScreenRecordingSettings } = await import('@trycua/cua-driver/electron')
  if (stillCurrent && !stillCurrent()) return
  await openMacOSScreenRecordingSettings()
}
