// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compileReview, inspect, publish } from '../import.mjs'

const piece = name => 'node_modules/@activepieces/piece-' + name

test('only reviewed read-only actions, scalar inputs and declared auth choices can be released', () => {
  const catalog = inspect(piece('github'))
  const review = {
    ...catalog.review,
    tools: ['get_repository'],
    auth: { type: 'SECRET_TEXT' },
    host: 'api.github.com',
    outputs: { get_repository: ['id', 'full_name'] },
  }
  const compile = change => compileReview(catalog, { ...review, ...change })
  const { info } = compile({})
  assert.deepEqual(info.tools[0].inputSchema.required, ['owner', 'repo'])
  assert.deepEqual(info.fields, ['token'])
  assert.equal(info.oauth, false)
  assert.equal(compile({ auth: { type: 'OAUTH2' } }).info.oauth, true)
  const app = catalog.auth.find(option => option.type === 'CUSTOM_AUTH')
  assert.match(app.unsupported, /Private-key/)
  assert.throws(() => compile({ auth: { type: 'CUSTOM_AUTH' } }), /Private-key/)
  for (const change of [
    { auth: undefined },
    { auth: { type: 'BASIC_AUTH' } },
    { auth: { type: 'SECRET_TEXT', token: 'never-embed' } },
    { tools: ['create_issue_comment_ai'], outputs: { create_issue_comment_ai: ['id'] } },
    { tools: ['find_branch'], outputs: { find_branch: ['result'] } },
    { tools: ['get_repository', 'get_repository'] },
    { host: 'https://api.github.com/path' },
    { host: '*.github.com' },
    { method: 'DELETE' },
    { inputs: { get_repository: ['repo'] } },
    { inputs: { get_repository: { repo: { pattern: '.*' } } } },
    { outputs: {} },
    { outputs: { get_repository: ['owner.email'] } },
    { outputs: { get_repository: ['__proto__'] } },
  ])
    assert.throws(() => compile(change))
})

test('publishing binds reviewed bytes and policy, never replacing an existing artifact', t => {
  const library = mkdtempSync(join(tmpdir(), 'piece-publish-'))
  t.after(() => rmSync(library, { recursive: true }))
  const { review } = inspect(piece('math-helper'))
  const release = change =>
    publish(piece('math-helper'), { ...review, tools: ['addition_math'], ...change }, library)
  for (const key of ['piece', 'version', 'bundleSha256']) {
    assert.throws(() => release({ [key]: undefined }), /Missing/)
  }
  assert.throws(() => release({ version: '9.9.9' }), /version/)
  assert.throws(() => release({ bundleSha256: '0'.repeat(64) }), /changed/)
  assert.deepEqual(readdirSync(library), [])
  const first = release({})
  assert.deepEqual(release({}), first)
  const second = release({ tools: ['subtraction_math'] })
  assert.notEqual(first.digest, second.digest)
  const base = join(library, first.digest)
  const original = readFileSync(base + '.json')
  writeFileSync(base + '.cjs', 'damaged')
  assert.throws(() => release({}), /different bytes/)
  assert.equal(readFileSync(base + '.cjs', 'utf8'), 'damaged')
  assert.deepEqual(readFileSync(base + '.json'), original)
  assert.equal(readdirSync(library).length, 4)
})
