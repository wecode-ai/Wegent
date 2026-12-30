// Five live loopback services. Neither business rows nor replies are part of a program bundle.
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { mkdir, writeFile, copyFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { once } from 'node:events'

const [, , directory, command, ...args] = process.argv
if (!directory || !command)
  throw new Error(
    'Usage: node demo.mjs <working-directory> build | serve | order | approve | stock | report | resolve | inspect'
  )
const root = resolve(directory)
const examples = fileURLToPath(new URL('.', import.meta.url))
await mkdir(root, { recursive: true })
const db = command === 'build' ? undefined : new DatabaseSync(join(root, 'operations.sqlite'))
db?.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL;')
db?.exec(
  'CREATE TABLE IF NOT EXISTS orders(number TEXT PRIMARY KEY,sku TEXT,item TEXT,quantity INTEGER,approved INTEGER DEFAULT 0);' +
    'CREATE TABLE IF NOT EXISTS inventory(sku TEXT PRIMARY KEY,units INTEGER);' +
    'CREATE TABLE IF NOT EXISTS shipments(event TEXT PRIMARY KEY,order_no TEXT UNIQUE,sku TEXT,quantity INTEGER,created TEXT DEFAULT CURRENT_TIMESTAMP);' +
    'CREATE TABLE IF NOT EXISTS incidents(ticket TEXT PRIMARY KEY,title TEXT,affected INTEGER,resolved INTEGER DEFAULT 0);'
)
const orders = () =>
  db
    .prepare('SELECT * FROM orders ORDER BY rowid DESC')
    .all()
    .map(row => ({ ...row, approved: !!row.approved }))
const stock = () => ({
  units: Object.fromEntries(
    db
      .prepare('SELECT * FROM inventory')
      .all()
      .map(item => [item.sku, item.units])
  ),
  shipped: db
    .prepare('SELECT order_no FROM shipments')
    .all()
    .map(item => item.order_no),
})
const incidents = () => db.prepare('SELECT * FROM incidents ORDER BY rowid DESC').all()
function count(input, zero = false) {
  if (!Number.isSafeInteger(+input) || +input < (zero ? 0 : 1)) throw new Error('Invalid quantity')
  return +input
}
function change(sql, ...params) {
  if (db.prepare(sql).run(...params).changes !== 1) throw new Error('No record changed')
}
function ship({ eventId, body }, idempotencyKey) {
  if (!eventId || idempotencyKey !== eventId) throw new Error('Missing event ID')
  db.exec('BEGIN IMMEDIATE')
  try {
    const previous = db.prepare('SELECT * FROM shipments WHERE event=?').get(eventId)
    const { order, sku, quantity } = body
    if (!previous) {
      const row = db.prepare('SELECT * FROM orders WHERE number=?').get(order)
      if (!row?.approved || row.quantity !== quantity || row.sku !== sku)
        throw new Error('Invalid order')
      change('UPDATE inventory SET units=units-? WHERE sku=? AND units>=?', quantity, sku, quantity)
      change(
        'INSERT INTO shipments(event,order_no,sku,quantity) VALUES(?,?,?,?)',
        eventId,
        order,
        sku,
        quantity
      )
    } else if (
      previous.order_no !== order ||
      previous.sku !== sku ||
      previous.quantity !== quantity
    )
      throw new Error('Conflicting event')
    db.exec('COMMIT')
    return { accepted: true, order }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
function desk() {
  return (
    '<!doctype html><html lang="zh"><meta charset="utf-8"><title>报障记录</title><style>body{font:16px system-ui;margin:5%}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:16px;border-bottom:1px solid #ddd}</style>' +
    '<h1>报障记录</h1><table><thead><tr><th>工单号</th><th>故障描述</th><th>处理进度</th><th>影响人数</th></tr></thead><tbody>' +
    incidents()
      .map(
        row =>
          '<tr><td>' +
          escape(row.ticket) +
          '</td><td>' +
          escape(row.title) +
          '</td><td>' +
          (row.resolved ? '已解决' : '排查中') +
          '</td><td>' +
          row.affected +
          '</td></tr>'
      )
      .join('') +
    '</tbody></table></html>'
  )
}
function metrics() {
  return {
    ...db
      .prepare(
        'SELECT COUNT(*) FILTER(WHERE approved=0) AS pendingApproval, COUNT(*) FILTER(WHERE approved=1 AND order_no IS NULL) AS queued, COUNT(order_no) AS shipped FROM orders LEFT JOIN shipments ON orders.number=shipments.order_no'
      )
      .get(),
    ...db
      .prepare(
        'SELECT COUNT(*) AS incidents, COALESCE(SUM(affected),0) AS affected FROM incidents WHERE resolved=0'
      )
      .get(),
  }
}
async function json(req) {
  let text = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    text += chunk
    if (text.length > 1024 * 1024) throw new Error('Too large')
  }
  return JSON.parse(text)
}
function reply(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}
const tool = {
  name: 'read_operations',
  description: 'Read live order, shipment and incident totals.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}
async function mcp(req, res) {
  if (req.method !== 'POST') return reply(res, {}, 405)
  const { method, id, params } = await json(req)
  if (id === undefined) {
    res.writeHead(202).end()
    return
  }
  const envelope = { id, jsonrpc: '2.0' }
  let result
  if (method === 'initialize') {
    result = {
      protocolVersion: params.protocolVersion,
      serverInfo: { name: 'operations', version: '1.0.0' },
      capabilities: { tools: {} },
    }
  } else if (method === 'tools/list') result = { tools: [tool] }
  else if (method === 'tools/call' && params.name === tool.name) {
    const data = metrics()
    console.log(new Date().toISOString(), tool.name, data)
    result = { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] }
  } else if (method === 'ping') result = {}
  else return reply(res, { ...envelope, error: { code: -32601, message: 'Unknown method' } })
  reply(res, { ...envelope, result })
}

// A service-owned transformation. Uses plain HTTP and JSON only.
function digest() {
  const { shipped, queued } = metrics()
  const { day, today } = db
    .prepare(
      "SELECT date('now','+8 hours') AS day, COUNT(*) AS today FROM shipments WHERE created >= datetime('now','+8 hours','start of day','-8 hours')"
    )
    .get()
  return {
    issues: [
      {
        key: 'daily-' + day,
        title: '出库日报 · ' + day,
        description:
          '今日出库 ' +
          today +
          ' 单，累计出库 ' +
          shipped +
          ' 单，待发货 ' +
          queued +
          ' 单。' +
          (queued ? '请核对仓库库存。' : '当前没有待出库单。'),
        status: queued ? 'in_progress' : 'completed',
      },
    ],
  }
}
async function listen(index, paths) {
  const port = 47631 + index
  const server = createServer(async (req, res) => {
    try {
      const path = req.method + ' ' + req.url
      if (req.headers.host !== '127.0.0.1:' + port || req.headers.origin) return reply(res, {}, 403)
      const handle = paths.get(path)
      if (!handle) return reply(res, {}, 404)
      console.log(new Date().toISOString(), port, path)
      await handle(req, res)
    } catch (error) {
      reply(res, { error: error.message }, 409)
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
}
async function build() {
  const { bundleIntegration } = await import('../../packages/smart-app-sdk/build-integration.mjs')
  for (const id of ['restock', 'crawler'])
    await copyFile(join(examples, id + '.json'), join(root, id + '.json'))
  for (const id of ['digest', 'handoff']) {
    await copyFile(join(examples, id, 'integration.json'), join(root, id + '.json'))
  }
  for (const id of ['purchasing', 'support', 'operations', 'weibo-editor', 'catalog']) {
    const program = await bundleIntegration(join(examples, id))
    await writeFile(join(root, id + '.json'), JSON.stringify(program, null, 2))
    if (id === 'operations') {
      await writeFile(
        join(root, 'operations-model.json'),
        JSON.stringify(
          { ...program, id: 'modelOps', name: '实时 MCP 和模型 · 值班建议', model: true },
          null,
          2
        )
      )
    }
  }
}
async function serve() {
  await listen(0, new Map([['GET /orders', (_, res) => reply(res, orders())]]))
  await listen(
    1,
    new Map([
      ['GET /stock', (_, res) => reply(res, stock())],
      [
        'POST /shipments',
        async (req, res) => reply(res, ship(await json(req), req.headers['idempotency-key'])),
      ],
    ])
  )
  await listen(
    2,
    new Map([
      [
        'GET /desk',
        (_, res) => {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(desk())
        },
      ],
    ])
  )
  await listen(3, new Map([['GET /report', (_, res) => reply(res, digest())]]))
  await listen(4, new Map([['POST /mcp', mcp]]))
  console.log('Ready on 127.0.0.1:47631–47635', root)
}
switch (command) {
  case 'serve':
    await serve()
    break
  case 'build':
    await build()
    break
  case 'order':
    change(
      'INSERT INTO orders(number,sku,item,quantity) VALUES(?,?,?,?)',
      args[0],
      args[1],
      args[2],
      count(args[3])
    )
    break
  case 'approve':
    change('UPDATE orders SET approved=1 WHERE number=?', args[0])
    break
  case 'stock':
    change(
      'INSERT INTO inventory(sku,units) VALUES(?,?) ON CONFLICT(sku) DO UPDATE SET units=excluded.units',
      args[0],
      count(args[1], true)
    )
    break
  case 'report':
    change(
      'INSERT INTO incidents(ticket,title,affected) VALUES(?,?,?)',
      args[0],
      args[1],
      count(args[2], true)
    )
    break
  case 'resolve':
    change('UPDATE incidents SET resolved=1 WHERE ticket=?', args[0])
    break
  case 'inspect':
    console.log(
      JSON.stringify({
        orders: orders(),
        stock: stock(),
        incidents: incidents(),
        metrics: metrics(),
      })
    )
    break
  default:
    throw new Error('Unknown demo command')
}
