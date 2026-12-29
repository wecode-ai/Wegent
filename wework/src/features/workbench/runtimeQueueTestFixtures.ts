import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import { applyRuntimeConversationAction } from './runtimeConversationCache'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'

export function idleStore(...addresses: RuntimeTaskAddress[]): RuntimeTaskLifecycleStore {
  const store = new RuntimeTaskLifecycleStore('queue-controller-test')
  for (const address of addresses) {
    store.syncRuntimeTask(address, {
      taskId: address.taskId,
      workspacePath: '/workspace/queue-tests',
      title: address.taskId,
      runtime: 'codex',
      running: false,
      continuable: true,
    })
  }
  return store
}

export function startTurn(
  store: RuntimeTaskLifecycleStore,
  address: RuntimeTaskAddress,
  queuedMessage: RuntimePaneQueuedMessage
): string {
  const turnId = `turn-${queuedMessage.id}`
  store.turnStarted(address, turnId)
  applyRuntimeConversationAction(address, {
    type: 'assistant_started',
    taskId: address.taskId,
    subtaskId: turnId,
    clientUserMessageId: queuedMessage.id,
  })
  return turnId
}

export function settleTurn(
  store: RuntimeTaskLifecycleStore,
  address: RuntimeTaskAddress,
  turnId: string
): void {
  applyRuntimeConversationAction(address, { type: 'assistant_done', subtaskId: turnId })
  store.turnSettled(address, turnId, 'succeeded')
}
