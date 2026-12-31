import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { MAX_RESPONSE_BYTES, runSearch } from '../search/engine.mjs'

// Protocol integration tests use a real local HTTP server, not a live search service.
const PLUGIN = fileURLToPath(new URL('../', import.meta.url))
const SECRET = 'synthetic-search-authorization-never-return'
const QUERY = 'private test question 中文'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

async function bounded(promise, step, timeout = 5000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(step)), timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function environment(root, configFile) {
  const allowed = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'])
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name))),
    HOME: root,
    USERPROFILE: root,
    WEWORK_SEARCH_CONFIG: configFile,
    SEARCH_TEST_AUTHORIZATION: SECRET,
  }
}

class StdioClient {
  constructor(root, configFile) {
    this.nextId = 0
    this.pending = new Map()
    this.stderr = ''
    this.exited = deferred()
    this.process = spawn(process.execPath, [path.join(PLUGIN, 'mcp/server.mjs')], {
      cwd: PLUGIN,
      env: environment(root, configFile),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rejectPending = error => {
      for (const pending of this.pending.values()) pending.reject(error)
    }
    this.lines = createInterface({ input: this.process.stdout, crlfDelay: Infinity })
    this.lines.on('line', line => {
      try {
        const message = JSON.parse(line)
        if (message.id === null && this.protocolFailure) {
          assert.ok(message.error, 'An uncorrelated response must be a protocol error')
          this.protocolFailure.resolve(message)
          return
        }
        const pending = this.pending.get(message.id)
        assert.ok(pending, 'MCP returned an unexpected request ID')
        pending.resolve(message)
      } catch (error) {
        rejectPending(error)
      }
    })
    this.process.stderr.setEncoding('utf8').on('data', chunk => {
      this.stderr += chunk
    })
    this.process.once('error', error => {
      rejectPending(error)
      this.exited.resolve({ error })
    })
    this.process.once('exit', (code, signal) => {
      rejectPending(new Error('Search MCP exited before replying'))
      this.exited.resolve({ code, signal })
    })
  }

  send(method, params = {}) {
    const id = ++this.nextId
    const pending = deferred()
    this.pending.set(id, pending)
    const result = bounded(pending.promise, `Search MCP ${method} response timed out`)
      .then(message => {
        assert.equal(message.error, undefined)
        return message.result
      })
      .finally(() => this.pending.delete(id))
    void result.catch(() => {})
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return { id, result }
  }

  notify(method, params) {
    this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  expectProtocolFailure() {
    assert.equal(this.protocolFailure, undefined)
    const pending = deferred()
    this.protocolFailure = pending
    return bounded(
      pending.promise,
      'Search MCP did not reject the oversized frame before its delimiter'
    ).finally(() => {
      this.protocolFailure = undefined
    })
  }

  async call(name, args = {}) {
    return decode(await this.send('tools/call', { name, arguments: args }).result)
  }

  async close() {
    this.process.stdin.end()
    try {
      const exit = await bounded(this.exited.promise, 'Search MCP did not stop on stdin EOF', 3000)
      assert.deepEqual(exit, { code: 0, signal: null })
    } finally {
      if (this.process.exitCode === null && this.process.signalCode === null) {
        this.process.kill('SIGKILL')
        await bounded(this.exited.promise, 'Search MCP did not stop during cleanup', 1000)
      }
      this.lines.close()
      assert.equal(this.stderr.includes(SECRET), false)
      assert.equal(this.stderr.includes(QUERY), false)
    }
  }
}

function decode(result) {
  assert.equal(result.content.length, 1)
  assert.equal(result.content[0].type, 'text')
  const value = JSON.parse(result.content[0].text)
  assert.equal(result.isError, value.status === 'failed' || Boolean(value.error))
  return value
}

async function fixture(t, provider = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'wework-search-protocol-'))
  const requests = []
  const sockets = new Set()
  const state = {
    reply: (_request, response) => {
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          results: [{ title: 'Source', url: 'https://example.org/a', content: 'Summary' }],
        })
      )
    },
  }
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers })
    state.reply(request, response)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await bounded(
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    }),
    'Search HTTP fixture did not start'
  )
  const configFile = path.join(root, 'private-search.json')
  const config = {
    version: 1,
    default_provider: 'test',
    providers: {
      test: {
        adapter: 'searxng',
        base_url: `http://127.0.0.1:${server.address().port}/search`,
        auth: { mode: 'none' },
        max_results: 3,
        timeout_seconds: 2,
        ...provider,
      },
    },
  }
  const save = () => writeFile(configFile, JSON.stringify(config), { mode: 0o600 })
  await save()
  const client = new StdioClient(root, configFile)
  t.after(async () => {
    try {
      await client.close()
    } finally {
      const stopped = new Promise(resolve => server.close(resolve))
      for (const socket of sockets) socket.destroy()
      await bounded(stopped, 'Search HTTP fixture did not stop')
      await rm(root, { recursive: true, force: true })
    }
  })
  return { root, configFile, config, save, client, state, requests }
}

