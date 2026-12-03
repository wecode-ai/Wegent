import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForValue } from './wait.mjs'

const counters = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
]

async function findConversationRollout(sessions, marker) {
  const entries = await readdir(sessions, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) {
      continue
    }
    const path = join(entry.parentPath, entry.name)
    if ((await readFile(path, 'utf8')).includes(marker)) return path
  }
  return null
}

export function createModelUsageReader(codexHome, marker, timeoutMs) {
  const sessions = join(codexHome, 'sessions')
  let rollout
  let before

  return async () => {
    const {
      total: result,
      usageUpdates,
      developerContextChanged,
    } = await waitForValue(
      async () => {
        try {
          rollout ??= await findConversationRollout(sessions, marker)
          if (!rollout) return null
          const text = await readFile(rollout, 'utf8')
          const events = text
            .slice(0, text.lastIndexOf('\n'))
            .split('\n')
            .filter(Boolean)
            .map(line => JSON.parse(line))
          const turnStart = events.findLastIndex(
            event => event.type === 'event_msg' && event.payload?.type === 'task_started'
          )
          const developerContextChanged = events
            .slice(turnStart + 1)
            .some(
              event =>
                event.type === 'response_item' &&
                event.payload?.type === 'message' &&
                event.payload.role === 'developer'
            )
          const totals = events
            .filter(event => event.type === 'event_msg' && event.payload?.type === 'token_count')
            .map(event => event.payload.info?.total_token_usage)
            .filter(Boolean)
          let lastTotal = before?.total_tokens ?? 0
          let usageUpdates = 0
          for (const usage of totals) {
            if (usage.total_tokens <= lastTotal) continue
            lastTotal = usage.total_tokens
            usageUpdates++
          }
          return usageUpdates
            ? { total: totals.at(-1), usageUpdates, developerContextChanged }
            : null
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          return null
        }
      },
      Boolean,
      'The completed turn did not record new token usage',
      timeoutMs
    )
    const usage = Object.fromEntries(counters.map(key => [key, result[key] - (before?.[key] ?? 0)]))
    for (const key of counters) {
      assert.ok(
        Number.isSafeInteger(usage[key]) && usage[key] >= 0,
        `Invalid token counter: ${key}`
      )
    }
    assert.ok(usage.cached_input_tokens <= usage.input_tokens, 'Cached input exceeds total input')
    assert.ok(
      usage.reasoning_output_tokens <= usage.output_tokens,
      'Reasoning output exceeds total output'
    )
    assert.equal(
      usage.total_tokens,
      usage.input_tokens + usage.output_tokens,
      'Token totals disagree'
    )
    before = result
    return { ...usage, usageUpdates, developerContextChanged }
  }
}
