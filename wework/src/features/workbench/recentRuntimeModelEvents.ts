import type { ChatStreamHandlers, ChatStartPayload } from '@wegent/chat-core/runtime-stream-types'
import {
  findModelForSelection,
  modelSelectionFromRuntimeHandle,
} from '@wegent/chat-core/runtime-model-selection'
import type { ModelSelectionConfig } from '@/types/api'
import type { WorkbenchServices } from './workbenchServices'

type Turn = Pick<ChatStartPayload, 'deviceId' | 'taskId' | 'subtaskId'>

function turnKey(turn: Turn): string | undefined {
  return turn.taskId && turn.subtaskId
    ? JSON.stringify([turn.deviceId ?? '', turn.taskId, turn.subtaskId])
    : undefined
}

/** Observe only interactive turns and record the first model response once. */
export function observeRecentRuntimeModels(
  services: Pick<WorkbenchServices, 'modelApi' | 'recentRuntimeModel'>,
  active: () => boolean
): ChatStreamHandlers {
  const history = services.recentRuntimeModel
  if (!history) return {}
  const pending = new Map<string, ModelSelectionConfig | null>()
  const take = (turn: Turn, selection?: ModelSelectionConfig | null) => {
    const key = turnKey(turn)
    if (!key || !pending.has(key) || !active()) return
    const actual = selection ?? pending.get(key)
    if (!actual) return
    pending.delete(key)
    const usedAt = Date.now()
    void services.modelApi
      .listModels()
      .then(({ data }) => {
        const model = findModelForSelection(data, actual)
        if (model && active()) history.record(model, usedAt)
      })
      .catch(error => {
        console.warn('[Wework] Could not resolve the model used by this turn', error)
      })
  }
  const remove = (turn: Turn) => {
    const key = turnKey(turn)
    if (key) pending.delete(key)
  }
  return {
    onChatStart(turn) {
      if (!active() || !turn.clientUserMessageId || turn.runtimeGeneratedUserMessage) return
      const key = turnKey(turn)
      if (key)
        pending.set(
          key,
          turn.task?.modelSelection ?? modelSelectionFromRuntimeHandle(turn.task?.runtimeHandle)
        )
    },
    onChatChunk(turn) {
      if (
        turn.content ||
        turn.result?.reasoningChunk ||
        turn.result?.blocks?.some(block => block.type === 'tool')
      )
        take(turn)
    },
    onBlockCreated(turn) {
      if (['text', 'thinking', 'tool'].includes(turn.block.type)) take(turn)
    },
    onChatDone(turn) {
      take(
        turn,
        turn.task?.modelSelection ?? modelSelectionFromRuntimeHandle(turn.task?.runtimeHandle)
      )
      remove(turn)
    },
    onChatError: remove,
  }
}
