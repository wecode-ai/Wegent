import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { updateDiscoveryHistory } from './discovery-history.js'

it('serializes simultaneous impressions and persists cooldowns per account and capability', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-discovery-'))
  const update = (
    source: string,
    days: number,
    dismiss = false,
    account = 'alice',
    id = 'multi_device'
  ) => updateDiscoveryHistory(root, account, id, source, dismiss, days * 86_400_000)
  try {
    expect(await Promise.all([update('first', 1), update('second', 1)])).toEqual([true, false])
    expect(await update('first', 1, true)).toBe(true)
    expect(await update('second', 30)).toBe(false)
    expect(await update('first', 1, false, 'bob')).toBe(true)
    expect(await update('first', 7, false, 'alice', 'other')).toBe(false)
    expect(await update('first', 31)).toBe(false)
    expect(await update('second', 31)).toBe(true)
    expect(await update('first', 32, true)).toBe(false)
    expect(await update('third', 44)).toBe(false)
    expect(await update('third', 45)).toBe(true)
    expect(await update('fourth', 90)).toBe(false)

    // A second window can show a tip while the first one is still open.
    expect(await update('second', 15, false, 'bob')).toBe(true)
    expect(await update('unknown', 16, true, 'bob')).toBe(false)
    expect(await update('first', 17, true, 'bob')).toBe(true)
    expect(await update('first', 18, true, 'bob')).toBe(false)
    expect(await update('third', 46, false, 'bob')).toBe(false)
    expect(await update('third', 47, false, 'bob')).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
