import type { ChatStreamHandlers, ChatStartPayload } from '@wegent/chat-core/runtime-stream-types'
import type { ChatBlock } from '@wegent/chat-core/runtime'
import {
  findModelForSelection,
  modelSelectionFromRuntimeHandle,
} from '@wegent/chat-core/runtime-model-selection'
import type { ModelSelectionConfig } from '@/types/api'
import type { RecentRuntimeModelSource } from './remoteModelDefaults'
import { readTargetNativeModels } from './useRemoteModelCatalog'
import type { WorkbenchServices } from './workbenchServices'

type Turn = Pick<ChatStartPayload, 'deviceId' | 'taskId' | 'subtaskId'>
type PendingResponse = {
  selection: ModelSelectionConfig | null
  respondedAt?: number
  lookup?: Promise<boolean>
}

const pendingByAccount = new WeakMap<RecentRuntimeModelSource, Map<string, PendingResponse>>()

function turnKey(turn: Turn): string | undefined {
  return turn.taskId && turn.subtaskId
    ? JSON.stringify([turn.deviceId ?? '', turn.taskId, turn.subtaskId])
    : undefined
}

function isModelOutput(block: ChatBlock): boolean {
  return block.type === 'tool'
    ? Boolean(block.tool_name)
    : (block.type === 'text' || block.type === 'thinking') && Boolean(block.content)
}

/** Observe only interactive turns that produce model output. */
export function observeRecentRuntimeModels(
  services: Pick<WorkbenchServices, 'modelApi' | 'recentRuntimeModel' | 'standInApi'>,
  active: () => boolean
): ChatStreamHandlers {
  const history = services.recentRuntimeModel
  if (!history) return {}
  const pending = pendingByAccount.get(history) ?? new Map<string, PendingResponse>()
  pendingByAccount.set(history, pending)

  const resolve = async (turn: Turn, response: PendingResponse, usedAt: number) => {
    const { data } = await services.modelApi.listModels()
    const model =
      findModelForSelection(data, response.selection) ??
      (response.selection?.modelType === 'runtime' && turn.deviceId && services.standInApi
        ? findModelForSelection(
            await readTargetNativeModels(services.standInApi, turn.deviceId),
            response.selection
          )
        : null)
    if (!model || !active()) return false
    history.record(model, usedAt)
    return true
  }

  const take = (turn: Turn, hasOutput: boolean, terminal?: Pick<ChatStartPayload, 'task'>) => {
    if (!pending.size || !active()) return
    const key = turnKey(turn)
    const response = key ? pending.get(key) : undefined
    if (!key || !response) return
    if (hasOutput) response.respondedAt ??= Date.now()
    const usedAt = response.respondedAt
    if (terminal) {
      response.selection =
        terminal.task?.modelSelection ??
        modelSelectionFromRuntimeHandle(terminal.task?.runtimeHandle) ??
        response.selection
      pending.delete(key)
      if (usedAt && response.selection) {
        void (response.lookup ?? Promise.resolve(false))
          .then(recorded => recorded || resolve(turn, response, usedAt))
          .catch(error => {
            console.warn('[Wework] Could not resolve the model used by this turn', error)
          })
      }
    } else if (usedAt && response.selection && !response.lookup) {
      response.lookup = resolve(turn, response, usedAt).catch(() => false)
    }
  }

  return {
    onChatStart(turn) {
      if (
        !active() ||
        !history.isInteractiveMessage(turn.clientUserMessageId) ||
        turn.runtimeGeneratedUserMessage
      )
        return
      const key = turnKey(turn)
      if (!key) return
      const next =
        turn.task?.modelSelection ?? modelSelectionFromRuntimeHandle(turn.task?.runtimeHandle)
      const response = pending.get(key)
      if (response) response.selection = next ?? response.selection
      else {
        if (pending.size >= 200) {
          const oldest = pending.keys().next().value
          if (oldest) pending.delete(oldest)
        }
        pending.set(key, { selection: next })
      }
    },
    onChatChunk(turn) {
      if (turn.content || turn.result?.reasoningChunk || turn.result?.blocks?.some(isModelOutput)) {
        take(turn, true)
      }
    },
    onBlockCreated(turn) {
      if (isModelOutput(turn.block)) take(turn, true)
    },
    onBlockUpdated(turn) {
      if (turn.content || turn.contentDelta || turn.toolInput || turn.toolOutput) take(turn, true)
    },
    onChatDone(turn) {
      take(turn, Boolean(turn.result.value || turn.result.blocks?.some(isModelOutput)), turn)
    },
    onChatError(turn) {
      const key = turnKey(turn)
      if (key) pending.delete(key)
    },
  }
}
