// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useBotAccountAccess } from './index'
import type { Options } from './BotAccessPanel'

it('requires fresh confirmation if another administrator changed the owner meanwhile', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const bot = { id: 1, user_name: 'build-bot', owner_id: 2, auth_source: 'bot' }
  const recipient = { id: 3, user_name: 'maintenance' }
  const actor = { id: 4, user_name: 'admin' }
  const members = { items: [recipient], next_cursor: null }
  const client: Options['client'] = {
    get: vi
      .fn<Options['client']['get']>()
      .mockResolvedValueOnce({ ...members, owner: { id: 2, user_name: 'owner' } })
      .mockResolvedValueOnce({ ...members, owner: { id: 5, user_name: 'replacement' } }),
    post: vi.fn().mockRejectedValue(Object.assign(new Error(), { status: 409 })),
    put: vi.fn(),
    delete: vi.fn(),
  }
  function Accounts() {
    const access = useBotAccountAccess({
      actor,
      client,
      isAdmin: true,
      locale: 'en',
      onAccessChanged: vi.fn(),
    })
    return access.panel ?? access.manage(bot, false)
  }

  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const control = (id: string) => node.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
  try {
    await act(async () => root.render(<Accounts />))
    await act(async () => control('bot-manage-1')!.click())
    await act(async () => control('bot-maintainer-transfer-3')!.click())
    expect(control('bot-current-owner')?.textContent).toContain('owner')
    await act(async () => control('bot-transfer-confirm')!.click())
    expect(control('bot-current-owner')?.textContent).toContain('replacement')
    expect(control('bot-transfer-confirm')).toBeNull()
    expect(node.querySelector('[role=alert]')?.textContent).toContain('owner changed')
  } finally {
    await act(async () => root.unmount())
    node.remove()
  }
})
