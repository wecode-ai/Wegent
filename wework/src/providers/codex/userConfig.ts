import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import { createConfigClient } from './configClient'
export { isCodexConfigConflict } from './configClient'

export const { readCodexConfig, writeCodexConfigValue } = createConfigClient(
  (method, params) => requestLocalExecutor(method, params),
  () => ensureLocalExecutorStarted()
)