test('MCP discovers tools without search traffic and SearXNG preserves source metadata', async t => {
  const f = await fixture(t)
  const initialized = await f.client.send('initialize', { protocolVersion: '2024-11-05' }).result
  assert.equal(initialized.serverInfo.name, 'wework-web-search-builtin')
  f.client.notify('notifications/initialized', {})
  const listed = await f.client.send('tools/list').result
  assert.deepEqual(
    listed.tools.map(tool => tool.name),
    ['web_search', 'get_search_configuration']
  )
  const status = await f.client.call('get_search_configuration')
  assert.equal(status.default_provider, 'test')
  assert.equal(status.providers[0].configured, true)
  assert.equal(status.providers[0].max_results, 3)
  assert.equal(f.requests.length, 0, 'Inspecting readiness must not send a search')
  const result = await f.client.call('web_search', { query: QUERY, max_results: 1 })
  assert.equal(result.effective_max_results, 1)
  assert.equal(result.provider, 'test')
  assert.equal(result.query, QUERY)
  assert.ok(Number.isFinite(Date.parse(result.retrieved_at)))
  assert.deepEqual(result.results, [
    { title: 'Source', url: 'https://example.org/a', snippet: 'Summary' },
  ])
  const request = new URL(f.requests[0].url, 'http://fixture.invalid')
  assert.equal(request.searchParams.get('q'), QUERY)
  assert.equal(request.searchParams.get('format'), 'json')
  assert.equal(f.requests[0].method, 'GET')
  assert.equal(f.requests.length, 1)
})

test('Generic JSON maps nested fields, preserves fixed Authorization and enforces result limits', async t => {
  const f = await fixture(t, {
    adapter: 'generic_json',
    auth: { mode: 'header', header: 'Authorization', value_env: 'SEARCH_TEST_AUTHORIZATION' },
    request: {
      query_param: 'question',
      limit_param: 'count',
      extra_params: { format: 'compact' },
    },
    response: {
      items_path: 'data.hits',
      fields: {
        title: 'page.name',
        url: 'page.link',
        snippet: 'summary',
        content: 'body',
        published_at: 'date',
      },
    },
    max_results: 1,
  })
  f.state.reply = (_request, response) =>
    response.end(
      JSON.stringify({
        data: {
          hits: [
            {
              page: { name: 'Verified source', link: 'https://example.org/full' },
              summary: 'Short text',
              body: 'Full upstream text',
              date: '2026-12-03',
            },
            {
              page: { name: 'Second source', link: 'https://example.org/second' },
              summary: 'Other',
            },
          ],
        },
      })
    )
  const result = await f.client.call('web_search', { query: QUERY, max_results: 10 })
  assert.equal(result.effective_max_results, 1)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.results, [
    {
      title: 'Verified source',
      url: 'https://example.org/full',
      snippet: 'Short text',
      content: 'Full upstream text',
      published_at: '2026-12-03',
    },
  ])
  assert.equal(f.requests[0].headers.authorization, SECRET)
  const request = new URL(f.requests[0].url, 'http://fixture.invalid')
  assert.equal(request.searchParams.get('question'), QUERY)
  assert.equal(request.searchParams.get('count'), '1')
  assert.equal(request.searchParams.get('format'), 'compact')
  assert.equal(
    JSON.stringify(await f.client.call('get_search_configuration')).includes(SECRET),
    false
  )
  f.config.providers.test.response.items_path = ''
  f.config.providers.test.max_results = 3
  await f.save()
  f.state.reply = (_request, response) =>
    response.end(JSON.stringify([{ page: { link: 'https://example.org/root' } }]))
  const updated = await f.client.call('web_search', { query: QUERY })
  assert.equal(updated.effective_max_results, 3)
  assert.deepEqual(updated.results, [{ title: '', url: 'https://example.org/root', snippet: '' }])
})

