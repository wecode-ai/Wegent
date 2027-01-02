import { runtimeQueuedMessageRequest } from '@wegent/collaboration/execution/runtimeConversationQueue'
import {
  appendAcceptedRuntimeConversationMessage,
  getRuntimeConversationTurnIds,
} from '@/features/workbench/runtimeConversationCache'
import { createRuntimeUserMessage } from '@/features/workbench/runtimeUserMessage'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import type { RuntimeSendResponse, RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import type { TemporaryChatSessionCommands } from './temporaryChatSession'

interface ConversationSendContext extends Pick<
  WorkbenchPaneContextValue,
  'sendRuntimePaneMessage' | 'interruptAndSendRuntimePaneMessage'
> {
  address: RuntimeTaskAddress | null
  active: boolean
  readOnly: boolean
  nativeConversation: boolean
  sendEphemeral: boolean
  lifecycleStore: RuntimeTaskLifecycleStore
  sessionCommands: TemporaryChatSessionCommands
  setMessages: TemporaryChatSessionCommands['setMessages']
  failureText: string
}

export async function sendTemporaryConversationMessage(
  context: ConversationSendContext,
  message: RuntimePaneQueuedMessage,
  interrupt = false
) {
  const { address, active, readOnly, sessionCommands, lifecycleStore } = context
  if (!address || !active || readOnly || !sessionCommands.isCurrent())
    return { sent: false, error: context.failureText }
  const turnIdsBeforeSend = getRuntimeConversationTurnIds(address)
  let error: string | null = null
  let receipt: RuntimeSendResponse | undefined
  let queued = false
  let guided = false
  const sendMessage = interrupt
    ? context.interruptAndSendRuntimePaneMessage
    : context.sendRuntimePaneMessage
  const request = runtimeQueuedMessageRequest(
    {
      address,
      ...(context.nativeConversation && !interrupt ? { queueIfBusy: true } : {}),
      ...(context.sendEphemeral ? { ephemeral: true } : {}),
    },
    message
  )
  const sent = await sendMessage(request, {
    silentBusyRetry: context.nativeConversation,
    onError: value => {
      error = value
    },
    onAccepted: response => {
      receipt = response
    },
    onGuided: () => {
      guided = true
    },
    onQueued: () => {
      queued = true
    },
  })
  // A cancelled send can return true without an acceptance.
  if (sent && receipt && !queued && !guided) {
    context.setMessages(
      appendAcceptedRuntimeConversationMessage(
        address,
        createRuntimeUserMessage(message.content, message.attachments ?? [], { id: message.id }),
        lifecycleStore.getTask(address)?.turn.id ?? null,
        turnIdsBeforeSend
      )
    )
    if (!receipt.replayed) sessionCommands.followSentMessage(message.id)
  }
  return { sent, error, guided }
}
