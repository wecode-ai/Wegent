import { describe, expect, it, vi } from 'vitest'
import { formatAntigravityUsageDisplay, isAntigravityUsageAvailable } from './usage'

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

  it('distinguishes unavailable accounts from availability check failures', async () => {
    const unavailable = vi.fn().mockResolvedValue({ available: false })
    expect(await isAntigravityUsageAvailable(unavailable, true)).toBe(false)
    expect(unavailable).toHaveBeenCalledWith('runtime.runner.acp_provider.usage', {
      checkOnly: true,
    })

    const signedIn = vi.fn().mockResolvedValue({ available: true })
    expect(await isAntigravityUsageAvailable(signedIn, true)).toBe(true)
    expect(await isAntigravityUsageAvailable(signedIn, false)).toBe(false)

    const failed = vi.fn().mockRejectedValue(new Error('executor unreachable'))
    await expect(isAntigravityUsageAvailable(failed, true)).rejects.toThrow('executor unreachable')
  })
})
