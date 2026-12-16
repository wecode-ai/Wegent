import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { wegent } from './wegent.js'

test('a foreign frame cannot acquire the port, and navigation closes pending requests', async t => {
  const target = new EventTarget()
  const nonce = 'test-first-party'
  const parent = { postMessage: () => {} }
  globalThis.window = Object.assign(target, {
    parent,
    location: { hash: '#wegentNonce=' + nonce },
  })
  const correct = new MessageChannel()
  const foreign = new MessageChannel()
  t.after(() => {
    for (const channel of [correct, foreign]) {
      channel.port1.close()
      channel.port2.close()
    }
    delete globalThis.window
  })
  const handshake = wegent.ready()
  const send = (source, nonce, port, id) =>
    target.dispatchEvent(
      Object.assign(new Event('message'), {
        source,
        ports: [port],
        data: {
          type: 'wegent.workbench.connect',
          protocolMajor: 1,
          nonce,
          context: { installationId: id },
        },
      }),
    )
  send({}, nonce, foreign.port2, 'foreign')
  send(parent, 'old-session', foreign.port2, 'stale')
  send(parent, nonce, correct.port2, 'active')
  const app = await handshake
  assert.equal(app.context.installationId, 'active')
  const request = once(correct.port1, 'message')
  const result = app.data.get({
    scope: 'project',
    collection: 'feedback',
    key: '42',
  })
  const [message] = await request
  assert.equal(message.method, 'data.get')
  correct.port1.postMessage({
    jsonrpc: '2.0',
    id: message.id,
    error: { message: 'denied', data: { code: 'FORBIDDEN' } },
  })
  await assert.rejects(result, { code: 'FORBIDDEN' })
  const pending = app.events.subscribe({ type: 'issue.updated' })
  target.dispatchEvent(new Event('pagehide'))
  await assert.rejects(pending, { code: 'CLOSED' })
  await assert.rejects(app.data.get({}), { code: 'CLOSED' })
})
