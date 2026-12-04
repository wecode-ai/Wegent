import { join } from 'node:path'
import type { ComponentDownloadProgress } from '../host/app-update-progress.js'
import {
  ComponentUpdateManager,
  type ComponentCacheUsage,
  type ComponentPaths,
  type ComponentUpdateManagerOptions,
} from './component-update-manager.js'

export interface DesktopComponentUpdateController {
  confirmStartup(): Promise<void>
  rollbackStartup(): Promise<boolean>
  componentCacheUsage(): Promise<ComponentCacheUsage>
  pruneCache(): Promise<ComponentCacheUsage>
  stageUpdateForApp(
    appVersion: string,
    channel: string,
    onProgress?: (progress: ComponentDownloadProgress) => void
  ): Promise<boolean>
}

interface PrepareDesktopComponentsOptions {
  isPackaged: boolean
  managerOptions: ComponentUpdateManagerOptions
  createManager?: (
    options: ComponentUpdateManagerOptions
  ) => ComponentUpdateManager & DesktopComponentUpdateController
}

export interface PreparedDesktopComponents {
  manager: DesktopComponentUpdateController | null
  paths: ComponentPaths | null
}

export function bundledComponentDirectory(
  environment: NodeJS.ProcessEnv,
  userDataDirectory: string
): string {
  return (
    environment.WEWORK_BUNDLED_COMPONENT_DIRECTORY?.trim() ||
    join(
      environment.WEWORK_COMPONENT_DATA_DIRECTORY?.trim() || userDataDirectory,
      'managed-components'
    )
  )
}

export function bundledPluginsCacheDirectory(userDataDirectory: string): string {
  return join(userDataDirectory, 'managed-components', 'packaged', 'bundledPlugins')
}

export async function prepareDesktopComponents(
  options: PrepareDesktopComponentsOptions
): Promise<PreparedDesktopComponents> {
  if (!options.isPackaged) {
    return { manager: null, paths: null }
  }

  const manager =
    options.createManager?.(options.managerOptions) ??
    new ComponentUpdateManager(options.managerOptions)
  return {
    manager,
    paths: await manager.prepareStartup(),
  }
}
