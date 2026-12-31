// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { apiClient } from '@/apis/client'
import {
  accountDraftKey,
  exitImpersonation,
  getSessionTokenSnapshot,
  getToken,
  hasBrowserImpersonationActor,
  loginWithOidcToken,
  removeToken,
  setToken,
  userApis,
} from '@/apis/user'

jest.mock('@/config/paths', () => ({ paths: { chat: { getHref: () => '#chat' } } }))

function jwt(claims: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify({ exp: 4102444800, ...claims })).toString('base64url')
  return `header.${payload}.signature`
}

const actor = { id: 31, user_name: '所有者' }
const delegated = jwt({
  sub: '机器人',
  user_id: 41,
  act: { sub: actor.user_name, user_id: actor.id },
})

describe('user token cookie synchronization', () => {
  beforeEach(() => {
    localStorage.clear()
    removeToken()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    removeToken()
  })

  test('restores the original subject-only login after an identity switch without sharing it with stale requests', async () => {
    const original = jwt({ sub: actor.user_name })
    setToken(original)
    const draft = accountDraftKey('task-1')
    jest.spyOn(apiClient, 'post').mockResolvedValue({ access_token: delegated })
    await userApis.impersonate(41, actor)
    expect(getSessionTokenSnapshot()).toBe(delegated)
    expect(hasBrowserImpersonationActor()).toBe(true)
    expect(accountDraftKey('task-1')).not.toBe(draft)
    expect(document.cookie).toContain(`auth_token=${delegated}`)
    expect(() => getToken()).toThrow('Account changed')
    expect(exitImpersonation(delegated)).toBe(true)
    expect(hasBrowserImpersonationActor()).toBe(false)
    expect(getToken()).toBe(original)
    expect(accountDraftKey('task-1')).toBe(draft)
    expect(document.cookie).toContain(`auth_token=${original}`)
  })

  test('a desktop handoff gives the embedded page only the temporary identity', async () => {
    await loginWithOidcToken(delegated)
    expect(getToken()).toBe(delegated)
    expect(hasBrowserImpersonationActor()).toBe(false)
  })

  test('ignores an exchange response that arrives after the actor signed out', async () => {
    setToken(jwt({ sub: actor.user_name, user_id: actor.id }))
    jest.spyOn(apiClient, 'post').mockResolvedValue({ access_token: delegated })
    const exchange = userApis.impersonate(41, actor)
    removeToken()
    await expect(exchange).rejects.toThrow('Invalid impersonation session')
    expect(getSessionTokenSnapshot()).toBeNull()
    expect(document.cookie).not.toContain('auth_token=')
  })

  test('a stale expiry callback cannot restore credentials after another account has logged in', async () => {
    const replacement = jwt({ sub: 'another', user_id: 42 })
    setToken(jwt({ sub: actor.user_name, user_id: actor.id }))
    jest.spyOn(apiClient, 'post').mockResolvedValue({ access_token: delegated })
    await userApis.impersonate(41, actor)
    setToken(replacement)
    expect(exitImpersonation(delegated)).toBe(false)
    expect(getToken()).toBe(replacement)
  })

  test('restores a missing cookie from a local storage session', () => {
    const payload = btoa(JSON.stringify({ exp: 4102444800 }))
    const token = `header.${payload}.signature`
    localStorage.setItem('auth_token', token)

    expect(document.cookie).not.toContain('auth_token=')

    expect(getToken()).toBe(token)
    expect(document.cookie).toContain(`auth_token=${encodeURIComponent(token)}`)
  })
})
