import { useIsDesktop } from '@/hooks/useIsDesktop'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'

export function useUnifiedWorkspace() {
  const wide = useIsDesktop(768)
  return wide && isElectronRuntime() && getDesktopWindowLabel() === 'main'
}
