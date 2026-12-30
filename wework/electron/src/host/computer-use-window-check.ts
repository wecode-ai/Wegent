import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import type { ToolResult } from '@trycua/cua-driver'
import { exactWindow, objectArgs } from './computer-use-delivery.js'

export const windowCheckTool = {
  name: 'verify_state',
  description:
    'Check or wait for the exact window to appear or disappear. Use get_window_state for content checks.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['pid', 'window_id', 'expect'],
    properties: {
      pid: { type: 'integer', minimum: 1 },
      window_id: { type: 'integer', minimum: 1 },
      timeout_ms: { type: 'integer', minimum: 0, maximum: 60_000 },
      include_screenshot: { type: 'boolean', const: false },
      expect: {
        type: 'array',
        minItems: 1,
        maxItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['window'],
          properties: {
            window: {
              type: 'object',
              additionalProperties: false,
              required: ['exists'],
              properties: { exists: { type: 'boolean' } },
            },
          },
        },
      },
    },
  },
  annotations: { readOnlyHint: true },
}

/** A bounded wait against native window identity. Discovery failures never imply absence. */
export async function verifyWindow(
  args: Record<string, unknown>,
  read: (input: string) => Promise<ToolResult>,
  signal: AbortSignal
): Promise<ToolResult> {
  const target = exactWindow(args)
  const { expect, timeout_ms: timeout = 0 } = args
  if (
    !target ||
    Object.keys(args).some(key => !Object.hasOwn(windowCheckTool.inputSchema.properties, key)) ||
    (args.include_screenshot !== undefined && args.include_screenshot !== false) ||
    !Array.isArray(expect) ||
    expect.length !== 1 ||
    !objectArgs(expect[0]) ||
    Object.keys(expect[0]).length !== 1 ||
    !objectArgs(expect[0].window) ||
    Object.keys(expect[0].window).length !== 1 ||
    typeof expect[0].window.exists !== 'boolean' ||
    typeof timeout !== 'number' ||
    !Number.isInteger(timeout) ||
    timeout < 0 ||
    timeout > 60_000
  )
    throw new Error(
      'verify_state requires one window.exists expectation and an exact pid and window_id'
    )
  const deadline = performance.now() + timeout
  // Cua requires pixels or a tree. Ask for just the root in an independent
  // session so the user's action tokens survive and no window list is scanned.
  const input = JSON.stringify({
    ...target,
    session: 'wework-verify',
    include_screenshot: false,
    include_accessibility_tree: true,
    max_elements: 1,
    max_depth: 1,
    timeout_ms: 100,
  })
  let interval = 250
  for (;;) {
    signal.throwIfAborted()
    const result = await read(input)
    signal.throwIfAborted()
    const exists = !result.isError
    if (exists) {
      const state: unknown = result.structuredJson && JSON.parse(result.structuredJson)
      if (!objectArgs(state) || state.pid !== target.pid || state.window_id !== target.window_id)
        throw new Error('Window identity could not be verified')
    } else if (
      result.errorCode !== 'window_not_found' &&
      result.errorCode !== 'window_pid_mismatch'
    ) {
      throw new Error('Window status is unavailable')
    }
    const ok = exists === expect[0].window.exists
    const remaining = deadline - performance.now()
    if (ok || remaining <= 0) {
      const text = JSON.stringify({ ok, ...target, exists })
      return {
        text,
        structuredJson: text,
        rawJson: text,
        isError: !ok,
        degraded: false,
        images: [],
      }
    }
    await delay(Math.min(remaining, interval), undefined, { signal })
    interval = Math.min(1_000, interval * 2)
  }
}
