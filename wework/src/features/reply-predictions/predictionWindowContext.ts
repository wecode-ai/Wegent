import { createContext } from 'react'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'

export interface PredictionWindow {
  api: WorkbenchServices['replyPredictionApi']
  store: RuntimeTaskLifecycleStore
}
export const PredictionWindowContext = createContext<PredictionWindow | null>(null)
