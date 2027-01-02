import { invokeDesktopHost } from '@/api/dsh/desktopHost'

export interface ComputerUseStatus {
  isWindows?: boolean
  macPermissionMode?: 'unsupported' | 'accessibility' | 'device-control' | 'app-protection'
  accessRevision?: number
  pendingApp?: {
    requestId: string
    name: string
    executable?: string
    identifier?: string
    tool: string
    canRemember: boolean
    canAllowSession?: boolean
    step?: { index: number; total: number; tool: string; windowId: number }
    risk?: 'send' | 'delete' | 'payment' | 'unverified'
  }
  supported: boolean
  requiresPermissions: boolean
  permissionAppName?: string
  enabled: boolean
  running: boolean
  paused: boolean
  backgroundOnly: boolean
  previewEnabled: boolean
  accessibilityPermissionGranted: boolean
  screenRecordingPermissionGranted: boolean
  currentTool: string | null
  error: string | null
}

export function resolveComputerUseApp(
  requestId: string,
  decision: 'session' | 'once' | 'always' | 'deny'
): Promise<void> {
  return invokeDesktopHost('computerUse.resolveApp', { requestId, decision })
}

export function listComputerUseApps(
  after?: string
): Promise<{ apps: Array<{ id: string; name: string; executable: string }>; next?: string }> {
  return invokeDesktopHost('computerUse.listApps', after === undefined ? {} : { after })
}

export function revokeComputerUseApp(id: string): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.revokeApp', { id })
}

export function getComputerUseStatus(): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.status')
}

export function setComputerUseEnabled(enabled: boolean): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.setEnabled', { enabled })
}

export function setComputerUseBackgroundOnly(enabled: boolean): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.setBackgroundOnly', { enabled })
}

export function setComputerUsePreviewEnabled(enabled: boolean): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.setPreviewEnabled', { enabled })
}

export type PreviewVerification =
  | 'ready'
  | 'foreground-only'
  | 'windows-declared'
  | 'windows-undeclared'

export function verifyComputerUsePreview(): Promise<PreviewVerification> {
  return invokeDesktopHost('computerUse.verifyPreview')
}

export function requestComputerUsePermissions(): Promise<void> {
  return invokeDesktopHost('computerUse.requestPermissions')
}

export function revealComputerUsePermissionApp(): Promise<void> {
  return invokeDesktopHost('computerUse.revealPermissionApp')
}

export function copyComputerUsePermissionAppPath(): Promise<void> {
  return invokeDesktopHost('computerUse.copyPermissionAppPath')
}

export function takeOverComputerUse(): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.takeOver')
}

export function resumeComputerUse(): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.resume')
}

export function openComputerUseAccessibilitySettings(): Promise<void> {
  return invokeDesktopHost('computerUse.openAccessibilitySettings')
}

export function openComputerUseScreenRecordingSettings(): Promise<void> {
  return invokeDesktopHost('computerUse.openScreenRecordingSettings')
}

export function stopComputerUseCurrentAction(): Promise<ComputerUseStatus> {
  return invokeDesktopHost('computerUse.stopCurrentAction')
}
