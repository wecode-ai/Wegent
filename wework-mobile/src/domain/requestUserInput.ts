import { activeMessage, recordMessageActivity, unboundLocalPrompt } from './messageActivity'
import { UserMessageIndex, userMessageIndices } from './editableGuidance'
import { runtimeTimestampToIso } from '../../../packages/chat-core/src/runtime-transcript'
import {
  applyRequestUserInputResponseToBlock,
  hasImplementationPlanText,
  isAsyncRequestUserInputPayload,
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  preserveRequestUserInputResponse,
  requestUserInputApprovalDescription,
  requestUserInputPayloadKey,
  resolveAsyncRequestUserInputAnswers,
} from '../../../packages/chat-core/src/runtime-user-input'
import type { WorkbenchMessage } from '../../../packages/chat-core/src/workbench-message-reducer'
import { conversationMessages } from '../../../packages/collaboration/src/conversation/messages'
import type {
  ChatMessage,
  ChatProcessingBlock,
  ChatSubagentBlock,
  ChatToolBlock,
  RequestUserInputPayload,
  RequestUserInputResponse,
} from '@/types/runtime'

export {
  isAsyncRequestUserInputPayload,
  isPendingRequestUserInputBlock,
  isRequestUserInputBlock,
  requestUserInputPayloadKey,
}

export function resolveMobileUserInput(messages: ChatMessage[]): ChatMessage[] {
  // Item IDs and question scopes are local to a native session. Only
  // linked replies and question blocks participate in the shared resolver.
  const sessions = new Map<number, { rows: WorkbenchMessage[]; indices: number[] }>()
  const users = new UserMessageIndex()
  let activeCount = 0
  messages.forEach((message, index) => {
    users.add(message, index)
    activeCount += activeMessage(message)
    if (
      !message.questionReplies?.length &&
      !message.blocks?.some(block => block.type === 'tool' && isRequestUserInputBlock(block))
    )
      return
    const offset = message.sessionOffset ?? 0
    let session = sessions.get(offset)
    if (!session) {
      session = { rows: [], indices: [] }
      sessions.set(offset, session)
    }
    session.indices.push(index)
    session.rows.push({
      ...message,
      createdAt: runtimeTimestampToIso(message.createdAt),
      status: message.pendingDelivery
        ? 'pending'
        : message.status === 'completed'
          ? 'done'
          : message.status,
      blocks: message.blocks?.filter((block): block is ChatToolBlock => block.type === 'tool'),
    })
  })
  let next = messages
  for (const { rows, indices } of sessions.values()) {
    const resolved = resolveAsyncRequestUserInputAnswers(rows)
    if (resolved === rows) continue
    resolved.forEach((row, slot) => {
      if (row.blocks === rows[slot]?.blocks) return
      const index = indices[slot]!
      const message = messages[index]!
      let tool = 0
      const blocks = message.blocks?.map(block => {
        if (block.type !== 'tool') return block
        const updated = row.blocks?.[tool++]
        return updated?.type === 'tool' ? updated : block
      })
      if (next === messages) next = messages.slice()
      next[index] = { ...message, blocks }
    })
  }
  recordMessageActivity(next, activeCount)
  userMessageIndices.set(next, users)
  return next
}

const pendingBySnapshot = new WeakMap<ChatMessage[], ReadonlyMap<string, RequestUserInputPayload>>()
// Live snapshots share a receipt owner until the native session changes.
// Keep this local identity out of persisted messages and runtime payloads.
export const inputOwners = new WeakMap<ChatMessage[], number>()

export function retainPendingMobileUserInput(previous: ChatMessage[], next: ChatMessage[]) {
  const users = userMessageIndices.get(previous)
  if (users && !userMessageIndices.has(next)) userMessageIndices.set(next, users)
  const pending = pendingBySnapshot.get(previous)
  if (pending) pendingBySnapshot.set(next, pending)
}

export function pendingMobileUserInput(
  messages: ChatMessage[]
): ReadonlyMap<string, RequestUserInputPayload> {
  const cached = pendingBySnapshot.get(messages)
  if (cached) return cached
  const pending = collectPendingInput(messages)
  pendingBySnapshot.set(messages, pending)
  return pending
}

