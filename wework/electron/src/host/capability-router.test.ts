import { describe, expect, test, vi } from 'vitest'
import {
  HOST_CAPABILITIES,
  HostCapabilityError,
  HostCapabilityRouter,
} from './capability-router.js'

describe('HostCapabilityRouter', () => {
  test('keeps route ownership in the host from launch through stop', () => {
    expect(HOST_CAPABILITIES).toContain('smartApps.start')
    expect(HOST_CAPABILITIES.filter(name => name.startsWith('smartApps.store'))).toEqual([])
    expect(HOST_CAPABILITIES).toContain('smartApps.startResult')
    expect(HOST_CAPABILITIES).toContain('smartApps.stop')
    expect(HOST_CAPABILITIES.filter(name => name.startsWith('smartApps.take'))).toEqual([])
  })

  test('dispatches only explicitly granted capabilities', async () => {
    const router = new HostCapabilityRouter()
    const handler = vi.fn(async params => ({ echoed: params.value }))
    router.register('window.getState', handler)
    router.grant('@wegent/dsh-app-wework', ['window.getState'])

    await expect(
      router.invoke('@wegent/dsh-app-wework', 'window.getState', { value: 1 })
    ).resolves.toEqual({ echoed: 1 })
    await expect(router.invoke('@third-party/app', 'window.getState', {})).rejects.toMatchObject<
      Partial<HostCapabilityError>
    >({
      code: 'capability_denied',
    })
    await expect(
      router.invoke('@wegent/dsh-app-wework', 'process.spawn', {})
    ).rejects.toMatchObject<Partial<HostCapabilityError>>({
      code: 'unknown_capability',
    })
    expect(handler).toHaveBeenCalledOnce()
  })
})
