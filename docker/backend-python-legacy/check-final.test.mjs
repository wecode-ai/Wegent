// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import test from 'node:test'
import { checkFinal } from './check-final.mjs'

const image = 'ghcr.io/example/archive'

function check(response) {
  return checkFinal(image, 'actor', 'test', async url => {
    if (url instanceof URL) {
      assert.equal(url.searchParams.get('scope'), 'repository:example/archive:pull,push')
      return Response.json({ token: 'test' })
    }
    assert.equal(url, 'https://ghcr.io/v2/example/archive/manifests/final')
    return response
  })
}

test('only explicit registry absence allows publication', async () => {
  for (const code of ['MANIFEST_UNKNOWN', 'NAME_UNKNOWN']) {
    await check(Response.json({ errors: [{ code }] }, { status: 404 }))
  }
})

test('existing tags, registry errors and ambiguous responses block publication', async () => {
  await assert.rejects(check(Response.json({})), /already exists/)
  for (const status of [401, 403, 404, 429, 500]) {
    await assert.rejects(check(Response.json({}, { status })), /Cannot confirm/)
  }
  await assert.rejects(check(new Response('Not Found', { status: 404 })), SyntaxError)
  await assert.rejects(
    checkFinal(image, 'actor', 'test', async () => new Response(null, { status: 404 })),
    /authorization failed/
  )
})
