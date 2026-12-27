import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { getDefaultModelOptions } from '@/lib/model-ui'
import {
  modelSelectionKey,
  isSelectableSupervisorModel,
  supervisorModelSelection,
} from '@/lib/supervisor-model-selection'
import { supportsRuntimeCapability } from '@/providers'
import type { RuntimeName, UnifiedModel } from '@/types/api'
import { projectDeviceId, type ProjectControlInput } from './projectSource'

export async function controlSupervisor(
  { target, patch }: ServiceRequest,
  read: () => ProjectControlInput,
  verify: () => Promise<void>,
  expiresAt: number
) {
  const { state, services } = read()
  const deviceId = projectDeviceId(state.devices)
  const api = services.runtimeWorkApi
  const binding = patch?.binding as Record<string, unknown> | undefined
  if (!api || !deviceId || !target || !binding || binding.taskId !== target || !patch)
    throw new InvalidServiceInput('Missing local supervisor target')
  const { runtime, threadId, workspacePath, sessionId } = binding
  if (
    (sessionId !== null && typeof sessionId !== 'string') ||
    typeof runtime !== 'string' ||
    !supportsRuntimeCapability(runtime as RuntimeName, 'supportsSupervisor') ||
    (threadId !== null && typeof threadId !== 'string') ||
    typeof workspacePath !== 'string'
  )
    throw new InvalidServiceInput('Unsupported supervisor target')
  const request = {
    address: { taskId: target, deviceId, threadId, workspacePath },
    expectedSupervisorTarget: {
      taskId: target,
      runtime: runtime as RuntimeName,
      threadId,
      workspacePath,
      sessionId,
      expiresAt,
    },
  }
  async function check() {
    await verify()
    const latest = read()
    if (
      latest.services.runtimeWorkApi !== api ||
      projectDeviceId(latest.state.devices) !== deviceId
    )
      throw new InvalidServiceInput('Local supervisor target changed')
  }
  if (patch.runNow === true) {
    await check()
    const response = await api.runRuntimeSupervisorNow(request)
    return { schema: {}, settings: { ...response } }
  }
  const { mode, intervalSeconds, instructions, model } = patch
  if (
    patch.runNow !== false ||
    (mode !== 'suggest' && mode !== 'auto') ||
    typeof intervalSeconds !== 'number' ||
    (instructions !== null && typeof instructions !== 'string') ||
    typeof model !== 'string'
  )
    throw new InvalidServiceInput('Invalid supervisor configuration')
  const { data } = await services.modelApi.listModels({ deviceId, waitForCatalogs: true })
  const selected = supervisorModel(data, model)
  if (!selected) throw new InvalidServiceInput('Select one available supervisor model')
  const modelSelection = supervisorModelSelection(selected, getDefaultModelOptions(selected))
  await check()
  const response = await api.setRuntimeSupervisor({
    ...request,
    mode,
    intervalSeconds,
    instructions: instructions ?? '',
    modelSelection,
  })
  return { schema: {}, settings: { ...response } }
}

// Hybrid services retain each merged snapshot until either catalog changes.
const selections = new WeakMap<UnifiedModel[], Map<string, UnifiedModel | null>>()
function supervisorModel(models: UnifiedModel[], key: string) {
  let index = selections.get(models)
  if (!index) {
    index = new Map()
    for (const item of models) {
      if (!isSelectableSupervisorModel(item)) continue
      for (const name of new Set([item.name, modelSelectionKey(item)])) {
        index.set(name, index.has(name) ? null : item)
      }
    }
    selections.set(models, index)
  }
  return index.get(key)
}
