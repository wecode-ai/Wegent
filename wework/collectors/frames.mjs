import { randomUUID } from 'node:crypto'
import { requireValue } from '../../packages/collaboration/src/project-integrations/contract.ts'
import {
  pageSize,
  sliceFrame,
} from '../../packages/collaboration/src/project-integrations/frames.ts'

const maxChars = 8 * 1024 * 1024
const maxPending = maxChars * 2
const segmented = new Set(['save', 'preview', 'start', 'authorizeMcp', 'approveMcp'])

// One account per service. Bind all continuations to their project, operation and offset.
// A missing final command cannot publish anything, and a consumed command cannot run twice.
export function transfers() {
  const pending = new Map()
  let held = 0
  function remove(key) {
    const entry = pending.get(key)
    if (entry) {
      held -= entry.size
      pending.delete(key)
      clearTimeout(entry.expire)
    }
  }
  function create(key, projectId, op, size = 0) {
    requireValue(
      typeof key === 'string' && /^[a-f0-9-]{36}$/.test(key) && !pending.has(key),
      'changed'
    )
    requireValue(size <= maxChars, 'limit')
    requireValue(held + size <= maxPending && pending.size < 24, 'busy')
    const entry = { projectId, op, size, offset: 0, expire: setTimeout(() => remove(key), 60_000) }
    entry.expire.unref()
    held += size
    pending.set(key, entry)
    return entry
  }
  function get(projectId, op, key) {
    const entry = pending.get(key)
    requireValue(entry && entry.projectId === projectId && entry.op === op, 'changed')
    return entry
  }
  function upload(projectId, { key, text, offset, op }) {
    requireValue(
      segmented.has(op) && typeof text === 'string' && text.length && text.length <= pageSize,
      'limit'
    )
    const entry = offset === 0 ? create(key, projectId, op) : get(projectId, op, key)
    requireValue(offset === entry.size, 'changed')
    requireValue(held + text.length <= maxPending && entry.size + text.length <= maxChars, 'limit')
    held += text.length
    entry.size += text.length
    entry.parts ??= []
    entry.parts.push(text)
  }
  function consume(projectId, op, body) {
    if (!body.uploadKey) return body
    requireValue(segmented.has(op), 'permission')
    const entry = get(projectId, op, body.uploadKey)
    requireValue(entry.size === body.size, 'changed')
    remove(body.uploadKey)
    const value = JSON.parse(entry.parts.join(''))
    requireValue(value && typeof value === 'object' && !Array.isArray(value))
    return value
  }
  function chunk(projectId, { key, offset }) {
    const entry = get(projectId, 'reply', key)
    requireValue(entry.offset === offset, 'changed')
    const text = sliceFrame(entry.payload, offset)
    entry.offset += text.length
    const more = entry.offset < entry.size
    if (!more) remove(key)
    return { collectorPage: key, offset, text, more }
  }
  function response(projectId, id, result) {
    const payload = JSON.stringify({ id, result: result ?? null })
    if (payload.length <= pageSize) return payload
    const key = randomUUID()
    create(key, projectId, 'reply', payload.length).payload = payload
    return JSON.stringify({ id, result: chunk(projectId, { key, offset: 0 }) })
  }
  return { upload, consume, response, chunk, active: () => pending.size > 0 }
}
