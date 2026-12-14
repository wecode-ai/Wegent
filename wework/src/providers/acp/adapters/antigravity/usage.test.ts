import { describe, expect, it, vi } from 'vitest'
import {
  formatAntigravityUsageDisplay,
  getAntigravityUsageDisplay,
  isAntigravityUsageAvailable,
} from './usage'

describe('antigravity usage formatting and availability', () => {
  it('normalizes model group titles and orders 5h before weekly windows', () => {
    const display = formatAntigravityUsageDisplay({
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.8584,
              resetsAt: 1797717571,
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 0.5152,
              resetsAt: 1797233421,
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 1,
              resetsAt: null,
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1.25,
            },
          ],
        },
      ],
    })

    expect(display.status).toBe('available')
    expect(display.groups).toHaveLength(2)
    expect(display.groups?.[0]?.title).toBe('Gemini')
    expect(
      display.groups?.[0]?.windows.map(item => [item.label, item.value, item.resetsAt])
    ).toEqual([
      ['5h', '52%', 1797233421],
      ['weekly', '86%', 1797717571],
    ])
    expect(display.groups?.[1]?.title).toBe('Claude / GPT')
    expect(
      display.groups?.[1]?.windows.map(item => [item.label, item.value, item.resetsAt])
    ).toEqual([
      ['5h', '100%', null],
      ['weekly', '100%', null],
    ])
  })

  it('checks quota availability via O(1) checkOnly RPC without listing all providers', async () => {
    const unavailable = vi.fn().mockResolvedValue({ available: false })
    expect(await isAntigravityUsageAvailable(unavailable, true)).toBe(false)
    expect(unavailable).toHaveBeenCalledWith('runtime.runner.acp_provider.usage', {
      checkOnly: true,
    })

    const signedIn = vi.fn().mockResolvedValue({ available: true })
    expect(await isAntigravityUsageAvailable(signedIn, true)).toBe(true)
    expect(await isAntigravityUsageAvailable(signedIn, false)).toBe(false)
  })

  it('reads usage through runtime.runner.acp_provider.usage', async () => {
    const request = vi.fn().mockResolvedValue({
      groups: [
        {
          name: 'Gemini Models',
          buckets: [{ id: 'g-5h', window: '5h', remainingFraction: 0.42 }],
        },
      ],
    })
    const usage = await getAntigravityUsageDisplay(request)
    expect(request).toHaveBeenCalledWith('runtime.runner.acp_provider.usage')
    expect(usage.groups?.[0]?.windows[0]?.value).toBe('42%')
  })
})
