import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'

export function useUnifiedWorkspace() {
  return isElectronRuntime() && getDesktopWindowLabel() === 'main'
}
