import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { projectOperation } from './project-bridge.js'
import { commitGrants } from './project-mcp.js'
import { readManagedMcp } from './managed-mcp.js'

const require = createRequire(
  process.env.WEWORK_MCP_SDK_TEST_ROOT
    ? join(process.env.WEWORK_MCP_SDK_TEST_ROOT, 'package.json')
    : fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps'))
)
const clientSdk = {
  ...require('@modelcontextprotocol/client'),
  ...require('@modelcontextprotocol/client/stdio'),
}

test(
  'the isolated worker waits for native permission before calling the real stdio tool',
  {
    timeout: 10_000,
  },
  async t => {
    const dir = await mkdtemp(join(tmpdir(), 'wework-mcp-worker-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const records = join(dir, 'records.json')
    const audit = join(dir, 'audit.jsonl')
    await writeFile(records, JSON.stringify([{ id: 'record', value: 'worker' }]))
    const runtime =
      process.env.WEWORK_MCP_SDK_TEST_ROOT ??
      dirname(fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps')))
    const worker = fileURLToPath(new URL('./managed-mcp-worker.js', import.meta.url))
    const input = {
      servers: {
        source: {
          type: 'stdio',
          command: process.execPath,
          cwd: dir,
          args: [
            fileURLToPath(
              new URL('../../e2e/desktop/fixtures/connection-source/mcp.mjs', import.meta.url)
            ),
            records,
            audit,
          ],
        },
      },
      operation: 'callTool',
      server: 'source',
      tool: 'read_record',
      arguments: { query: 'record' },
    }

    for (const approved of [false, true]) {
      const child = spawn(process.execPath, [worker, runtime], {
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      t.after(() => {
        if (child.exitCode === null) child.kill()
      })
      const closed = once(child, 'close')
      const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      child.stdin.write(JSON.stringify({ kind: 'request', input }) + '\n')
      assert.deepEqual(JSON.parse((await output.next()).value), { kind: 'beforeCall' })
      await assert.rejects(readFile(audit), { code: 'ENOENT' })
      if (approved) child.stdin.write(JSON.stringify({ kind: 'continue' }) + '\n')
      else child.stdin.end()
      const response = JSON.parse((await output.next()).value)
      if (approved) {
        assert.equal(response.kind, 'result')
        assert.deepEqual(response.value.structuredContent, { id: 'record', value: 'worker' })
        child.stdin.end()
      } else {
        assert.equal(response.kind, 'error')
        await assert.rejects(readFile(audit), { code: 'ENOENT' })
      }
      assert.equal((await closed)[0], 0)
    }
    assert.equal((await readFile(audit, 'utf8')).trim().split('\n').length, 1)
  }
)

test('executes only a freshly authorized read through the real stdio fixture', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wework-managed-mcp-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const records = join(dir, 'records.json')
  const audit = join(dir, 'audit.jsonl')
  await writeFile(records, JSON.stringify([{ id: 'record', value: 'fresh' }]))
  const servers = {
    source: {
      type: 'stdio',
      command: process.execPath,
      cwd: dir,
      args: [
        fileURLToPath(
          new URL('../../e2e/desktop/fixtures/connection-source/mcp.mjs', import.meta.url)
        ),
        records,
        audit,
      ],
    },
  }
  const target = {
    servers,
    server: 'source',
    operation: 'callTool',
    tool: 'read_record',
    arguments: { query: 'record' },
  }
  const list = await readManagedMcp({ servers, operation: 'listTools' }, { clientSdk })
  assert.deepEqual(
    list.tools.map(({ name }) => name),
    ['read_record']
  )
  const revoked = Object.assign(new Error('Revoked'), { code: 'connection_dependency_denied' })
  await assert.rejects(
    readManagedMcp(target, {
      clientSdk,
      revalidate: async () => {
        throw revoked
      },
    }),
    error => error === revoked
  )
  await assert.rejects(
    readManagedMcp(
      { ...target, tool: 'write_record', readTools: [{ server: 'source', tool: 'write_record' }] },
      { clientSdk, revalidate: async () => assert.fail('Cannot authorize a write') }
    ),
    { code: 'connection_tool_denied' }
  )
  const controller = new AbortController()
  await assert.rejects(
    readManagedMcp(target, {
      clientSdk,
      signal: controller.signal,
      revalidate: async () => controller.abort(),
    }),
    { code: 'request_cancelled' }
  )
  await assert.rejects(readFile(audit), { code: 'ENOENT' })
  const result = await readManagedMcp(target, { clientSdk, revalidate: async () => {} })
  assert.deepEqual(result.structuredContent, { id: 'record', value: 'fresh' })
  assert.deepEqual(
    (await readFile(audit, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).name),
    ['read_record']
  )
})

test('reads paginated HTTP tools and closes sessions without replaying calls', async t => {
  const events = []
  let cancelCall
  const readTool = {
    name: 'read_second_page',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object' },
  }
  const unspecified = { name: 'legacy_read', inputSchema: { type: 'object' } }
  const endpoint = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      events.push('close')
      res.writeHead(204).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { method, id, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    events.push(method === 'tools/list' ? (params?.cursor ?? 'first') : method)
    let result
    if (method === 'initialize') {
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'test-http', version: '1.0.0' },
      }
    } else if (method === 'tools/list') {
      result =
        params?.cursor === 'second'
          ? { tools: [readTool, unspecified] }
          : { tools: [], nextCursor: 'second' }
    } else if (cancelCall) {
      cancelCall()
      return
    } else {
      res.writeHead(500).end()
      return
    }
    res
      .writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'test-session-id',
      })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise(resolve => {
        endpoint.close(resolve)
        endpoint.closeAllConnections()
      })
  )
  const servers = {
    source: {
      type: 'streamable-http',
      url: `http://127.0.0.1:${endpoint.address().port}/mcp`,
      approvalMode: 'writes',
    },
  }
  const list = await readManagedMcp(
    {
      servers,
      operation: 'listTools',
      readTools: [{ server: 'source', tool: unspecified.name }],
    },
    { clientSdk }
  )
  assert.deepEqual(
    list.tools.map(({ name }) => name),
    [readTool.name]
  )
  assert.deepEqual(events, ['initialize', 'first', 'second', 'close'])
  await verifyProgramRollback(t, servers.source.url, readTool.name, unspecified.name)
  const target = {
    servers,
    server: 'source',
    operation: 'callTool',
    tool: readTool.name,
    arguments: {},
  }
  const revalidate = async () => {
    events.push('revalidate')
  }
  events.length = 0
  await assert.rejects(readManagedMcp(target, { clientSdk, revalidate }), {
    code: 'connection_mcp_failed',
  })
  assert.deepEqual(events, ['initialize', 'first', 'second', 'revalidate', 'tools/call', 'close'])

  const controller = new AbortController()
  cancelCall = () => controller.abort()
  events.length = 0
  await assert.rejects(
    readManagedMcp(target, { clientSdk, revalidate, signal: controller.signal }),
    {
      code: 'request_cancelled',
    }
  )
  assert.deepEqual(events, ['initialize', 'first', 'second', 'revalidate', 'tools/call', 'close'])
})

