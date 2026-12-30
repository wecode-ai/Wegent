// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pieceInfo, toolsFor } from '../catalog.mjs'
import { inspect, publish } from '../import.mjs'
import { personalDirectory } from '../personal.mjs'
import { bundledDirectory, directoryPath } from '../snapshot.mjs'

const token = 'private-fixture-value'
const auth = { token }
const issue = {
  piece: 'github',
  name: 'get_issue_ai',
  arguments: { owner: 'org', repo: 'demo', issue_number: 21 },
  auth,
}
const ghUrl = 'https://api.github.com/repos/org/demo/issues/21'
const channel = {
  piece: 'slack',
  name: 'slack_get_channel_info',
  arguments: { channel: 'C123' },
  auth,
}
const slackUrl = 'https://slack.com/api/conversations.info'

function run(payload, exchange = {}, library) {
  const simulated = { status: 200, authorization: 'Bearer ' + token, method: 'GET', ...exchange }
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=' + process.cwd(),
      ...(library ? ['--allow-fs-read=' + library] : []),
      '--import',
      './test/provider-http.mjs',
      'worker.mjs',
      ...(library ? [library] : []),
    ],
    {
      env: { PROVIDER_EXCHANGE: JSON.stringify(simulated) },
      input: JSON.stringify(payload),
      timeout: 5000,
      encoding: 'utf8',
    }
  )
  assert.equal(child.status, 0, child.stderr)
  assert.ok(!child.stdout.includes(token) && !child.stderr.includes(token))
  return JSON.parse(child.stdout)
}

test('library credentials use the reviewed AP shape and reject nested secret echoes', async t => {
  const library = await mkdtemp(join(tmpdir(), 'piece-secrets-'))
  t.after(() => rm(library, { recursive: true }))
  const pkg = 'node_modules/@activepieces/piece-slack'
  const policy = {
    ...inspect(pkg).review,
    tools: [channel.name],
    host: 'slack.com',
    method: 'POST',
    auth: { type: 'CUSTOM_AUTH' },
    outputs: { [channel.name]: ['channel'] },
  }
  const publishSlack = review => publish(pkg, review, library)
  const { digest, version } = publishSlack(policy)
  const call = {
    digest,
    version,
    name: channel.name,
    arguments: channel.arguments,
    auth: { botToken: token },
  }
  const exchange = {
    url: slackUrl,
    method: 'POST',
    response: { ok: true, channel: { name: 'demo' } },
  }
  assert.deepEqual(run(call, exchange, library), {
    ok: true,
    result: { channel: { name: 'demo' } },
  })
  assert.deepEqual(run({ ...call, auth }, exchange, library), { ok: false, error: 'unauthorized' })
  const echoed = { ...exchange, response: { ok: true, channel: { name: token } } }
  assert.deepEqual(run(call, echoed, library), { ok: false, error: 'upstream_error' })
  const other = publishSlack({ ...policy, host: 'another.invalid' })
  assert.deepEqual(run({ ...call, digest: other.digest }, exchange, library), {
    ok: false,
    error: 'upstream_error',
  })
})

test('discovery and execution require an approved action and reject malformed parameters', () => {
  assert.deepEqual(toolsFor('constructor'), [])
  assert.equal(pieceInfo('constructor'), undefined)
  const tools = toolsFor('github')
  assert.ok(tools.length > 0 && tools.every(tool => tool.annotations.readOnlyHint))
  assert.equal(
    tools.some(tool => tool.name === 'create_issue_comment_ai'),
    false
  )
  for (const name of ['create_issue_comment_ai', '__proto__']) {
    assert.deepEqual(run({ ...issue, name }), { ok: false, error: 'invalid_request' })
  }
  for (const piece of ['constructor', '../github', ['github']]) {
    assert.deepEqual(run({ ...issue, piece }), { ok: false, error: 'invalid_request' })
  }
  for (const args of [{}, { owner: '..' }, { repo: 'a/b' }, { issue_number: 0 }, { token }]) {
    const input = Object.keys(args).length === 0 ? {} : { ...issue.arguments, ...args }
    assert.deepEqual(run({ ...issue, arguments: input }), { ok: false, error: 'invalid_arguments' })
  }
})