test('Invalid arguments and unavailable providers never make an HTTP request', async t => {
  const f = await fixture(t)
  for (const args of [
    null,
    [],
    { query: '' },
    { query: QUERY, max_results: 0 },
    { query: QUERY, max_results: 1.5 },
    { query: QUERY, base_url: 'http://other.invalid' },
  ]) {
    const result = await f.client.call('web_search', args)
    assert.equal(result.error.code, 'invalid_request')
    assert.equal(JSON.stringify(result).includes(QUERY), false)
  }
  const missing = await f.client.call('web_search', { query: QUERY, provider: 'missing' })
  assert.equal(missing.status, 'failed')
  assert.match(missing.error.message, /get_search_configuration/)
  const invalidInspection = await f.client.call('get_search_configuration', { api_key: SECRET })
  assert.equal(invalidInspection.error.code, 'invalid_request')
  assert.equal(JSON.stringify(invalidInspection).includes(SECRET), false)
  f.config.providers.unconfigured = {
    ...f.config.providers.test,
    auth: { mode: 'bearer', value_file: 'missing' },
  }
  await f.save()
  const inspected = await f.client.call('get_search_configuration')
  assert.equal(inspected.providers[1].configured, false)
  await writeFile(f.configFile, `{"private":"${SECRET}"`)
  const damaged = await f.client.call('get_search_configuration')
  assert.equal(damaged.error.code, 'invalid_config')
  assert.equal(JSON.stringify(damaged).includes(SECRET), false)
  await rm(f.configFile)
  const unconfigured = await f.client.call('get_search_configuration')
  assert.deepEqual(unconfigured.providers, [])
  assert.equal((await f.client.call('web_search', { query: QUERY })).status, 'failed')
  assert.deepEqual(await f.client.send('ping').result, {})
  assert.equal(f.requests.length, 0)
})

test('HTTP errors, redirects and malformed results stay explicit without leaking or resubmitting', async t => {
  const f = await fixture(t)
  const cases = [
    [401, `private ${SECRET} ${QUERY}`, 'search_failed'],
    [429, `private ${SECRET} ${QUERY}`, 'search_failed'],
    [302, '', 'redirect_refused'],
    [200, `not-json ${SECRET} ${QUERY}`, 'invalid_response'],
    [200, JSON.stringify({ unexpected: SECRET }), 'invalid_response'],
    [
      200,
      JSON.stringify({ results: [{ url: 'javascript:alert(1)', content: SECRET }] }),
      'invalid_response',
    ],
  ]
  for (const [status, body, code] of cases) {
    f.state.reply = (_request, response) => {
      response.writeHead(status, { Location: '/must-not-follow' })
      response.end(body)
    }
    const before = f.requests.length
    const result = await f.client.call('web_search', { query: QUERY })
    assert.equal(result.error.code, code)
    assert.equal(f.requests.length, before + 1, 'Failed calls must not retry or follow redirects')
    assert.equal(JSON.stringify(result).includes(SECRET), false)
    assert.equal(JSON.stringify(result).includes(QUERY), false)
    assert.deepEqual(result.results, [])
  }
  assert.deepEqual(await f.client.send('ping').result, {})
})