function collectPendingInput(messages: ChatMessage[]): Map<string, RequestUserInputPayload> {
  const pending = new Map<string, RequestUserInputPayload>()
  let guidanceSeen = false
  const start = userMessageIndices.get(messages)?.historyPrefix ?? 0
  for (let i = messages.length - 1; i >= start; i--) {
    const message = messages[i]!
    // A delayed receipt can belong before the visible reply. Only a known
    // later turn can close a question that has no explicit answer yet.
    if (message.sessionOffset || unboundLocalPrompt(message)) continue
    if (
      message.role === 'user' &&
      message.status === 'completed' &&
      !message.pendingDelivery &&
      message.content.trim()
    ) {
      if (!message.runtimeGuidance) break
      guidanceSeen = true
      continue
    }
    const blocks = message.blocks ?? []
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]!
      if (block.type !== 'tool' || !isPendingRequestUserInputBlock(block)) continue
      const key = requestUserInputPayloadKey(block.renderPayload)
      if (!key) continue
      if (!isAsyncRequestUserInputPayload(block.renderPayload)) {
        return new Map([[key, block.renderPayload]])
      }
      if (!guidanceSeen) pending.set(key, block.renderPayload)
    }
  }
  return pending
}

type UpdateAgent = (
  block: ChatSubagentBlock,
  index: number,
  blocks: ChatProcessingBlock[]
) => ChatSubagentBlock

function updateSnapshotBlocks(
  messages: ChatMessage[],
  update: (block: ChatToolBlock) => ChatToolBlock,
  updateAgent?: UpdateAgent
): ChatMessage[] {
  return messages.map(message => {
    const source = message.blocks
    if (!source) return message
    let blocks: ChatProcessingBlock[] | undefined
    for (const [index, block] of source.entries()) {
      const type = block.type
      const next =
        type === 'tool' && !message.sessionOffset
          ? update(block)
          : updateAgent && type === 'subagent'
            ? updateAgent(block, index, source)
            : block
      if (next === block) continue
      blocks ??= source.slice()
      blocks[index] = next
    }
    return blocks ? { ...message, blocks } : message
  })
}

export function applyMobileUserInputResponse(
  messages: ChatMessage[],
  response: RequestUserInputResponse
): ChatMessage[] {
  return updateSnapshotBlocks(
    messages,
    block => applyRequestUserInputResponseToBlock(block, response) as ChatToolBlock
  )
}

export type MobileInputSettlement = RequestUserInputResponse | 'cancelled'

function cancelInput(block: ChatToolBlock, key: string): ChatToolBlock {
  if (
    !isPendingRequestUserInputBlock(block) ||
    requestUserInputPayloadKey(block.renderPayload) !== key
  )
    return block
  return {
    ...block,
    status: 'done',
    renderPayload: { ...block.renderPayload, interactionStatus: 'cancelled' },
  }
}

export function settleMobileUserInput(messages: ChatMessage[], key: string): ChatMessage[] {
  return updateSnapshotBlocks(messages, block => cancelInput(block, key))
}

export function reconcileMobileSnapshot(
  previous: ChatMessage[],
  snapshot: ChatMessage[],
  settledInputs?: ReadonlyMap<string, MobileInputSettlement>,
  updateAgent?: UpdateAgent,
  historyPrefix?: number
): ChatMessage[] {
  let previousBlocks: Map<string, ChatToolBlock> | undefined
  return updateSnapshotBlocks(
    snapshot,
    block => {
      if (!isRequestUserInputBlock(block)) return block
      // Ordinary command output cannot restore an answer. Build the lookup
      // only when the new page contains a question, preserving the last owner.
      if (!previousBlocks) {
        previousBlocks = new Map()
        const start = historyPrefix ?? userMessageIndices.get(previous)?.historyPrefix ?? 0
        for (let i = start; i < previous.length; i++) {
          const message = previous[i]!
          if (message.sessionOffset) continue
          for (const prior of message.blocks ?? []) {
            if (prior.type === 'tool') previousBlocks.set(prior.id, prior)
          }
        }
      }
      const local = previousBlocks.get(block.id)
      const key = requestUserInputPayloadKey(block.renderPayload)
      if (
        local &&
        local !== block &&
        isRequestUserInputBlock(local) &&
        requestUserInputPayloadKey(local.renderPayload) === key
      ) {
        if (
          local.renderPayload.interactionStatus === 'cancelled' &&
          isPendingRequestUserInputBlock(block)
        )
          return local
        const preserved = preserveRequestUserInputResponse(local, block)
        if (preserved !== block) return preserved as ChatToolBlock
      }
      // An omitted question can reappear on a different page or in a new block.
      // Restore only its own receipt during the existing snapshot pass.
      if (!key) return block
      const settled = settledInputs?.get(key)
      if (!settled) return block
      return settled === 'cancelled'
        ? cancelInput(block, key)
        : (applyRequestUserInputResponseToBlock(block, settled) as ChatToolBlock)
    },
    updateAgent
  )
}

