import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import type { LocalRuntime } from '@/services/localRuntime'
import type { RuntimeApi } from '@/services/runtimeApi'
import { SidebarQuota } from './SidebarQuota'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('react-native', () => ({
  View: 'View',
  useWindowDimensions: () => ({ width: 320 }),
  ScrollView: 'ScrollView',
  StyleSheet: { create: (value: unknown) => value },
}))
vi.mock('react-native-paper', () => ({ Text: 'Text', useTheme: () => ({ colors: {} }) }))
vi.mock('./errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))

it('retries each quota independently and drops stale Codex usage after an account switch', async () => {
  const get = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ data: { remaining: 0 } })
  const api = { collaborationTransport: () => ({ get }) } as unknown as RuntimeApi
  let accounts: { activeAccountId: string } | undefined
  let notify = () => {}
  let finish: (value: unknown) => void = () => {}
  const pending = new Promise(resolve => {
    finish = resolve
  })
  const request = vi
    .fn()
    .mockResolvedValueOnce({ accountUsageReady: true })
    .mockRejectedValueOnce(new Error('rate limits unavailable'))
    .mockResolvedValueOnce({ accountUsageReady: true })
    .mockResolvedValueOnce({
      rateLimits: {
        primary: { windowDurationMins: 10080, usedPercent: 20 },
        secondary: { windowDurationMins: 300, usedPercent: 100 },
      },
    })
    .mockResolvedValueOnce({ accountUsageReady: true })
    .mockReturnValueOnce(pending)
  const phone = {
    status: { state: 'running', generation: 1 },
    onStatus: () => () => {},
    subscribeAccount: (listener: () => void) => {
      notify = listener
      return () => {}
    },
    accounts: () => accounts,
    activeAccountType: () => (accounts?.activeAccountId === 'key' ? 'apikey' : 'chatgpt'),
    readAccounts: async () => {
      accounts = { activeAccountId: 'one' }
      notify()
    },
    request,
  } as unknown as LocalRuntime
  let view!: ReactTestRenderer
  await act(async () => {
    view = create(<SidebarQuota api={api} phone={phone} />)
  })
  expect(get).toHaveBeenCalledTimes(1)
  await act(async () =>
    view.root.findByProps({ testID: 'sidebar-codex-quota-error' }).props.onRetry()
  )
  expect(get).toHaveBeenCalledTimes(1)
  const codex = view.root.findByProps({ testID: 'sidebar-codex-quota' })
  expect(
    codex.findAll(node => typeof node.props.children === 'string').map(node => node.props.children)
  ).toEqual(['Codex 剩余', '5h', '0%', '7d', '80%'])
  await act(async () =>
    view.root.findByProps({ testID: 'sidebar-cloud-quota-error' }).props.onRetry()
  )
  expect(view.root.findByProps({ children: '¥0' })).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(4)
  await act(async () => {
    accounts = { activeAccountId: 'two' }
    notify()
  })
  await act(async () => {
    view.update(<SidebarQuota api={api} phone={null} />)
  })
  await act(async () => {
    view.update(<SidebarQuota api={api} phone={phone} />)
  })
  await act(async () => {
    accounts = { activeAccountId: 'key' }
    notify()
  })
  await act(async () => {
    finish({ rateLimits: { primary: { windowDurationMins: 300, usedPercent: 1 } } })
  })
  expect(view.root.findAllByProps({ testID: 'sidebar-codex-quota' })).toHaveLength(0)
  expect(request).toHaveBeenCalledTimes(6)
  await act(async () => view.unmount())
})
