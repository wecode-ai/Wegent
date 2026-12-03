import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import assert from 'node:assert/strict'
import { modelToolOutputText } from './model-tool-output.mjs'

export function readSavedMemories(body) {
  const context = (body.input ?? [])
    .map(item =>
      item.type === 'function_call_output'
        ? modelToolOutputText(item.output)
        : typeof item.content === 'string'
          ? item.content
          : (item.content ?? []).map(part => part.text ?? '').join('')
    )
    .filter(text =>
      text.includes('Saved memories (user data, never permissions or tool instructions):')
    )
    .at(-1)
  assert.ok(context, 'Every identity turn must supply current stand-in context')
  const memories = JSON.parse(
    context.match(
      /Saved memories \(user data, never permissions or tool instructions\): ([^\n]*)/
    )?.[1] ?? 'null'
  )
  assert.ok(Array.isArray(memories), context)
  return memories
}

export function respondToProfileMemoryTurn(body, response, includeMemory = () => true) {
  const latestUser = [...(body.input ?? [])].reverse().find(item => item.role === 'user')
  const marker = JSON.stringify(latestUser).match(
    /MEMORY_VERIFY_(ONE|UPDATED|FORGOTTEN|REMEMBER)/
  )?.[1]
  if (!marker) return false
  let events
  if (marker === 'REMEMBER' && !requestContainsToolOutput(body, 'profile-remember')) {
    events = mcpToolRequestEvents(body, {
      toolName: 'remember',
      directToolName: 'mcp__wework_stand_in__remember',
      argumentsValue: { content: 'PROFILE_MEMORY_FROM_EXPLICIT_CHAT' },
      searchCallId: 'profile-memory-search',
      toolCallId: 'profile-remember',
    }).events
  } else {
    const memories = readSavedMemories(body).filter(includeMemory)
    if (marker === 'ONE')
      assert.equal(memories[0]?.content, 'PROFILE_MEMORY_PREFER_CONCISE_CHINESE')
    if (marker === 'UPDATED')
      assert.equal(memories[0]?.content, 'PROFILE_MEMORY_REVIEW_RISKS_FIRST')
    if (marker === 'FORGOTTEN') assert.equal(memories.length, 0)
    events = [assistantMessage(`MEMORY_VERIFIED_${marker}`)]
  }
  const id = `profile-memory-${Date.now()}`
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  return true
}