export function directApprovalKind(payload: RequestUserInputPayload) {
  const id = payload.questions?.length === 1 ? payload.questions[0]?.id?.trim() : undefined
  if (
    (payload.interactionKind ?? payload.interaction_kind) === 'approval' ||
    id === '__codex_approval'
  )
    return 'codex'
  if (id === '__mcp_approval' || id?.startsWith('mcp_tool_call_approval_')) return 'mcp'
  return null
}

const messages = conversationMessages['zh-CN']

export function approvalPrompt(payload: RequestUserInputPayload) {
  const { key, detail } = requestUserInputApprovalDescription(payload)
  return messages[`conversation.${key}`]!.replace(
    '{{detail}}',
    () => detail || messages['conversation.request_user_input.approval_no_detail']!
  )
}

function approvalOption(value: string, description: string) {
  const prefix = 'conversation.request_user_input.approval_'
  if (value.startsWith('apply_network_policy:')) {
    const separator = description.indexOf(':')
    const deny = separator >= 0 && description.slice(0, separator) === 'deny'
    const host = description.slice(separator + 1)
    const key = prefix + (deny ? 'deny_network_host' : 'allow_network_host')
    return {
      value,
      label: messages[key]!.replace('{{host}}', () => host),
      description: messages[`${key}_description`]!.replace('{{host}}', () => host),
    }
  }
  const key = prefix + (value.startsWith('allow_execpolicy:') ? 'allow_execpolicy' : value)
  return {
    value,
    label: messages[key] ?? value,
    description:
      messages[`${key}_description`]?.replace('{{detail}}', () => description) ?? description,
  }
}

function fileApprovalPrompt({ toolKind, toolArguments }: RequestUserInputPayload) {
  const locations = toolArguments?.locations
  if (
    !Array.isArray(locations) ||
    !toolKind ||
    !['read', 'edit', 'delete', 'move'].includes(toolKind)
  )
    return
  const paths = locations.map(location => location?.path)
  if (!paths.length || !paths.every(path => typeof path === 'string' && path.length > 0)) return
  return messages['conversation.request_user_input.approval_file_' + toolKind]?.replace(
    '{{name}}',
    () => paths.join('\n')
  )
}

export function userInputQuestions(payload: RequestUserInputPayload) {
  const approval = directApprovalKind(payload)
  const prompt =
    approval === 'codex'
      ? approvalPrompt(payload)
      : approval === 'mcp'
        ? fileApprovalPrompt(payload)
        : undefined
  return (payload.questions ?? []).map((question, index) => {
    const options = (question.options ?? [])
      .map(option => {
        const label = option.label?.trim() ?? ''
        if (approval === 'codex') return approvalOption(label, option.description ?? '')
        return {
          label,
          value: option.value?.trim() || label,
          description: option.description?.trim() ?? '',
        }
      })
      .filter(option => option.label)
    return {
      id:
        approval === 'codex' ? '__codex_approval' : question.id?.trim() || `question_${index + 1}`,
      header: question.header?.trim() ?? '',
      question: prompt ?? (question.question?.trim() || question.id || `问题 ${index + 1}`),
      options,
      allowCustom:
        !approval && Boolean(question.is_other ?? question.isOther ?? options.length === 0),
    }
  })
}

export function userInputResponse(
  payload: RequestUserInputPayload,
  answers: Record<string, string>,
  activeQuestionId?: string | null
): RequestUserInputResponse {
  const questions = userInputQuestions(payload)
  const implementation = directApprovalKind(payload)
    ? undefined
    : implementationPlanQuestion(questions)
  const active = questions.find(question => question.id === activeQuestionId)
  const responseQuestions = implementation
    ? [active?.allowCustom ? active : implementation]
    : questions
  return {
    requestId: payload.requestId ?? payload.request_id,
    itemId: payload.itemId ?? payload.item_id,
    ...(payload.interactionScope ? { interactionScope: payload.interactionScope } : {}),
    answers: Object.fromEntries(
      responseQuestions.map(question => [
        question.id,
        {
          answers: [
            answers[question.id] ?? (implementation ? question.options[0]?.value : '') ?? '',
          ],
        },
      ])
    ),
  }
}

export function implementationPlanQuestion(questions: ReturnType<typeof userInputQuestions>) {
  return questions.find(
    question =>
      question.id.toLowerCase() === 'implement' ||
      hasImplementationPlanText(question.question) ||
      question.options.some(option => hasImplementationPlanText(option.label))
  )
}
