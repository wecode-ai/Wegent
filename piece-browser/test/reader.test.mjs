// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvals, readPage } from '../profiles/approvals.mjs'
import { destination, settings, loadProfile } from '../policy.mjs'
import { LoginRequired, OwnerMismatch, personalSession } from '../service.mjs'

const headers = ['编号', '分类', '状态', '申请人', '更新时间']
const row = ['101', '示例', '待审批', '测试用户', '2026-02-02 01:02:03']
function snapshot(filter, rows = [row], total = 1) {
  return {
    selected: true,
    title: '审批示例',
    owner: '测试账号',
    filter,
    current: 1,
    rows,
    headers,
    counter: '共 ' + total + ' 条',
    size: '20条/页',
  }
}

test('reject identity and layout changes, stale filters, false empty pages and extra arguments', () => {
  const query = approvals.parse(new URLSearchParams('page=1&status=pending'))
  const read = view => readPage(view, '测试账号', query)
  const result = snapshot('待审批')
  assert.deepEqual(read(result).rows, [row])
  assert.throws(() => readPage(result, '其他人', query), OwnerMismatch)
  assert.throws(() => read({ ...result, headers: headers.toReversed() }))
  assert.equal(read(snapshot('全部')), undefined)
  assert.equal(read({ ...result, loading: true }), undefined)
  assert.equal(read(snapshot('待审批', [row], 3)), undefined)
  const empty = snapshot('待审批', [], 0)
  assert.equal(read(empty), undefined)
  assert.equal(read({ ...empty, completedEmpty: true }).total, 0)
  for (const suffix of ['&page=1', '&owner=other', '&url=https://other.invalid', '&status=pending'])
    assert.throws(() => approvals.parse(new URLSearchParams('page=1&status=pending' + suffix)))
})

test('expiry clears only the rejected session and disconnect invalidates a late read', async () => {
  const session = personalSession()
  const signal = new AbortController().signal
  const late = Promise.withResolvers()
  const old = { query: () => late.promise, close() {} }
  session.replace(old)
  const pending = session.read({}, signal)
  const active = {
    query: async () => {
      throw new LoginRequired()
    },
    close() {},
  }
  session.replace(active)
  late.resolve({ state: 'ready' })
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(session.selected(), active)
  assert.deepEqual(await session.read({}, signal), { state: 'login_required' })
  assert.equal(session.selected(), undefined)
})

test('only a private sign-in window may follow an approved login redirect', () => {
  const env = {
    PIECE_BROWSER_ORIGIN: 'https://work.example.com',
    PIECE_BROWSER_LOGIN_ORIGINS: 'https://login.example.com',
    PIECE_BROWSER_SOCKET: '/private/browser.sock',
    PIECE_BROWSER_OWNER_LABEL: 'owner',
  }
  const config = settings(env, approvals)
  const check = (url, interactive = false, method = 'GET', resourceType = 'mainFrame') =>
    destination(config, { url, method, resourceType }, interactive)
  assert.equal(check(config.entry.href), 'allow')
  assert.equal(check('https://login.example.com/auth', true), 'allow')
  assert.equal(check('https://login.example.com/auth'), 'expired')
  assert.equal(check('https://login.example.com/auth', false, 'GET', 'xhr'), 'expired')
  assert.equal(check('https://login.example.com.untrusted.invalid', true), 'deny')
  assert.equal(check('https://work.example.com/', false, 'DELETE', 'xhr'), 'deny')
  assert.equal(check('file:///tmp/example', true), 'deny')
  assert.throws(() =>
    settings({ ...env, PIECE_BROWSER_ORIGIN: 'http://work.example.com' }, approvals)
  )
})

test('the deployment selects a local browser profile, never a remote module', async () => {
  assert.equal(await loadProfile({}), approvals)
  for (const file of ['https://example.test/a.mjs', '../profile.mjs', '']) {
    await assert.rejects(loadProfile({ PIECE_BROWSER_PROFILE: file }), /absolute profile path/)
  }
})
