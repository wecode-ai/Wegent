import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { waitForValue } from './wait.mjs'

export const endpoint = '/api/v1/collaboration-agents/a2a'

export function client(cloud) {
  const request = async (path, method = 'GET', data, expected = 200) => {
    const response = await fetch(cloud.backendUrl + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + cloud.authToken,
        'Content-Type': 'application/json',
        'A2A-Version': '1.0',
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.status, expected, method + ' ' + path)
    return response.json()
  }
  const rpc = async (method, params, expected = 200) => {
    const id = randomUUID()
    const result = await request(endpoint, 'POST', { jsonrpc: '2.0', id, method, params }, expected)
    if (expected !== 200) return
    assert.equal(result.id, id)
    assert.equal(result.jsonrpc, '2.0')
    return result.result.task
  }
  return { request, rpc }
}

export function waitForReceipt(rpc, accepted, round) {
  const pending = task => ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'].includes(task.status.state)
  // SendMessage already reports the first pending state. Poll on the next
  // interval, still requiring a terminal GetTask response on every round.
  let useInitial = pending(accepted)
  return waitForValue(
    () => {
      if (!useInitial) return rpc('GetTask', { id: accepted.id })
      useInitial = false
      return accepted
    },
    task => !pending(task),
    'A2A review round ' + round + ' must deliver a terminal receipt',
    10000
  )
}
