import {
  registerWorkbenchDebugSnapshotProvider,
  unregisterWorkbenchDebugSnapshotProvider,
  type updateWorkbenchDebugSnapshot,
} from '@/lib/debugPanel'

export type WorkbenchDiagnosticInput = Parameters<typeof updateWorkbenchDebugSnapshot>[0]

/** Expose committed workbench diagnostic frames on demand without background timers. */
export function createWorkbenchDebugPublisher() {
  let frame: WorkbenchDiagnosticInput | null = null
  const provideSnapshot = () => frame
  const suspend = () => {
    frame = null
    unregisterWorkbenchDebugSnapshotProvider(provideSnapshot)
  }
  return {
    update(next: WorkbenchDiagnosticInput | null) {
      frame = next
      if (!next) return suspend()
      registerWorkbenchDebugSnapshotProvider(provideSnapshot)
    },
    suspend,
  }
}