test('bundled actions map credentials, constrain destinations and project provider results', async () => {
  const { offers } = await personalDirectory(bundledDirectory(directoryPath))()
  const updated = '2026-12-26T13:15:05Z'
  const cases = [
    [
      issue,
      ghUrl,
      { title: 'Demo', number: 21, updated_at: updated },
      { title: 'Demo', number: 21, updated_at: updated },
    ],
    [
      { piece: 'gitlab', name: 'get_current_user', arguments: {}, auth },
      'https://gitlab.com/api/v4/user',
      { id: 15, email: 'private@example.invalid' },
      { id: 15 },
    ],
    [
      channel,
      slackUrl,
      { ok: true, channel: { name: 'demo' } },
      { channel: { name: 'demo' } },
      { method: 'POST' },
    ],
    [
      {
        piece: 'notion',
        name: 'notion_get_page',
        arguments: { page_id: 'fa52ac2d38264cc3bddb51331960291a' },
        auth,
      },
      'https://api.notion.com/v1/pages/fa52ac2d38264cc3bddb51331960291a',
      { object: 'page', last_edited_time: updated },
      { object: 'page', last_edited_time: updated },
    ],
    [
      {
        piece: 'jira-cloud',
        name: 'fetch_issue',
        arguments: { issueIdOrKey: 'ABC-14' },
        auth: {
          instanceUrl: 'https://demo.atlassian.net',
          email: 'user@example.invalid',
          apiToken: token,
        },
      },
      'https://demo.atlassian.net/rest/api/3/issue/ABC-14',
      { key: 'ABC-14', fields: { updated } },
      { key: 'ABC-14', fields: { updated } },
      { authorization: 'Basic ' + Buffer.from('user@example.invalid:' + token).toString('base64') },
    ],
    [
      {
        piece: 'google-sheets',
        name: 'sheets_get_spreadsheet',
        arguments: { spreadsheet_id: 'abc' },
        auth,
      },
      'https://sheets.googleapis.com/v4/spreadsheets/abc',
      { spreadsheetId: 'abc', sheets: [] },
      { spreadsheet_id: 'abc', worksheets: [], worksheet_count: 0 },
    ],
  ]
  for (const [payload, url, response, result, extra] of cases) {
    assert.deepEqual(run(payload, { url, response, ...extra }), { ok: true, result }, payload.piece)
    const { item } = offers.get(payload.piece)
    const path = item.tools.find(t => t.name === payload.name).change?.path
    if (path)
      assert.equal(
        path
          .slice(1)
          .split('/')
          .reduce((data, key) => data[key], result),
        updated
      )
  }
})

test('Slack HTTP 200 errors distinguish invalid credentials from denied access', () => {
  for (const [code, error] of [
    ['invalid_auth', 'unauthorized'],
    ['token_revoked', 'unauthorized'],
    ['token_expired', 'unauthorized'],
    ['missing_scope', 'forbidden'],
    ['channel_not_found', 'upstream_error'],
  ]) {
    const response = { ok: false, error: code, detail: token }
    assert.deepEqual(
      run(channel, { url: slackUrl, method: 'POST', response }),
      { ok: false, error },
      code
    )
  }
})

test('credential failures, provider errors and echoed tokens never leak', () => {
  assert.deepEqual(run({ ...issue, auth: {} }), { ok: false, error: 'unauthorized' })
  const foreign = {
    piece: 'jira-cloud',
    name: 'fetch_issue',
    arguments: { issueIdOrKey: 'ABC-14' },
    auth: {
      instanceUrl: 'https://foreign.invalid',
      email: 'user@example.invalid',
      apiToken: token,
    },
  }
  assert.deepEqual(run(foreign), { ok: false, error: 'unauthorized' })
  for (const [status, error] of [
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [200, 'upstream_error'],
  ]) {
    const exchange = { url: ghUrl, status, response: { title: token } }
    assert.deepEqual(run(issue, exchange), { ok: false, error })
  }
})

test('oversized provider data is rejected whether it exceeds the wire or output limit', () => {
  for (const responseSize of [600_000, 1_100_000]) {
    assert.deepEqual(run(issue, { url: ghUrl, responseSize }), {
      ok: false,
      error: 'result_too_large',
    })
  }
})
