#!/usr/bin/env node
/**
 * Summarize browser task performance metrics from local Wework Codex rollout JSONL logs.
 *
 * Metrics reported per user task (turn):
 * 1. Total user task duration (task_started -> task_complete)
 * 2. LLM interaction rounds (distinct token_usage_record responses)
 * 3. Tool execution duration (all tools and wework_browser MCP tools)
 * 4. Input / cached input / output token counts
 *
 * Usage:
 *   node wework/scripts/analyze-browser-task-metrics.mjs [file-or-dir ...] [--recent 10] [--all-turns] [--json]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_SESSION_ROOTS = [
  {
    source: 'dev',
    dir: join(
      homedir(),
      '.wegent',
      'development',
      'workbench',
      'wework',
      'default',
      'codex',
      'sessions'
    ),
  },
  {
    source: 'formal',
    dir: join(homedir(), '.wegent', 'workbench', 'wework', 'com.weibo.wework', 'codex', 'sessions'),
  },
]

function parseArgs(argv) {
  const inputs = []
  let recent = 10
  let allTurns = false
  let asJson = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--all-turns') {
      allTurns = true
    } else if (arg === '--json') {
      asJson = true
    } else if (arg === '--recent' && argv[i + 1]) {
      recent = Math.max(1, Number.parseInt(argv[i + 1], 10) || 10)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      printUsage()
      process.exit(0)
    } else {
      inputs.push(arg)
    }
  }
  return { inputs, recent, allTurns, asJson }
}

function printUsage() {
  console.log(
    [
      'Usage: node wework/scripts/analyze-browser-task-metrics.mjs [path ...] [options]',
      '',
      'Options:',
      '  --recent <N>   Max recent rollout files per source when no paths are passed (default: 10)',
      '  --all-turns    Include turns without wework_browser MCP calls',
      '  --json         Emit structured JSON instead of a markdown table',
    ].join('\n')
  )
}

function collectRolloutFiles(targetPath, source) {
  const results = []
  let stats
  try {
    stats = statSync(targetPath)
  } catch {
    return results
  }
  if (stats.isFile()) {
    if (targetPath.endsWith('.jsonl')) {
      results.push({ path: targetPath, source, mtimeMs: stats.mtimeMs })
    }
    return results
  }
  if (!stats.isDirectory()) return results
  const stack = [targetPath]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('.jsonl')
      ) {
        try {
          results.push({ path: fullPath, source, mtimeMs: statSync(fullPath).mtimeMs })
        } catch {
          // Ignore disappeared file.
        }
      }
    }
  }
  return results
}

function inferSource(filePath) {
  if (filePath.includes('/development/workbench/')) return 'dev'
  if (filePath.includes('/com.weibo.wework/')) return 'formal'
  return 'custom'
}

function parseTimestampMs(iso) {
  if (typeof iso !== 'string') return null
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : null
}

function createTurnRecord(turnId, source, filePath) {
  return {
    turnId,
    source,
    file: basename(filePath),
    prompt: '',
    startedAtMs: null,
    completedAtMs: null,
    llmResponseIds: new Set(),
    llmRounds: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    toolCalls: 0,
    toolIntervals: [],
    pauseIntervals: [],
    browserCalls: 0,
    browserIntervals: [],
    browserBatchCalls: 0,
    browserInspectCalls: 0,
    browserToolBreakdown: {},
  }
}

export function mergeIntervalDurationMs(intervals, bounds = null) {
  const valid = []
  for (const [rawStart, rawEnd] of intervals) {
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) continue
    const start = bounds ? Math.max(bounds[0], rawStart) : rawStart
    const end = bounds ? Math.min(bounds[1], rawEnd) : rawEnd
    if (end > start) valid.push([start, end])
  }
  if (valid.length === 0) return 0
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curStart, curEnd] = valid[0]
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i]
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end
    } else {
      total += curEnd - curStart
      curStart = start
      curEnd = end
    }
  }
  total += curEnd - curStart
  return total
}

function ensureTurn(turns, turnId, source, filePath) {
  if (!turnId) return null
  let turn = turns.get(turnId)
  if (!turn) {
    turn = createTurnRecord(turnId, source, filePath)
    turns.set(turnId, turn)
  }
  return turn
}

function extractUserPrompt(item) {
  const parts = Array.isArray(item?.content) ? item.content : []
  const text = parts
    .map(part => (typeof part?.text === 'string' ? part.text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 48 ? `${text.slice(0, 45)}...` : text
}

export function parseRolloutContent(content, filePath, source) {
  const turns = new Map()
  const pendingUserInputCalls = new Map()
  const lines = content.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const tsMs = parseTimestampMs(entry.timestamp)
    const payload = entry.payload ?? {}

    if (
      entry.type === 'response_item' &&
      payload.type === 'function_call' &&
      payload.name === 'request_user_input' &&
      typeof payload.call_id === 'string' &&
      tsMs !== null
    ) {
      pendingUserInputCalls.set(payload.call_id, {
        turnId: payload.internal_chat_message_metadata_passthrough?.turn_id ?? null,
        startedAtMs: tsMs,
      })
      continue
    }

    if (
      entry.type === 'response_item' &&
      payload.type === 'function_call_output' &&
      typeof payload.call_id === 'string' &&
      pendingUserInputCalls.has(payload.call_id) &&
      tsMs !== null
    ) {
      const pending = pendingUserInputCalls.get(payload.call_id)
      pendingUserInputCalls.delete(payload.call_id)
      const turn = ensureTurn(turns, pending.turnId, source, filePath)
      if (turn && tsMs > pending.startedAtMs) {
        turn.pauseIntervals.push([pending.startedAtMs, tsMs])
      }
      continue
    }

    if (entry.type === 'event_msg' && payload.type === 'task_started') {
      const turnId = payload.turn_attribution?.turn_id ?? payload.turn_id
      const turn = ensureTurn(turns, turnId, source, filePath)
      if (turn && tsMs !== null && turn.startedAtMs === null) {
        turn.startedAtMs = tsMs
      }
      continue
    }

    if (entry.type === 'event_msg' && payload.type === 'task_complete') {
      const turn = ensureTurn(turns, payload.turn_id, source, filePath)
      if (turn && tsMs !== null) {
        turn.completedAtMs = tsMs
      }
      continue
    }

    if (entry.type === 'token_usage_record') {
      const turn = ensureTurn(turns, payload.turn_id, source, filePath)
      if (!turn) continue
      const responseId = payload.response_id
      if (typeof responseId === 'string' && responseId.length > 0) {
        if (!turn.llmResponseIds.has(responseId)) {
          turn.llmResponseIds.add(responseId)
          turn.llmRounds += 1
          const usage = payload.usage ?? {}
          turn.inputTokens += Number(usage.input_tokens || 0)
          turn.cachedInputTokens += Number(usage.cached_input_tokens || 0)
          turn.outputTokens += Number(usage.output_tokens || 0)
          turn.reasoningOutputTokens += Number(usage.reasoning_output_tokens || 0)
        }
      } else {
        turn.llmRounds += 1
        const usage = payload.usage ?? {}
        turn.inputTokens += Number(usage.input_tokens || 0)
        turn.cachedInputTokens += Number(usage.cached_input_tokens || 0)
        turn.outputTokens += Number(usage.output_tokens || 0)
        turn.reasoningOutputTokens += Number(usage.reasoning_output_tokens || 0)
      }
      continue
    }

    if (entry.type === 'event_msg' && payload.type === 'item_completed') {
      const turn = ensureTurn(turns, payload.turn_id, source, filePath)
      if (!turn) continue
      const item = payload.item ?? {}
      if (item.type === 'UserMessage' && !turn.prompt) {
        turn.prompt = extractUserPrompt(item)
        continue
      }
      if (item.type === 'Extension' && item.kind === 'clock.sleep') {
        const startedAt = Number(payload.started_at_ms)
        const completedAt = Number(payload.completed_at_ms)
        const sleepMs = Number(item.durationMs || 0)
        if (Number.isFinite(startedAt) && Number.isFinite(completedAt) && completedAt > startedAt) {
          turn.pauseIntervals.push([startedAt, completedAt])
        } else if (tsMs !== null && Number.isFinite(sleepMs) && sleepMs > 0) {
          turn.pauseIntervals.push([tsMs - sleepMs, tsMs])
        }
        continue
      }
      if (item.type === 'McpToolCall' || item.type === 'CommandExecution') {
        const startedAt = Number(payload.started_at_ms)
        const completedAt = Number(payload.completed_at_ms)
        const hasValidInterval =
          Number.isFinite(startedAt) && Number.isFinite(completedAt) && completedAt > startedAt
        const durationMs = hasValidInterval ? completedAt - startedAt : 0
        turn.toolCalls += 1
        if (hasValidInterval) turn.toolIntervals.push([startedAt, completedAt])
        if (item.type === 'McpToolCall' && item.server === 'wework_browser') {
          const toolName = String(item.tool || 'unknown')
          turn.browserCalls += 1
          if (hasValidInterval) turn.browserIntervals.push([startedAt, completedAt])
          if (toolName === 'browser_batch') turn.browserBatchCalls += 1
          if (toolName === 'browser_inspect') turn.browserInspectCalls += 1
          const stat = turn.browserToolBreakdown[toolName] ?? { count: 0, totalMs: 0 }
          stat.count += 1
          stat.totalMs += durationMs
          turn.browserToolBreakdown[toolName] = stat
        }
      }
    }
  }

  return Array.from(turns.values()).map(turn => {
    const totalDurationMs =
      turn.startedAtMs !== null &&
      turn.completedAtMs !== null &&
      turn.completedAtMs >= turn.startedAtMs
        ? turn.completedAtMs - turn.startedAtMs
        : null
    const bounds = totalDurationMs !== null ? [turn.startedAtMs, turn.completedAtMs] : null
    const toolDurationMs = mergeIntervalDurationMs(turn.toolIntervals, bounds)
    const browserDurationMs = mergeIntervalDurationMs(turn.browserIntervals, bounds)
    const pauseDurationMs = mergeIntervalDurationMs(turn.pauseIntervals, bounds)
    const nonLlmDurationMs = mergeIntervalDurationMs(
      [...turn.toolIntervals, ...turn.pauseIntervals],
      bounds
    )
    const activeDurationMs =
      totalDurationMs !== null ? Math.max(0, totalDurationMs - pauseDurationMs) : null
    const estimatedLlmMs =
      totalDurationMs !== null ? Math.max(0, totalDurationMs - nonLlmDurationMs) : null
    return {
      source: turn.source,
      file: turn.file,
      turnId: turn.turnId,
      prompt: turn.prompt || '(no prompt)',
      startedAt: turn.startedAtMs ? new Date(turn.startedAtMs).toISOString() : null,
      totalDurationMs,
      activeDurationMs,
      pauseDurationMs,
      llmRounds: turn.llmRounds,
      toolCalls: turn.toolCalls,
      toolDurationMs,
      browserCalls: turn.browserCalls,
      browserDurationMs,
      browserBatchCalls: turn.browserBatchCalls,
      browserInspectCalls: turn.browserInspectCalls,
      estimatedLlmMs,
      inputTokens: turn.inputTokens,
      cachedInputTokens: turn.cachedInputTokens,
      outputTokens: turn.outputTokens,
      reasoningOutputTokens: turn.reasoningOutputTokens,
      browserToolBreakdown: turn.browserToolBreakdown,
    }
  })
}

function parseRolloutFile(filePath, source) {
  return parseRolloutContent(readFileSync(filePath, 'utf8'), filePath, source)
}

function formatSeconds(ms) {
  if (ms === null || ms === undefined) return '-'
  return `${(ms / 1000).toFixed(1)}s`
}

function formatInt(value) {
  return Number(value || 0).toLocaleString('en-US')
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

function printMarkdownReport(tasks) {
  if (tasks.length === 0) {
    console.log('No matching browser task turns found.')
    return
  }
  console.log(
    '| Source | Task | Total | LLM Rounds | Browser Calls (batch/inspect) | Tool Time (browser) | Est. LLM Wait | Input Tokens (cached) | Output Tokens |'
  )
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const task of tasks) {
    const prompt = task.prompt.replace(/\|/g, '\\|')
    const calls = `${task.browserCalls} (${task.browserBatchCalls}/${task.browserInspectCalls})`
    const toolTime = `${formatSeconds(task.toolDurationMs)} (${formatSeconds(task.browserDurationMs)})`
    const input = `${formatInt(task.inputTokens)} (${formatInt(task.cachedInputTokens)})`
    console.log(
      `| ${task.source} | ${prompt} | ${formatSeconds(task.totalDurationMs)} | ${task.llmRounds} | ${calls} | ${toolTime} | ${formatSeconds(task.estimatedLlmMs)} | ${input} | ${formatInt(task.outputTokens)} |`
    )
  }

  const bySource = new Map()
  for (const task of tasks) {
    const list = bySource.get(task.source) ?? []
    list.push(task)
    bySource.set(task.source, list)
  }
  console.log('\n### Summary by Source\n')
  console.log(
    '| Source | Tasks | Median Total | Median LLM Rounds | Median Browser Calls | Median Browser Tool Time | Median Input Tokens | Median Output Tokens |'
  )
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const [source, list] of bySource) {
    const totals = list.map(t => t.totalDurationMs).filter(v => v !== null)
    console.log(
      `| ${source} | ${list.length} | ${formatSeconds(median(totals))} | ${median(list.map(t => t.llmRounds)) ?? '-'} | ${median(list.map(t => t.browserCalls)) ?? '-'} | ${formatSeconds(median(list.map(t => t.browserDurationMs)))} | ${formatInt(median(list.map(t => t.inputTokens)))} | ${formatInt(median(list.map(t => t.outputTokens)))} |`
    )
  }
}

function main() {
  const { inputs, recent, allTurns, asJson } = parseArgs(process.argv.slice(2))
  let files = []
  if (inputs.length > 0) {
    for (const input of inputs) {
      const resolved = resolve(input)
      files.push(...collectRolloutFiles(resolved, inferSource(resolved)))
    }
  } else {
    for (const root of DEFAULT_SESSION_ROOTS) {
      const rootFiles = collectRolloutFiles(root.dir, root.source)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, recent)
      files.push(...rootFiles)
    }
  }
  const dedupedFiles = []
  const seenPaths = new Set()
  for (const file of files) {
    const normalizedPath = resolve(file.path)
    if (seenPaths.has(normalizedPath)) continue
    seenPaths.add(normalizedPath)
    dedupedFiles.push(file)
  }
  files = dedupedFiles
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const tasks = []
  for (const file of files) {
    const parsed = parseRolloutFile(file.path, file.source)
    for (const task of parsed) {
      if (!allTurns && task.browserCalls === 0) continue
      tasks.push(task)
    }
  }
  tasks.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))

  if (asJson) {
    console.log(JSON.stringify({ tasks }, null, 2))
  } else {
    printMarkdownReport(tasks)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
