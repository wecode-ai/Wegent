import type { WebContents } from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { EmbeddedBrowserManager } from './embedded-browser-manager.js'

test('a timed clear revokes only removed grants, respecting defaults, overrides and one-time access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-permissions-'))
  let cleared = 0
  const manager = new EmbeddedBrowserManager(directory, event => {
    if (event.type === 'site-rules-cleared') cleared++
  })
  const first = 'https://first.test'
  const second = 'https://second.test'
  const third = 'https://third.test'
  const hour = 3_600_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10 * hour - 1)
  const revoked: string[] = []
  try {
    await manager.setSiteRule({ origin: '*', permission: 'microphone', decision: 'block' })
    await manager.setSiteRule({ origin: first, permission: 'camera', decision: 'ask' })
    await manager.setSiteRule({ origin: second, permission: 'microphone', decision: 'allow' })
    await manager.setSiteRule({ origin: '*', permission: 'download', decision: 'ask' })
    await manager.setSiteRule({ origin: first, permission: 'download', decision: 'allow' })
    clock.mockReturnValue(10 * hour)
    await manager.setSiteRule({ origin: second, permission: 'download', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'download', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'browse', decision: 'block' })
    await manager.setSiteRule({ origin: '*', permission: 'camera', decision: 'allow' })
    await manager.setSiteRule({ origin: first, permission: 'microphone', decision: 'allow' })
    await manager.setSiteRule({ origin: third, permission: 'microphone', decision: 'ask' })
    for (const origin of [first, second, third]) {
      const label = new URL(origin).hostname
      const page = Object.assign(new FakeWebContents(), {
        isCurrentlyAudible: () => false,
        isAudioMuted: () => false,
        send: (channel: string, device: string) => {
          if (channel === 'wework:browser-revoke-device') revoked.push(label + '/' + device)
        },
      })
      manager.attach(label, page as unknown as WebContents)
      await manager.open({
        label,
        url: origin,
        visible: false,
        navigateExisting: true,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
      })
      page.commitUrl(origin + '/meeting')
      manager.setMediaActivity(page.id, true, true)
    }

    clock.mockReturnValue(11 * hour)
    await expect(manager.clearData(['permissions', 'cookies'], 'hour')).rejects.toThrow(
      /time range/
    )
    expect(manager.profile.rule(first, 'microphone')).toBe('allow')
    expect(revoked).toEqual([])
    const hosts = new Set([first, second])
    expect(manager.profile.allowsDownloadFrom(hosts)).toBe(true)
    expect(manager.profile.allowsDownloadFrom(new Set([...hosts, third]))).toBe(false)
    await manager.clearData(['permissions'], 'hour')
    expect(cleared).toBe(1)
    expect(manager.profile.allowsDownloadFrom(hosts)).toBe(false)
    expect(manager.profile.allowsDownloadFrom(new Set([first]))).toBe(true)
    expect(revoked.sort()).toEqual([
      'first.test/microphone',
      'second.test/camera',
      'third.test/camera',
      'third.test/microphone',
    ])
    expect(manager.profile.rule(first, 'camera')).toBe('ask')
    expect(manager.profile.rule(first, 'microphone')).toBe('block')
    expect(manager.profile.rule(second, 'camera')).toBe('inherit')
    expect(manager.profile.rule(second, 'microphone')).toBe('allow')
    expect(manager.profile.rule(third, 'microphone')).toBe('block')

    const generation = manager.profile.version
    revoked.length = 0
    const clearing = manager.clearData(['downloads', 'permissions'], 'hour')
    await manager.setSiteRule({ origin: second, permission: 'upload', decision: 'block' })
    await clearing
    expect(manager.profile.rule(second, 'upload')).toBe('block')
    expect(manager.profile.version).toBe(generation + 1)
    expect(cleared).toBe(1)
    expect(revoked).toEqual([])
  } finally {
    clock.mockRestore()
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('retains wildcard rules in cache after evaluating more than 512 distinct origins', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-profile-lru-'))
  const manager = new EmbeddedBrowserManager(directory)
  try {
    await manager.setSiteRule({ origin: '*', permission: 'download', decision: 'block' })
    expect(manager.profile.rule('https://origin-0.test', 'download')).toBe('block')
    const many = Array.from({ length: 600 }, (_, i) => `https://origin-${i}.test`)
    for (const origin of many) {
      expect(manager.profile.rule(origin, 'download')).toBe('block')
    }
    expect(manager.profile.rule('https://origin-599.test', 'download')).toBe('block')
  } finally {
    await manager.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
