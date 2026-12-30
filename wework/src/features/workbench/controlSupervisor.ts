import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import { getDefaultModelOptions } from '@/lib/model-ui'
import {
  isSelectableSupervisorModel,
  supervisorControlKeys,
  supervisorModelSelection,
} from '@/lib/supervisor-model-selection'
import { supportsRuntimeCapability } from '@/providers'
import type { ModelApi } from '@/api/models'
import type { UnifiedModel } from '@/types/api'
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
    !supportsRuntimeCapability(runtime, 'supportsSupervisor') ||
    (threadId !== null && typeof threadId !== 'string') ||
    typeof workspacePath !== 'string'
  )
    throw new InvalidServiceInput('Unsupported supervisor target')
  const request = {
    address: { taskId: target, deviceId, threadId, workspacePath },
    expectedSupervisorTarget: {
      taskId: target,
      runtime,
      threadId,
      workspacePath,
      sessionId,
      expiresAt,
    },
  }
  async function check(resolved?: string) {
    await verify()
    const latest = read()
    const { devices } = latest.state
    if (latest.services.runtimeWorkApi !== api || projectDeviceId(devices) !== deviceId)
      throw new InvalidServiceInput('Local supervisor target changed')
    if (resolved !== undefined && resolved !== deviceId) {
      const position = getWorkbenchDeviceAliasIndex(devices).get(resolved)
      if (position == null || devices[position]?.device_id !== deviceId)
        throw new InvalidServiceInput('Supervisor device changed')
    }
  }
  if (patch.runNow === true) {
    const response = await api.runRuntimeSupervisorNow(request, check)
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
  const selected = await resolveSupervisorModel(services.modelApi, deviceId, model)
  if (!selected) throw new InvalidServiceInput('Select one available supervisor model')
  const modelSelection = supervisorModelSelection(selected, getDefaultModelOptions(selected))
  if (modelSelection.modelType === 'runtime') await check()
  const response = await api.setRuntimeSupervisor(
    {
      ...request,
      mode,
      intervalSeconds,
      instructions: instructions ?? '',
      modelSelection,
    },
    check
  )
  return { schema: {}, settings: { ...response } }
}

async function resolveSupervisorModel(api: ModelApi, deviceId: string, key: string) {
  // A prefix alone cannot distinguish an identity from a model name.
  if (key.startsWith('["runtime",') || key.startsWith('runtime:')) {
    const local = await api.listModels({ deviceId, waitForCatalogs: 'local' })
    const match = supervisorModel(local.data, key)
    if (match?.type === 'runtime' && supervisorControlKeys(match).has(key)) return match
  }
  const { data } = await api.listModels({ deviceId, waitForCatalogs: 'all' })
  return supervisorModel(data, key)
}

// Hybrid services retain each merged snapshot until either catalog changes.
const selections = new WeakMap<UnifiedModel[], Map<string, UnifiedModel | null>>()
function supervisorModel(models: UnifiedModel[], key: string) {
  let index = selections.get(models)
  if (!index) {
    index = new Map()
    for (const item of models) {
      if (!isSelectableSupervisorModel(item)) continue
      for (const name of supervisorControlKeys(item).add(item.name)) {
        index.set(name, index.has(name) ? null : item)
      }
    }
    selections.set(models, index)
  }
  return index.get(key)
}
