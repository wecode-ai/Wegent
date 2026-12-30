// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { publish } from '../../../../piece-runtime/import.mjs'
import { loadBundle } from '../../../../piece-runtime/load.mjs'
import { buildPiece } from '../build.mjs'
import { decodePage, parseQuery } from '../src/schema.mjs'

const row = ['41', '权限申请', '待审批', '测试用户', '2026-09-12 13:14:15']
const page = { state: 'ready', filter: '待审批', total: 2, page: 1, pageSize: 1, rows: [row] }

test('the published action distinguishes a site sign-in prompt from an invalid personal key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'approval-piece-'))
  t.after(() => rm(dir, { recursive: true }))
  await buildPiece('approvals.test', dir)
  const review = JSON.parse(await readFile(join(dir, 'review.json'), 'utf8'))
  const release = publish(dir, review, join(dir, 'library'))
  const bytes = await readFile(join(dir, 'library', release.digest + '.cjs'))
  const action = loadBundle(bytes).getAction('list_approvals')
  const context = { auth: { type: 'SECRET_TEXT', secret_text: 'test-key' }, propsValue: {} }
  const replies = [
    Response.json(page),
    Response.json({ state: 'login_required' }),
    new Response(null, { status: 401 }),
  ]
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, 'https://approvals.test/v1/me/approvals?status=pending&page=1')
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Authorization, 'Bearer test-key')
    return replies.shift()
  })
  const ready = await action.run(context)
  assert.deepEqual(ready, {
    state: 'ready',
    filter: '待审批',
    page: 1,
    total: 2,
    hasMore: true,
    items: [
      { id: '41', type: '权限申请', status: '待审批', applicant: '测试用户', updatedAt: row[4] },
    ],
  })
  const prompt = await action.run(context)
  assert.deepEqual(prompt, {
    state: 'login_required',
    message: '请本人在专属浏览器重新登录站点，确认后再次查询。',
  })
  const fields = new Set(Object.keys({ ...ready, ...prompt }))
  assert.deepEqual(new Set(review.outputs.list_approvals), fields)
  await assert.rejects(action.run(context), /unavailable/)
})

test('deny inconsistent pages, malformed login responses and invalid filters', () => {
  const query = parseQuery({})
  const records = Array.from({ length: 129 }, (_, i) => [String(i), ...row.slice(1)])
  const full = size => ({ ...page, total: size, pageSize: size, rows: records.slice(0, size) })
  assert.equal(decodePage(full(128), query).items.length, 128)
  assert.throws(() => decodePage(full(129), query))
  assert.throws(() => parseQuery({ status: 'unknown' }))
  assert.throws(() => parseQuery({ page: 1.5 }))
  assert.throws(() => decodePage({ state: 'login_required', rows: [] }, query))
  assert.throws(() => decodePage({ ...page, rows: [] }, query))
  assert.throws(() => decodePage({ ...page, rows: [row, row], pageSize: 2 }, query))
  assert.throws(() => decodePage({ ...page, filter: '已驳回' }, parseQuery({ status: 'rejected' })))
  const all = decodePage(
    { ...page, filter: '全部', page: 2 },
    parseQuery({ status: 'all', page: 2 })
  )
  assert.equal(all.hasMore, false)
})
