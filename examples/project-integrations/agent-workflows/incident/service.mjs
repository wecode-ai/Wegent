import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const [, , directory, command, symptom, ...values] = process.argv
const usage =
  'node service.mjs <directory> serve | measure | release | upstream | misleading | unclear | unavailable | partial | restore | ack | recover | inspect'
if (!directory || !command) throw Error(usage)
await mkdir(directory, { recursive: true })
const file = join(directory, 'incident.json')
const load = async () => JSON.parse(await readFile(file, 'utf8'))

function sample(symptom, checkoutMs, affected, canaryMs, stableMs, inventoryMs) {
  const revision = randomUUID()
  return {
    alert: { id: 'INC-72', revision, symptom, checkoutMs, affected, reviewed: false },
    read_release: { revision, canaryMs, stableMs },
    read_upstream: { revision, inventoryMs },
  }
}

// The same initial alert can lead to a different diagnosis as evidence changes.
const rollout = '灰度版本上线后，结算请求变慢。'
const scenarios = {
  release: () => sample(rollout, 920, 36, 950, 115, 80),
  misleading: () => sample(rollout, 920, 36, 915, 925, 810),
  upstream: () => sample('结算时频繁出现库存查询超时。', 860, 47, 850, 870, 730),
  unclear: () => sample('结算请求间歇性卡顿。', 520, 8, 515, 525, 90),
  unavailable: () => ({ ...scenarios.release(), unavailable: true }),
  partial: () => ({ ...scenarios.misleading(), unavailable: 'read_upstream' }),
}

async function update(data) {
  const temp = file + '.' + process.pid
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n')
  await rename(temp, file)
}

const tools = ['read_release', 'read_upstream'].map(name => ({
  name,
  description:
    name === 'read_release' ? 'Compare checkout version latency.' : 'Read inventory latency.',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string' }, revision: { type: 'string' } },
    required: ['id', 'revision'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
}))

async function rpc({ id, method, params }) {
  if (id === undefined) return
  const envelope = { jsonrpc: '2.0', id }
  if (method === 'initialize')
    return {
      ...envelope,
      result: {
        protocolVersion: params.protocolVersion,
        serverInfo: { name: 'checkout-telemetry', version: '1.0.0' },
        capabilities: { tools: {} },
      },
    }
  if (method === 'ping') return { ...envelope, result: {} }
  if (method === 'tools/list') return { ...envelope, result: { tools } }
  if (method === 'tools/call' && tools.some(tool => tool.name === params?.name)) {
    const snapshot = await load()
    const args = params.arguments ?? {}
    if (
      Object.keys(args).length !== 2 ||
      args.id !== snapshot.alert.id ||
      args.revision !== snapshot.alert.revision
    )
      return {
        ...envelope,
        result: { isError: true, content: [{ type: 'text', text: 'Alert changed' }] },
      }
    if (snapshot.unavailable === true || snapshot.unavailable === params.name) {
      console.log(params.name, 'unavailable')
      const content = [{ type: 'text', text: 'Telemetry unavailable' }]
      return { ...envelope, result: { isError: true, content } }
    }
    const data = snapshot[params.name]
    console.log(params.name, data.revision)
    const content = [{ type: 'text', text: JSON.stringify(data) }]
    return { ...envelope, result: { structuredContent: data, content } }
  }
  return { ...envelope, error: { code: -32601, message: 'Unknown operation' } }
}

async function serve(req, res) {
  if (req.headers.host !== '127.0.0.1:47732' || req.headers.origin) return res.writeHead(403).end()
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method === 'GET' && req.url === '/alert')
      return res.end(JSON.stringify((await load()).alert))
    if (req.url !== '/mcp') return res.writeHead(404).end()
    if (req.method !== 'POST') return res.writeHead(405).end()
    let text = ''
    for await (const chunk of req.setEncoding('utf8')) {
      text += chunk
      if (text.length > 65536) return res.writeHead(413).end()
    }
    const result = await rpc(JSON.parse(text))
    if (!result) return res.writeHead(202).end()
    res.end(JSON.stringify(result))
  } catch {
    res.writeHead(400).end()
  }
}

if (Object.hasOwn(scenarios, command)) await update(scenarios[command]())
else if (command === 'measure') {
  if (
    !symptom?.trim() ||
    symptom.length > 160 ||
    values.length !== 5 ||
    !values.every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))
  )
    throw Error('measure <symptom> <checkoutMs> <affected> <canaryMs> <stableMs> <inventoryMs>')
  await update(sample(symptom, ...values.map(Number)))
} else if (command === 'serve') {
  try {
    await load()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await update(scenarios.release())
  }
  createServer(serve).listen(47732, '127.0.0.1', () => console.log('Ready on 127.0.0.1:47732'))
} else if (['ack', 'recover', 'restore'].includes(command)) {
  const current = await load()
  if (command === 'ack') current.alert.reviewed = true
  else if (command === 'restore') delete current.unavailable
  else {
    const healthy = sample('结算延迟恢复正常。', 125, 0, 120, 130, 80)
    healthy.alert.reviewed = current.alert.reviewed
    Object.assign(current, healthy)
  }
  await update(current)
} else if (command !== 'inspect') throw Error(usage)

if (command !== 'serve') console.log(JSON.stringify(await load(), null, 2))
