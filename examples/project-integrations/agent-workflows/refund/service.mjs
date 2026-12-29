import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const host = '127.0.0.1'
const inquiry = '退款期限是多少天？我只想了解政策。'
const application = '请给我办理这笔订单的退款，把钱退回原支付账户。'
const id = prefix => prefix + '-' + randomUUID().slice(0, 12)
const load = file => JSON.parse(fs.readFileSync(file, 'utf8'))

function initial() {
  const ticket = { id: id('T'), revision: 1, text: inquiry, request: null }
  return {
    ticket,
    policy: { version: 1, days: 14 },
    order: { id: id('O'), ticket: ticket.id, version: 1, paidCents: 6800, ageDays: 5 },
    approval: { decision: 'pending', subject: null },
    receipt: null,
    attempts: 0,
    drop: false,
  }
}

// Serialize CLI changes and HTTP writes. Readers always see a complete snapshot.
function change(file, edit) {
  const temp = file + '.next'
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    const state = fs.existsSync(file) ? load(file) : initial()
    edit(state)
    fs.writeFileSync(fd, JSON.stringify(state), { flush: true })
    fs.renameSync(temp, file)
    return state
  } catch (error) {
    fs.unlinkSync(temp)
    throw error
  } finally {
    fs.closeSync(fd)
  }
}

function subject({ ticket, order, policy }) {
  if (!ticket.request) throw new Error('Submit an application first')
  return {
    ticket: ticket.id,
    revision: ticket.revision,
    request: ticket.request.id,
    order: ticket.request.order,
    cents: ticket.request.cents,
    currency: 'CNY',
    policyVersion: policy.version,
    orderVersion: order.version,
  }
}

function edit(state, command, args) {
  if (state.receipt) throw new Error('Already refunded. Use a new directory for a new case.')
  const { ticket, order } = state
  if (command === 'ask' || command === 'apply') {
    if (args.join(' ').length > 500) throw new Error('Message too long')
    ticket.revision++
    ticket.text = args.join(' ').trim() || (command === 'ask' ? inquiry : application)
    ticket.request = command === 'ask' ? null : { id: id('R'), order: order.id, cents: 3200 }
    state.approval = { decision: 'pending', subject: null }
  } else if (command === 'amend' || command === 'correct') {
    if (!ticket.request) throw new Error('Submit an application first')
    ticket.revision++
    // A correction edits an unsubmitted draft in place. An amendment starts a new event.
    if (command === 'amend') ticket.request.id = id('R')
    ticket.request.cents += 100
  } else if (command === 'approve' || command === 'reject') {
    const decision = command === 'approve' ? 'approved' : 'rejected'
    state.approval = { decision, subject: subject(state) }
  } else if (command === 'drop') state.drop = true
  else throw new Error('Unknown command')
}

function refund(state, event, key) {
  const expected = subject(state)
  const { order, policy, approval, receipt } = state
  if (
    !/^[a-f0-9]{64}$/.test(key) ||
    key !== event.eventId ||
    event.integration !== 'refundDesk' ||
    event.id !== 'refund' ||
    event.key !== expected.request ||
    !isDeepStrictEqual(event.body, expected) ||
    approval.decision !== 'approved' ||
    !isDeepStrictEqual(approval.subject, expected) ||
    expected.order !== order.id ||
    order.ticket !== expected.ticket ||
    order.ageDays > policy.days ||
    !Number.isSafeInteger(expected.cents) ||
    expected.cents <= 0 ||
    expected.cents > order.paidCents
  )
    throw new Error('Invalid refund')
  if (receipt && (!isDeepStrictEqual(receipt.subject, expected) || receipt.event !== key))
    throw new Error('Conflicting refund')
  state.attempts++
  state.receipt ??= { id: id('P'), event: key, subject: expected }
}

function reply(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function handle(req, res, file) {
  try {
    if (req.headers.host !== host + ':' + req.socket.localPort || req.headers.origin)
      return reply(res, {}, 403)
    if (req.method === 'GET') {
      const { ticket, order, policy, approval, receipt } = load(file)
      const request = ticket.request?.id
      const sources = new Map([
        ['/ticket', ticket],
        ['/policy', policy],
        ['/order?order=' + order.id, order],
      ])
      if (request) {
        sources.set('/approval?request=' + request, approval)
        sources.set('/ledger?request=' + request, { request, receipt })
      }
      const source = sources.get(req.url)
      return source ? reply(res, source) : reply(res, {}, 404)
    }
    if (req.method !== 'POST' || req.url !== '/refund') return reply(res, {}, 404)
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      body += chunk
      if (body.length > 8192) return reply(res, {}, 413)
    }
    const event = JSON.parse(body)
    let drop
    const state = change(file, row => {
      refund(row, event, req.headers['idempotency-key'])
      drop = row.drop
      row.drop = false
    })
    if (drop) return res.destroy()
    reply(res, { receipt: state.receipt.id })
  } catch {
    reply(res, { error: 'Refund rejected' }, 409)
  }
}

export function refundDesk(directory) {
  fs.mkdirSync(directory, { recursive: true })
  const file = resolve(directory, 'refund.json')
  if (!fs.existsSync(file)) change(file, () => {})
  return {
    command(name, ...args) {
      return name === 'inspect' ? load(file) : change(file, state => edit(state, name, args))
    },
    async serve(port = 0) {
      const server = createServer((req, res) => handle(req, res, file))
      const ready = once(server, 'listening')
      server.listen(port, host)
      await ready
      return {
        url: 'http://' + host + ':' + server.address().port,
        close: () =>
          new Promise((resolve, reject) =>
            server.close(error => (error ? reject(error) : resolve()))
          ),
      }
    },
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , directory, command, ...args] = process.argv
  if (!directory || !command)
    throw new Error(
      'Usage: node service.mjs <dir> serve|ask|apply|approve|reject|amend|correct|drop|inspect'
    )
  const desk = refundDesk(directory)
  if (command === 'serve') console.log('Ready on ' + (await desk.serve(47733)).url)
  else console.log(JSON.stringify(desk.command(command, ...args), null, 2))
}
