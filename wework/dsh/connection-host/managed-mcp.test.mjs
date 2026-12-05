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
