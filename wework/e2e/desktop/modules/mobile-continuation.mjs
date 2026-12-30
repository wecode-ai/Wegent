import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMobileLocalPayloadBuilders } from './mobile-local-payload-builders.mjs'
import {
  assistantMessage,
  codexRequestKind,
  isReplyPredictionRequest,
} from './response-protocol.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'

const start = 'MOBILE_START_HELD_TURN'
const guide = 'MOBILE_GUIDE_ACTIVE_TURN'
const queued = 'MOBILE_QUEUE_NEXT_TURN'
const guidedReply = 'MOBILE_GUIDANCE_RECEIVED'
const queuedReply = 'MOBILE_QUEUE_DRAINED'
const interruptStart = 'MOBILE_HOLD_FOR_INTERRUPT'
const replace = 'MOBILE_REPLACE_TURN'
const replacedReply = 'MOBILE_REPLACEMENT_COMPLETE'

async function verifyPreferences(request, deviceId, mobile) {
  const { createDevicePinSessions, RuntimeSessionCache, selectedOnlineDeviceId } = mobile
  const { items: devices } = await request('/devices/online')
  const other = devices.find(device => device.device_id !== deviceId)
  assert.ok(other, 'Device restoration needs two real devices')
  const directory = await mkdtemp(join(tmpdir(), 'mobile-preferences-'))
  try {
    const pins = join(directory, 'pins.json')
    const cache = join(directory, 'session.json')
    await writeFile(pins, '[]')
    const open = async () => ({
      pins: new Set(JSON.parse(await readFile(pins, 'utf8'))),
      save: next => writeFile(pins, JSON.stringify([...next])),
    })
    const storage = {
      read: async () => JSON.parse(await readFile(cache, 'utf8')),
      write: value => writeFile(cache, JSON.stringify(value)),
    }
    const connect = async () => {
      const session = createDevicePinSessions(open)('account')
      const ready = Promise.withResolvers()
      const close = session.subscribe(ready.resolve, ready.reject)
      return { session, close, pins: await ready.promise }
    }
    const first = await connect()
    const saving = first.session.toggle(other.device_id)
    await first.session.toggle(deviceId)
    first.close()
    await saving
    await new RuntimeSessionCache(null, storage).write({
      devices,
      selectedDeviceId: deviceId,
      allDevicesSelected: false,
      models: [],
      workByDevice: {},
    })
    const restored = await connect()
    assert.deepEqual([...restored.pins], [other.device_id, deviceId])
    restored.close()
    const snapshot = await new RuntimeSessionCache(null, storage).read()
    assert.equal(snapshot.selectedDeviceId, deviceId)
    assert.equal(selectedOnlineDeviceId(snapshot.devices, snapshot.selectedDeviceId), deviceId)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function mobileContinuation() {
  let active = false
  let held
  let sawQueue = false
  let interruptHeld = false
  let replaced = false
  const finishInterrupt = Promise.withResolvers()
  const release = Promise.withResolvers()
  return {
    async handleModel(body, response, reply) {
      if (
        !active ||
        isReplyPredictionRequest(body) ||
        ['compaction', 'prewarm'].includes(codexRequestKind(body))
      )
        return false
      const text = modelRequestTexts(body, 'user')
      if (text.includes(replace)) {
        replaced = true
        reply(response, [assistantMessage(replacedReply)])
      } else if (text.includes(interruptStart)) {
        interruptHeld = true
        await finishInterrupt.promise
        if (!response.destroyed) reply(response, [assistantMessage('Original turn')])
      } else if (text.includes(queued)) {
        sawQueue = true
        reply(response, [assistantMessage(queuedReply)])
      } else if (text.includes(guide)) {
        reply(response, [assistantMessage(guidedReply)])
      } else if (text.includes(start)) {
        held = true
        await release.promise
        reply(response, [assistantMessage('Initial mobile turn')])
      } else return false
      return true
    },

    async verify({ request, rpc, until, address, modelSelection }) {
      const { taskId, deviceId } = address
      const mobile = await loadMobileLocalPayloadBuilders()
      await verifyPreferences(request, deviceId, mobile)
      const {
        FollowUpQueue,
        FollowUpRegistry,
        pendingMessage,
        RuntimeTaskLifecycleProjection,
        remoteMessages,
        chatReducer,
        projectMobileRuntimeTranscript,
        hydrateRuntimeTranscript,
      } = mobile
      const api = remoteMessages((path, init) => request(path, JSON.parse(init.body)))
      const lifecycle = new RuntimeTaskLifecycleProjection()
      let displayed = []
      const received = text =>
        displayed.some(message => message.role === 'user' && message.content === text)
      const queue = new FollowUpQueue(
        {
          api,
          lifecycle,
          publish() {},
          captureReceipt(target) {
            assert.deepEqual(target, address, 'A follow-up must target the active remote task')
            return action => {
              assert.equal(
                action.type,
                'follow-up',
                'Expected an accepted remote follow-up receipt'
              )
              displayed = chatReducer(displayed, action)
              return true
            }
          },
        },
        new FollowUpRegistry(),
        address
      )
      const submit = (mode, text) =>
        queue.submit(mode, pendingMessage(crypto.randomUUID(), text, [], modelSelection))
      const idle = () =>
        until(
          () => rpc('runtime.tasks.get', { taskId }),
          result => result.task?.status === 'done',
          10_000,
          'Mobile continuation did not settle'
        )
      const read = async () =>
        projectMobileRuntimeTranscript(
          await request('/runtime-work/transcript', {
            ...address,
            limit: 100,
            includeFullContent: true,
          })
        )
      await idle()
      const previous = hydrateRuntimeTranscript([], await read(), [], false).messages
      const priorReply = previous.findLast(message => message.role === 'assistant')
      assert.ok(priorReply, 'The previous answer must be loaded before sending')
      active = true
      try {
        const sent = await api.sendMessage(address, start, crypto.randomUUID(), modelSelection)
        assert.equal(sent.accepted, true)
        await until(() => held, Boolean, 10_000, 'Mobile source did not reach the model')
        const running = hydrateRuntimeTranscript(previous, await read(), [], true).messages
        displayed = running
        const prior = running.findIndex(message => message.id === priorReply.id)
        assert.ok(
          prior >= 0 && running.findIndex(message => message.content.includes(start)) > prior,
          'Running mobile history must keep the previous answer before the new prompt'
        )
        queue.observe(true)
        assert.equal(await submit('guide', guide), '已发送引导')
        assert.ok(received(guide), 'Guidance receipt missing from the mobile conversation')
        assert.match(await submit('queue', queued), /^已加入队列/)
        assert.equal(received(queued), false, 'Queued draft displayed as delivered before drain')
        assert.equal(sawQueue, false, 'Queued message interrupted the active turn')
        release.resolve()
        await idle()
        queue.observe(false)
        await until(
          () => sawQueue && received(queued),
          Boolean,
          10_000,
          'Queued message did not reach both the model and the mobile conversation'
        )
        await idle()
        const page = await read()
        const live = hydrateRuntimeTranscript(displayed, page, [], true).messages
        const restored = hydrateRuntimeTranscript([], page, [], false).messages
        const ordered = messages => {
          let index = messages.findIndex(message => message.id === priorReply.id)
          assert.ok(index >= 0, 'Previous reply disappeared')
          for (const marker of [start, guide, guidedReply, queued, queuedReply]) {
            const matches = messages.flatMap((message, i) =>
              message.content.includes(marker) ? [i] : []
            )
            assert.equal(matches.length, 1, 'Missing or duplicated ' + marker)
            assert.ok(matches[0] > index, 'Out of order ' + marker)
            index = matches[0]
          }
        }
        ordered(live)
        ordered(restored)
        displayed = live
        const heldTurn = await api.sendMessage(
          address,
          interruptStart,
          crypto.randomUUID(),
          modelSelection
        )
        assert.equal(heldTurn.accepted, true)
        await until(() => interruptHeld, Boolean, 10_000, 'The turn to interrupt did not start')
        queue.observe(true)
        assert.equal(await submit('interrupt', replace), '已打断并发送')
        assert.ok(received(replace), 'Interrupt receipt missing from the mobile conversation')
        await until(() => replaced, Boolean, 10_000, 'The replacement did not reach the model')
        await idle()
        const final = hydrateRuntimeTranscript([], await read(), [], false).messages
        for (const marker of [replace, replacedReply]) {
          assert.equal(final.filter(item => item.content.includes(marker)).length, 1, marker)
        }
      } finally {
        finishInterrupt.resolve()
        release.resolve()
        active = false
      }
    },
  }
}
