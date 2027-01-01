import { supportsRuntimeCapability, type ConversationExecutionTool } from '@/providers'
import { getModelUiMetadata, modelSelectionKeyWithinTool } from '@/lib/model-ui'
import { conversationExecutionTool } from '@/features/workbench/runtimeModelSelection'
import type { UnifiedModel } from '@/types/api'

export const MAX_PARALLEL_TASKS = 4
export type ToolIndex = ReadonlyMap<string, ConversationExecutionTool>

// Persist references only. Resolve accounts, runtime options and permissions at send time.
export interface TaskTarget {
  toolId: string
  instance: string
  modelKey: string
  toolLabel: string
  modelLabel: string
}

export function taskTarget(tool: ConversationExecutionTool, model: UnifiedModel): TaskTarget {
  return {
    toolId: tool.id,
    instance: conversationExecutionTool(model)?.id ?? tool.id,
    modelKey: modelSelectionKeyWithinTool(model),
    toolLabel: tool.label,
    modelLabel: getModelUiMetadata(model).modelLabel,
  }
}

export function sameTarget(a: TaskTarget, b: TaskTarget) {
  return a.instance === b.instance && a.modelKey === b.modelKey
}

export function resolveTarget(tools: ToolIndex, target: TaskTarget) {
  const tool = tools.get(target.toolId)
  if (!tool || !supportsRuntimeCapability(tool.runtime, 'supportsParallelLaunch')) return
  const model = tool.selectableModels?.get(target.modelKey)
  if (model && conversationExecutionTool(model)?.id === target.instance) return model
}

function isTarget(value: unknown): value is TaskTarget {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<TaskTarget>
  return [item.instance, item.toolId, item.toolLabel, item.modelKey, item.modelLabel].every(
    field => typeof field === 'string' && field.length > 0
  )
}

export function readTaskTargets(key: string): TaskTarget[] | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (!raw) return
    const items: unknown = JSON.parse(raw)
    if (!Array.isArray(items) || items.length < 2 || items.length > MAX_PARALLEL_TASKS) return
    if (!items.every(isTarget)) return
    if (items.some((item, i) => items.findIndex(other => sameTarget(item, other)) !== i)) return
    return items
  } catch {
    // An unreadable preference must not block composing a new list.
  }
}

export function rememberTaskTargets(key: string, items: readonly TaskTarget[]) {
  try {
    if (items.length < 2) globalThis.localStorage?.removeItem(key)
    else globalThis.localStorage?.setItem(key, JSON.stringify(items))
  } catch {
    // The current selection remains usable if storage is unavailable.
  }
}
