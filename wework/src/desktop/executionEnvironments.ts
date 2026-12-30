import type { TFunction } from 'i18next'

export type ExecutionEnvironmentState =
  | 'idle'
  | 'downloading'
  | 'installed'
  | 'notInstalled'
  | 'error'

export interface ExecutionEnvironmentStatus {
  id: 'node' | 'python'
  managed: boolean
  autoInstall: boolean
  state: ExecutionEnvironmentState
  version: string | null
  downloadedBytes: number
  totalBytes: number
  installedBytes: number
  path: string | null
  error: string | null
  errorCode?: 'python_runtime_login_required' | 'python_runtime_download_timeout'
  source?: 'electron' | 'configured' | 'system' | 'managed'
  configuredPath?: string | null
  restartRequired?: boolean
  phase?: 'download' | 'install' | 'verify' | null
  temporaryPythonVersion?: string
}

export function pythonPreparationError(status: ExecutionEnvironmentStatus, t: TFunction) {
  if (status.errorCode === 'python_runtime_login_required')
    return t('workbench.plugin_python_login_required')
  if (status.state !== 'error') return null
  if (status.errorCode === 'python_runtime_download_timeout')
    return t('workbench.plugin_python_download_timeout')
  if (status.phase === 'verify') return t('workbench.plugin_python_launcher_unavailable')
  if (status.phase === 'install') return t('workbench.plugin_python_install_failed')
  if (status.phase === 'download') return t('workbench.plugin_python_bootstrap_failed')
  return t('workbench.plugin_python_preparation_failed')
}

export function listExecutionEnvironments() {
  return window.weworkElectronExecutionEnvironments?.list() ?? Promise.resolve([])
}

export function chooseNodeExecutable() {
  return (
    window.weworkElectronExecutionEnvironments?.chooseNodeExecutable() ??
    Promise.reject(new Error('Node.js selection is unavailable outside Electron'))
  )
}

export function ensurePython() {
  return (
    window.weworkElectronExecutionEnvironments?.ensurePython() ??
    Promise.reject(new Error('Managed Python is unavailable outside Electron'))
  )
}

export function useBuiltinNode() {
  return (
    window.weworkElectronExecutionEnvironments?.useBuiltinNode() ??
    Promise.reject(new Error('Node.js configuration is unavailable outside Electron'))
  )
}

declare global {
  interface Window {
    weworkElectronExecutionEnvironments?: {
      list(): Promise<ExecutionEnvironmentStatus[]>
      ensurePython(): Promise<ExecutionEnvironmentStatus>
      chooseNodeExecutable(): Promise<{ path: string; version: string } | null>
      useBuiltinNode(): Promise<void>
    }
  }
}
