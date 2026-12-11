import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostRegistrationPublisher } from './host-registration.js'

test('publishes once for concurrent and sequential inventory calls until state changes', async () => {
  const state = { port: 3456, revision: 1, connection: {} }
  const updates = []
  const publishHost = createHostRegistrationPublisher({
    getState: () => ({ ...state }),
    freshnessMs: 5_000,
    publish: async (port, poll) => updates.push({ port, poll, revision: state.revision }),
  })

  await Promise.all(Array.from({ length: 12 }, () => publishHost()))
  await publishHost()
  assert.deepEqual(updates, [{ port: 3456, poll: false, revision: 1 }])

  state.revision++
  await publishHost()
  await publishHost(true)
  state.connection = {}
  await publishHost()
  state.port++
  await publishHost()
  assert.deepEqual(updates.slice(1), [
    { port: 3456, poll: false, revision: 2 },
    { port: 3456, poll: true, revision: 2 },
    { port: 3456, poll: false, revision: 2 },
    { port: 3457, poll: false, revision: 2 },
  ])
})

test('waiting inventory calls publish the latest declarations after a concurrent change', async () => {
  const state = { port: 3456, revision: 1, connection: {} }
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const updates = []
  const publishHost = createHostRegistrationPublisher({
    getState: () => ({ ...state }),
    freshnessMs: 5_000,
    async publish() {
      updates.push(state.revision)
      if (state.revision !== 1) return
      started.resolve()
      await release.promise
    },
  })

  const first = publishHost()
  await started.promise
  state.revision++
  const second = publishHost()
  assert.deepEqual(updates, [1])
  release.resolve()
  await Promise.all([first, second])
  assert.deepEqual(updates, [1, 2])
})

test('shares a failed request and retries on the next independent call', async () => {
  const state = { port: 3456, revision: 1, connection: {} }
  let attempts = 0
  const publishHost = createHostRegistrationPublisher({
    getState: () => ({ ...state }),
    freshnessMs: 5_000,
    async publish() {
      attempts++
      if (attempts === 1) throw new Error('Executor unavailable')
    },
  })

  await Promise.all([
    assert.rejects(publishHost(), /Executor unavailable/),
    assert.rejects(publishHost(), /Executor unavailable/),
  ])
  assert.equal(attempts, 1)
  await publishHost()
  assert.equal(attempts, 2)
})

test('refreshes an expired registration if the heartbeat has not run', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 })
  const state = { port: 3456, revision: 1, connection: {} }
  let attempts = 0
  const publishHost = createHostRegistrationPublisher({
    getState: () => state,
    freshnessMs: 5_000,
    publish: async () => attempts++,
  })
  await publishHost()
  t.mock.timers.tick(5_000)
  await publishHost()
  assert.equal(attempts, 2)
})