async function verifyProgramRollback(t, url, readonlyTool, legacyTool) {
  const root = await mkdtemp(join(tmpdir(), 'wework-program-'))
  const oldRoot = process.env.WEWORK_CONNECTION_RUNTIME_ROOT
  process.env.WEWORK_CONNECTION_RUNTIME_ROOT =
    process.env.WEWORK_MCP_SDK_TEST_ROOT ??
    dirname(fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps')))
  t.after(async () => {
    if (oldRoot) process.env.WEWORK_CONNECTION_RUNTIME_ROOT = oldRoot
    else delete process.env.WEWORK_CONNECTION_RUNTIME_ROOT
    await rm(root, { recursive: true, force: true })
  })
  const saved = new Map()
  let capacity = 1
  const vault = {
    get: key => saved.get(key),
    delete: key => saved.delete(key),
    set(key, value) {
      if (saved.size >= capacity) throw new Error('storage full')
      saved.set(key, value)
    },
  }
  const scope = '3'.repeat(64)
  const id = 'twoFeeds'
  const rpc = (op, extra) =>
    projectOperation(root, { op, scope, id, ...extra }, new AbortController().signal, vault)
  const source = (id, tool) => ({ kind: 'mcp', auth: 'device', id, tool, url })
  const grant = tool =>
    rpc('authorizeMcp', { endpoint: { url, tools: [tool] }, authorization: 'test-only' })
  const first = await grant(readonlyTool)
  const second = await grant(legacyTool)
  const sources = [source('a', readonlyTool), source('b', legacyTool)]
  const binding = {
    id,
    scope,
    revision: 0,
    mcp: { a: first.ref, b: second.ref },
    definition: { id, version: 1, name: 'Services', program: 'async()=>({})', sources },
  }
  await assert.rejects(rpc('save', binding), /permission/)
  await rpc('approveMcp', { ref: second.ref, tools: [legacyTool] })
  await assert.rejects(rpc('save', binding), /storage/)
  assert.equal(saved.size, 0)
  const page = await rpc('list')
  assert.deepEqual(page.items, [])
  assert.equal(page.cursor, undefined)
  capacity = 3
  const current = await rpc('save', binding)
  assert.equal(saved.size, 2)
  const edited = structuredClone(binding)
  edited.mcp.b = (await grant(readonlyTool)).ref
  edited.definition.sources[1].tool = readonlyTool
  await assert.rejects(rpc('save', edited), /changed/)
  assert.equal(saved.size, 2)
  edited.revision = current.revision
  await assert.rejects(
    commitGrants(vault, edited, async () => {
      throw new Error('disk full')
    }),
    /disk full/
  )
  assert.equal(saved.size, 2)
  edited.definition.sources[0].url = url + '/different'
  await assert.rejects(rpc('save', edited), /permission/)
  edited.definition.sources[0].url = url
  const next = await rpc('save', edited)
  assert.equal(saved.size, 2)
  await rpc('remove', { revision: next.revision })
  assert.equal(saved.size, 0)
}
