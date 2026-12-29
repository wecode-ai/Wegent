import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'

type CurrentWindowCapability =
  | 'window.minimize'
  | 'window.toggleMaximize'
  | 'window.close'
  | 'window.getState'

/** Runs a window command against the window this renderer lives in, not the main window. */
export function invokeCurrentWindow<Result>(capability: CurrentWindowCapability): Promise<Result> {
  return invokeDesktopHost<Result>(capability, { windowLabel: getDesktopWindowLabel() })
}
