import { modelApplicationContextText } from './application-context-model.mjs'
import assert from 'node:assert/strict'
import { selectedToolCall } from './model-tool-calls.mjs'
import {
  modelMessageText,
  selectMcpToolRequest,
  toolSearchResponseEvents,
} from './response-protocol.mjs'

// Script only the model: discover and read the real native conversation capability.
export function conversationReferenceReadEvents(request, callId, { mistypeDevice = false } = {}) {
  const id = mistypeDevice
    ? mistypedConversationId(request)
    : submittedConversationReference(request)
  const selection = selectMcpToolRequest(
    request,
    'read_conversation',
    { conversation_id: id, count: mistypeDevice ? 1 : 50 },
    'mcp__wework_control__read_conversation'
  )
  if (selection.mode === 'search') return toolSearchResponseEvents(`${callId}-search`, selection)
  if (mistypeDevice || !selection.codeMode) return selectedToolCall(callId, selection)

  const input = [
    `const result = await tools[${JSON.stringify(selection.codeMode.targetName)}](${JSON.stringify(selection.arguments)})`,
    'if (result.isError) throw new Error(JSON.stringify(result.content))',
    'const page = result.structuredContent ?? JSON.parse(result.content.find(part => part.type === "text").text)',
    'if (!Array.isArray(page.messages)) throw new Error("Missing native conversation messages")',
    // The model needs visible prose, not the large command output exercised by this scenario.
    'text({ messages: page.messages.filter(message => message.role === "user" || (message.role === "assistant" && message.status === "done")).map(({ role, content }) => ({ role, content })), page: page.page })',
  ].join('\n')
  selection.codeMode = { ...selection.codeMode, targetName: undefined, input }
  return selectedToolCall(callId, selection)
}

function submittedConversationReference(request) {
  const reference = modelApplicationContextText(request, 'referencedConversations')
  const id = reference.match(/"reference"\s*:\s*"(reference:[0-9a-f]{12}:[1-9]\d*)"/)?.[1]
  assert.ok(id, 'The model must receive a turn-scoped conversation reference')
  assert.doesNotMatch(
    reference,
    /"conversation_id"\s*:/,
    'The model must not transcribe a device address'
  )
  return id
}

function mistypedConversationId(request) {
  const latestUserMessage = request.input.findLast(item => item.role === 'user')
  const encoded = modelMessageText(latestUserMessage).match(/wework-conversation:\/\/([^)]+)/)?.[1]
  assert.ok(encoded, 'The failed tool call must target the actual conversation chip')
  const { deviceId, taskId } = JSON.parse(decodeURIComponent(encoded))
  const wrongDevice = deviceId.slice(0, -1) + (deviceId.endsWith('0') ? '1' : '0')
  return 'conv_' + Buffer.from(JSON.stringify([wrongDevice, taskId])).toString('base64url')
}
