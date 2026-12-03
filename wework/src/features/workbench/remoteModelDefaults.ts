import { findModelForSelection } from '@wegent/chat-core/runtime-model-selection'
import type {
  DeviceInfo,
  ModelSelectionConfig,
  RecentRuntimeModel,
  UnifiedModel,
  User,
} from '@/types/api'
import type { createUserApi } from '@/api/users'
import { isCloudDevice, isRemoteDevice } from '@/lib/device-capabilities'
import { getDefaultModelOptions, isCodexOfficialModel, isModelPickerDefault } from '@/lib/model-ui'
import { modelSelectionIdentityOptions } from './runtimeModelSelection'

export function usesRemoteModelDefaults(device?: DeviceInfo | null): boolean {
  return Boolean(device && (isRemoteDevice(device) || isCloudDevice(device)))
}

export function isRemoteModelCandidate(model: UnifiedModel): boolean {
  return model.isActive !== false && !model.compatibilityDisabled && !isCodexOfficialModel(model)
}

export function companyDefaultModel(models: UnifiedModel[]): UnifiedModel | null {
  const managed = models.filter(
    model => isRemoteModelCandidate(model) && model.type === 'public' && !model.resourceUserId
  )
  return managed.find(isModelPickerDefault) ?? managed[0] ?? null
}

export function remoteDefaultModel(
  models: UnifiedModel[],
  recent: ModelSelectionConfig | null | undefined
): UnifiedModel | null {
  const previous = findModelForSelection(models, recent)
  return previous && isRemoteModelCandidate(previous) ? previous : companyDefaultModel(models)
}

export function remoteDefaultModelSelection(
  models: UnifiedModel[],
  recent: ModelSelectionConfig | null | undefined
): ModelSelectionConfig | null {
  const model = remoteDefaultModel(models, recent)
  return model
    ? {
        modelName: model.name,
        modelType: model.type,
        options: { ...getDefaultModelOptions(model), ...modelSelectionIdentityOptions(model) },
      }
    : null
}

export function createRecentRuntimeModelSource(
  initial: RecentRuntimeModel | null | undefined,
  api: Pick<ReturnType<typeof createUserApi>, 'getCurrentUser' | 'updateCurrentUser'>
) {
  let recent = initial ?? null
  let read: Promise<void> | undefined
  let writes = Promise.resolve()
  const listeners = new Set<() => void>()
  const publish = (next: RecentRuntimeModel | null | undefined) => {
    if (!next || (recent && recent.usedAt >= next.usedAt)) return false
    recent = next
    listeners.forEach(listener => listener())
    return true
  }
  const source = {
    getSnapshot: () => recent,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1)
        queueMicrotask(() => {
          if (listeners.size) void source.refresh()
        })
      return () => void listeners.delete(listener)
    },
    refresh() {
      read ??= api
        .getCurrentUser()
        .then(user => {
          publish(user.preferences?.wework_recent_non_codex_model)
        })
        .catch(() => undefined)
        .finally(() => {
          read = undefined
        })
      return read
    },
    record(model: UnifiedModel, usedAt: number) {
      if (isCodexOfficialModel(model)) return
      const modelUse = {
        modelName: model.name,
        modelType: model.type,
        options: modelSelectionIdentityOptions(model),
        usedAt,
      }
      if (!publish(modelUse)) return
      writes = writes
        .then(async () => {
          const user = await api.updateCurrentUser({
            preferences: { wework_recent_non_codex_model: modelUse },
          })
          publish(user.preferences?.wework_recent_non_codex_model)
        })
        .catch(error => {
          console.warn('[Wework] Could not save the last used model', error)
        })
    },
  }
  return source
}

export type RecentRuntimeModelSource = ReturnType<typeof createRecentRuntimeModelSource>
const accountSources = new WeakMap<User, RecentRuntimeModelSource>()

export function recentRuntimeModelForAccount(
  user?: User | null,
  api?: Parameters<typeof createRecentRuntimeModelSource>[1]
) {
  if (!user) return undefined
  const existing = accountSources.get(user)
  if (existing || !api) return existing
  const source = createRecentRuntimeModelSource(
    user.preferences?.wework_recent_non_codex_model,
    api
  )
  accountSources.set(user, source)
  return source
}
