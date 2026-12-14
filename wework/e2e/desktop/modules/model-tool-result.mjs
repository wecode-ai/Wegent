import {
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'

// A yielded Code Mode cell still owns the pending tool call.
export function modelToolResult(body, callId) {
  let outputId = callId
  for (let waitIndex = 1; requestContainsToolOutput(body, outputId); waitIndex += 1) {
    const cellId = toolOutputText(body, outputId)?.match(/^Script running with cell ID (\S+)/)?.[1]
    if (!cellId) return { complete: true }
    outputId = `${callId}-wait-${waitIndex}`
    if (!requestContainsToolOutput(body, outputId)) {
      const wait = selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
      return { complete: false, events: selectedToolCall(outputId, wait) }
    }
  }
  return { complete: false }
}
