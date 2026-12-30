import { createContext, useContext } from 'react'

interface RunnerUi {
  t(key: string, options?: { defaultValue?: string; source?: string }): string
  diagnostics?: {
    createModelLoadingTrace(): string
    logModelLoading(traceId: string, stage: string, details: Record<string, number | boolean>): void
  }
}

export const RunnerUiContext = createContext<RunnerUi>({ t: key => key })
export function useRunnerUi() {
  return useContext(RunnerUiContext)
}
