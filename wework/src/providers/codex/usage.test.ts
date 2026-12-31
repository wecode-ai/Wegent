import { expect, it, vi } from 'vitest'
import { observeLocalQuotaCapability } from '@/api/local/localQuotaAvailability'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import {
  codexUsageService,
  formatCodexUsageDisplay,
  getLocalCodexUsageDisplay,
  type CodexRateLimitSnapshot,
} from './usage'

vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: vi.fn().mockResolvedValue({ running: true }),
  requestLocalExecutor: vi.fn(),
}))

function limit(limitId: string, usedPercent: number): CodexRateLimitSnapshot {
  return {
    limitId,
    limitName: null,
    primary: { usedPercent, windowDurationMins: 300, resetsAt: 42 },
    secondary: null,
  }
}

it('reuses confirmed catalog auth and discards a quota response when the account changes', async () => {
  const old = observeLocalQuotaCapability('codex')
  old({ available: true, scope: 'previous' })
  const request = vi.mocked(requestLocalExecutor)
  request.mockImplementationOnce(async () => {
    observeLocalQuotaCapability('codex')({ available: false, scope: null })
    return { rateLimits: limit('codex', 10) }
  })
  expect((await getLocalCodexUsageDisplay()).status).toBe('none')
  old({ available: true, scope: 'previous' })
  expect((await getLocalCodexUsageDisplay()).status).toBe('none')
  observeLocalQuotaCapability('codex')(null)
  expect((await getLocalCodexUsageDisplay()).status).toBe('none')
  expect(request.mock.calls.map(([method]) => method)).toEqual(['runtime.codex.rate_limits.read'])
})

it('only reads subscription limits when the current credentials support them', async () => {
  const request = vi.mocked(requestLocalExecutor)
  request.mockResolvedValueOnce({
    success: true,
    stdout: { exists: true, quota_available: false, catalog_scope: 'api-key' },
  })
  await codexUsageService.getUsageAvailability!()
  expect((await getLocalCodexUsageDisplay()).status).toBe('none')

  request.mockResolvedValueOnce({
    success: true,
    stdout: { exists: true, quota_available: true, catalog_scope: 'subscription' },
  })
  await codexUsageService.getUsageAvailability!()
  request.mockResolvedValueOnce({ rateLimits: limit('codex', 10) })
  expect((await getLocalCodexUsageDisplay()).windows[0].percent).toBe(90)
})

it('keeps account discovery when a later picker is cancelled and rechecks on explicit refresh', async () => {
  const request = vi.mocked(requestLocalExecutor)
  const subscription = { exists: true, quota_available: true, catalog_scope: 'active' }
  request.mockResolvedValueOnce({ success: true, stdout: subscription })
  const discovery = codexUsageService.getUsageAvailability!()
  const picker = new AbortController()
  const publish = observeLocalQuotaCapability('codex', picker.signal)
  picker.abort()
  publish({ available: false, scope: null })
  expect(await discovery).toEqual({ available: true, scope: 'active' })

  request.mockResolvedValueOnce({ success: true, stdout: subscription })
  request.mockResolvedValueOnce({ rateLimits: limit('codex', 20) })
  const refreshed = await codexUsageService.getUsageDisplay({ readOnly: false })
  expect(refreshed.windows[0].percent).toBe(80)
  request.mockResolvedValueOnce({
    success: true,
    stdout: { exists: true, quota_available: false, catalog_scope: 'api-key' },
  })
  expect((await codexUsageService.getUsageDisplay({ readOnly: false })).status).toBe('none')
  expect((await getLocalCodexUsageDisplay()).status).toBe('none')
})

it('keeps the shared Codex summary first and shows independent limits including zero remaining', () => {
  const display = formatCodexUsageDisplay({
    rateLimits: limit('codex', 40),
    rateLimitsByLimitId: {
      'other-model': { ...limit('other-model', 100), limitName: ' Other Model ' },
      codex: limit('codex', 25),
      invalid: limit('invalid', Number.NaN),
    },
  })

  expect(display.trayTitle).toBe('5h 75%\n7d --')
  expect(display.windows.map(window => window.percent)).toEqual([75, null])
  expect(display.groups).toMatchObject([
    { id: 'codex', title: 'Codex', windows: [{ percent: 75 }] },
    {
      id: 'other-model',
      title: 'Other Model',
      windows: [{ percent: 0, value: '0%', resetsAt: 42 }],
    },
  ])
})

it('identifies a standalone model once and leaves a shared-only response ungrouped', () => {
  const display = formatCodexUsageDisplay({
    rateLimits: limit('other-model', 45),
    rateLimitsByLimitId: { 'other-model': limit('other-model', 45) },
  })
  expect(display.groups).toMatchObject([{ id: 'other-model', title: 'other-model' }])
  expect(formatCodexUsageDisplay({ rateLimits: limit('codex', 50) }).groups).toBeUndefined()
})

it('keeps the remaining Codex quota when a model does not report a standard window length', () => {
  const display = formatCodexUsageDisplay({
    rateLimits: {
      ...limit('codex', 0),
      primary: { usedPercent: 20, windowDurationMins: null, resetsAt: 42 },
      secondary: { usedPercent: 100, windowDurationMins: 60, resetsAt: 90 },
    },
  })
  expect(display.status).toBe('available')
  expect(display.windows).toMatchObject([
    { label: 'primary', value: '80%', resetsAt: 42 },
    { label: '60m', value: '0%', resetsAt: 90 },
  ])
  expect(display.trayTitle).toBe('5h --\n7d --')
})
