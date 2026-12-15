import { describe, expect, it, vi } from 'vitest'
import { formatAntigravityUsageDisplay, getAntigravityUsageAvailability } from './usage'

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

    const empty = formatAntigravityUsageDisplay({ groups: [] })
    expect(empty.status).toBe('none')
    expect(empty.groups).toEqual([])
    expect(empty.windows).toEqual([])
  })

  it('returns account scope for signed-in accounts and hides on unavailable or failed checks', async () => {
    const unavailable = vi.fn().mockResolvedValue({ available: false, scope: null })
    expect(await getAntigravityUsageAvailability(unavailable, true)).toEqual({
      available: false,
      scope: null,
    })
    expect(unavailable).toHaveBeenCalledWith('runtime.runner.acp_provider.usage', {
      checkOnly: true,
    })

    const signedIn = vi.fn().mockResolvedValue({ available: true, scope: 'rev-a:gen-1' })
    expect(await getAntigravityUsageAvailability(signedIn, true)).toEqual({
      available: true,
      scope: 'rev-a:gen-1',
    })
    expect(await getAntigravityUsageAvailability(signedIn, false)).toEqual({
      available: false,
      scope: null,
    })

    const failed = vi.fn().mockRejectedValue(new Error('executor unreachable'))
    expect(await getAntigravityUsageAvailability(failed, true)).toEqual({
      available: false,
      scope: null,
    })
  })
})