test('Timeout aborts the real upstream request without a retry', async t => {
  const f = await fixture(t, { timeout_seconds: 0.1 })
  const arrived = deferred()
  const disconnected = deferred()
  f.state.reply = (_request, response) => {
    response.once('close', () => disconnected.resolve())
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"results":[')
    arrived.resolve()
  }
  const call = f.client.send('tools/call', { name: 'web_search', arguments: { query: QUERY } })
  await bounded(arrived.promise, 'Timed search did not reach the HTTP service')
  assert.equal(decode(await call.result).error.code, 'timeout')
  await bounded(disconnected.promise, 'Timeout did not close the upstream response')
  assert.equal(f.requests.length, 1)
})

test('MCP cancellation closes the upstream response and leaves the server usable', async t => {
  const f = await fixture(t)
  const arrived = deferred()
  const disconnected = deferred()
  f.state.reply = (_request, response) => {
    response.once('close', () => disconnected.resolve())
    arrived.resolve()
  }
  const call = f.client.send('tools/call', { name: 'web_search', arguments: { query: QUERY } })
  await bounded(arrived.promise, 'Cancellable search did not reach the HTTP service')
  f.client.notify('notifications/cancelled', { requestId: call.id })
  const result = decode(await call.result)
  assert.equal(result.error.code, 'cancelled')
  await bounded(disconnected.promise, 'Cancellation did not close the upstream response')
  assert.equal(f.requests.length, 1)
  assert.deepEqual(await f.client.send('ping').result, {})

  await writeFile(f.configFile, '{invalid configuration')
  const preparation = new AbortController()
  const prepared = runSearch({ query: QUERY }, preparation.signal, { configFile: f.configFile })
  preparation.abort()
  await assert.rejects(prepared, error => error.code === 'cancelled')
  await assert.rejects(
    runSearch({ query: QUERY }, undefined, { configFile: f.configFile }),
    error => error.code === 'invalid_config'
  )
  assert.equal(f.requests.length, 1, 'Cancelled preparation must not send another request')
})

test('MCP negotiates only implemented protocol revisions for old and new clients', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'wework-search-version-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const requested of ['2024-11-05', '2025-06-18', '2025-11-25', '2099-01-01']) {
    const client = new StdioClient(root, path.join(root, 'missing-config.json'))
    try {
      const result = await client.send('initialize', { protocolVersion: requested }).result
      assert.equal(result.protocolVersion, requested === '2099-01-01' ? '2025-11-25' : requested)
      assert.deepEqual(await client.send('ping').result, {})
    } finally {
      await client.close()
    }
  }
})

test('MCP rejects an oversized unterminated frame and resumes at the next delimiter', async t => {
  const f = await fixture(t)
  await f.client.send('ping').result
  const rejected = f.client.expectProtocolFailure()
  f.client.process.stdin.write(Buffer.alloc(1024 * 1024, 'x'))
  f.client.process.stdin.write('x')
  const failure = await rejected
  assert.equal(failure.id, null)
  assert.equal(failure.error.code, -32600)
  f.client.process.stdin.write(`discarded ${SECRET}\n`)
  assert.deepEqual(await f.client.send('ping').result, {})
  assert.equal(f.requests.length, 0)
})

test('Search rejects oversized declared and decompressed bodies before returning content', async t => {
  const f = await fixture(t)
  const compressed = gzipSync(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 'x'))
  for (const headers of [
    { 'Content-Length': String(MAX_RESPONSE_BYTES + 1) },
    { 'Content-Encoding': 'gzip', 'Content-Length': String(compressed.length) },
  ]) {
    f.state.reply = (_request, response) => {
      response.writeHead(200, headers)
      response.end(headers['Content-Encoding'] ? compressed : undefined)
    }
    const result = await f.client.call('web_search', { query: QUERY })
    assert.equal(result.error.code, 'response_too_large')
    assert.equal(JSON.stringify(result).includes(QUERY), false)
  }
  assert.equal(f.requests.length, 2)
})
