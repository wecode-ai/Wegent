import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostPublication } from './host-publication.js'

test('an inventory read waits for the current declarations even if an older heartbeat is in flight', async () => {
  let revision = 0
  const heartbeat = Promise.withResolvers()
  const heartbeatStarted = Promise.withResolvers()
  const registrations = []
  const publication = createHostPublication({
    port: () => 9898,
    revision: () => revision,
    async register(_port, poll) {
      registrations.push({ revision, poll })
      if (poll) {
        heartbeatStarted.resolve()
        await heartbeat.promise
      }
    },
  })
  const polling = publication.publish(true)
  await heartbeatStarted.promise
  revision++
  const readers = [publication.ensureCurrent(), publication.ensureCurrent()]
  assert.deepEqual(registrations, [{ revision: 0, poll: true }])
  heartbeat.resolve()
  await Promise.all([polling, ...readers])
  await publication.ensureCurrent()
  assert.deepEqual(registrations, [
    { revision: 0, poll: true },
    { revision: 1, poll: false },
  ])
})

test('a failed registration cannot satisfy the next inventory read', async () => {
  let attempts = 0
  const publication = createHostPublication({
    port: () => 9898,
    revision: () => 1,
    async register() {
      if (++attempts === 1) throw new Error('Runtime unavailable')
    },
  })
  await assert.rejects(publication.ensureCurrent(), /Runtime unavailable/)
  await Promise.all([publication.ensureCurrent(), publication.ensureCurrent()])
  await publication.ensureCurrent()
  assert.equal(attempts, 2)
})

test('concurrent equivalent publications share one IPC and distinct calls keep their semantics', async () => {
  let revision = 0
  const first = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const calls = []
  const controller = new AbortController()
  const publication = createHostPublication({
    port: () => 9898,
    revision: () => revision,
    async register(port, poll, signal) {
      calls.push({ port, poll, signal, revision })
      if (calls.length === 1) {
        entered.resolve()
        await first.promise
      }
    },
  })

  const current = publication.publish()
  await entered.promise
  assert.equal(publication.publish(), current)
  revision++
  const newer = publication.publish()
  assert.notEqual(newer, current)
  assert.equal(publication.publish(), newer)
  const cancelled = publication.publish(false, controller.signal)
  controller.abort()
  const cancellation = assert.rejects(cancelled, { name: 'AbortError' })
  const heartbeat = publication.publish(true)

  first.resolve()
  await Promise.all([current, newer, heartbeat, cancellation])
  assert.deepEqual(calls, [
    { port: 9898, poll: false, signal: undefined, revision: 0 },
    { port: 9898, poll: false, signal: undefined, revision: 1 },
    { port: 9898, poll: true, signal: undefined, revision: 1 },
  ])
})
