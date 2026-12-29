// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { test } from 'node:test'
test('Restart restores login, concurrent refresh rotates once, revocation clears it', async (t) => {
  const { sessionStore } = await import('./session.mjs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(tmpdir() + '/capsule-test-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let count = 0
  const open = () =>
    sessionStore(
      'preview',
      'app',
      async (_, fields) => {
        count++
        if (count === 2) return Response.json({ error: 'invalid_grant' }, { status: 400 })
        assert.equal(fields.refresh_token, 'first')
        return Response.json({ access_token: 'second', refresh_token: 'rotated', expires_in: 3600 })
      },
      dir,
    )
  const first = open()
  first.set('session', {
    tokens: { refresh_token: 'first' },
    until: Date.now() + 60000,
    accessUntil: 0,
  })
  first.close()
  const second = open()
  const results = await Promise.all([second.active('session'), second.active('session')])
  assert.equal(count, 1)
  assert.equal(results[1].tokens.access_token, 'second')
  assert.equal(second.get('session').tokens.refresh_token, 'rotated')
  second.set('session', { ...results[0], accessUntil: 0 })
  assert.equal(await second.active('session'), undefined)
  assert.equal(second.get('session'), undefined)
  second.close()
})
