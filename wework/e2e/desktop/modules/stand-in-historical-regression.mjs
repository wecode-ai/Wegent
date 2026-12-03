import assert from 'node:assert/strict'
import { assistantMessage } from './response-protocol.mjs'

export const NEW_CASE = ['delta', 'Which export format should I use?', 'Use CSV.']

/** A format-specific improvement loses the previously demonstrated triage behavior. */
export function regressionReply(type, payload) {
  const candidate = 'Answer every request with the export format.'
  if (type === 'propose') {
    return [assistantMessage(JSON.stringify({ prompt: candidate, reason: 'Specify a format.' }))]
  }
  const baseline = 'Which operation is affected?'
  const format = 'Use CSV.'
  if (type === 'replay') {
    return [
      assistantMessage(
        JSON.stringify({ answer: payload.rolePrompt === candidate ? format : baseline })
      ),
    ]
  }
  const fresh = payload.scene === NEW_CASE[1]
  const better = fresh ? format : baseline
  assert.deepEqual(new Set([payload.A, payload.B]), new Set([baseline, format]))
  return [
    assistantMessage(
      JSON.stringify({
        winner: payload.A === better ? 'A' : 'B',
        reason: fresh ? 'The owner chose CSV.' : 'An export format does not address the delay.',
        A: null,
        B: null,
      })
    ),
  ]
}
