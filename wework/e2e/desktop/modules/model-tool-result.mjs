import { modelToolOutputText } from './model-tool-output.mjs'
import { selectedToolCall, selectTool } from './response-protocol.mjs'

// Responses input is chronological. Keep only the latest output for each call.
export function modelToolResults(body) {
  const latest = new Map()
  for (const item of body.input ?? []) {
    if (!item?.call_id || !item.type?.endsWith('_output')) continue
    const wait = item.call_id.match(/-wait-(\d+)$/)
    const id = wait ? item.call_id.slice(0, wait.index) : item.call_id
    latest.set(id, { output: item.output, sequence: wait ? Number(wait[1]) : 0 })
  }

  return callId => {
    const result = latest.get(callId)
    if (!result) return { complete: false }
    const text = modelToolOutputText(result.output)
    const cellId = text?.match(/^Script running with cell ID (\S+)/)?.[1]
    if (!cellId) return { complete: true }
    const wait = selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
    return {
      complete: false,
      events: selectedToolCall(`${callId}-wait-${result.sequence + 1}`, wait),
    }
  }
}
