// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { Channel, subscriptions, intents } from './channels.mjs'
import { transfers } from './frames.mjs'
import {
  programTransport,
  pageSize,
} from '../../packages/collaboration/src/project-integrations/frames.ts'
import { remoteJob } from '../../packages/collaboration/src/project-integrations/remote.ts'
import { observe } from '../../packages/collaboration/src/project-integrations/observations.ts'

describe('device collector transport', () => {
  it('splits UTF-8 safely in both directions and cannot reuse a command in a different project', async () => {
    const stream = transfers()
    const text = '甲'.repeat(pageSize - 10) + '🌾'.repeat(90000) + '中文'.repeat(50000)
    const raw = {
      async request(op, body) {
        expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(980000)
        if (op === 'upload') return stream.upload('12', body)
        if (op === 'chunk') return stream.chunk('12', body)
        expect(() => stream.consume('13', op, body)).toThrow('changed')
        const input = stream.consume('12', op, body)
        expect(() => stream.consume('12', op, body)).toThrow('changed')
        const reply = stream.response('12', 'a', input)
        expect(Buffer.byteLength(reply)).toBeLessThan(980000)
        return JSON.parse(reply).result
      },
    }
    expect(
      await programTransport(raw).request('preview', { text }, new AbortController().signal)
    ).toEqual({ text })
    expect(stream.active()).toBe(false)
  })

  it('a stop wins both during authorization and before the start arrives', async () => {
    const queue = intents()
    const signal = new AbortController().signal
    const ticket = crypto.randomUUID()
    const gate = Promise.withResolvers()
    let launches = 0
    async function launch(current) {
      await gate.promise
      current.throwIfAborted()
      launches++
    }
    const pending = queue.start('a', ticket, false, signal, launch)
    queue.cancel('a', ticket)
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(queue.start('a', ticket, false, signal, launch)).rejects.toThrow('changed')
    await queue.start('a', undefined, true, signal, launch)
    expect(launches).toBe(0)
    await queue.start('a', crypto.randomUUID(), false, signal, launch)
    expect(launches).toBe(1)
    queue.close()
  })

  it('reconciles stale lists after remount or disconnect without replaying a command or loading results', async () => {
    const lifetime = new AbortController()
    const channel = new Channel()
    let notify
    let connected = false
    const calls = []
    const events = subscriptions(id => notify?.(id))
    const remote = {
      async subscribe(id, wake) {
        notify = value => {
          if (value === id) wake()
        }
        return () => {
          notify = undefined
        }
      },
      async request(op, body) {
        calls.push(op)
        if (!connected) throw new Error('connection lost')
        return events.changes(body, () => channel)
      },
    }
    vi.useFakeTimers()
    const controller = remoteJob(
      { account: lifetime.signal, remote },
      { definition: { id: 'pulse' }, revision: 1 },
      () => {}
    )
    const unsubscribe = controller.subscribe({ notify() {}, changed() {} })
    try {
      await vi.advanceTimersByTimeAsync(45)
      expect(controller.snapshot().error?.code).toBe('offline')
      connected = true
      channel.update({ interval: 15000, lastRun: { at: 1, outcome: 'complete' } })
      await vi.advanceTimersByTimeAsync(1200)
      expect(controller.snapshot()).toMatchObject({ interval: 15000, lastRun: { at: 1 } })
      channel.update({
        interval: 15000,
        lastRun: { at: 2, outcome: 'waiting' },
        result: {
          report: { waiting: 0, pending: 0, steps: ['data.claim (occupied)'] },
          state: { text: 'x'.repeat(500000) },
        },
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(controller.snapshot().lastRun.at).toBe(2)
      expect(new Set(calls)).toEqual(new Set(['changes']))
      expect(channel.read().needsDecision).toBe(false)
      channel.update({ result: { report: { waiting: 1 } } })
      expect(channel.read().needsDecision).toBe(true)
      const report = {
        at: 3,
        mode: 'sync',
        outcome: 'complete',
        pending: 1,
        steps: ['actions.status'],
      }
      channel.update({ lastRun: report, result: { report } })
      expect(channel.read().needsDecision).toBe(true)
      expect(channel.read().lastRun.pending).toBe(1)
      expect(channel.read().lastRun).not.toHaveProperty('steps')
    } finally {
      unsubscribe()
      lifetime.abort()
      events.close()
      vi.useRealTimers()
    }
  })

  it('shares one wait for 64 watches, returns only changed headers and frees all listeners', async () => {
    const abort = new AbortController()
    vi.useFakeTimers()
    try {
      const channels = Array.from({ length: 64 }, () => new Channel())
      for (const channel of channels)
        channel.update({ interval: 15000, result: { state: { text: 'x'.repeat(500000) } } })
      let requests = 0
      let notify
      const events = subscriptions(id => notify?.(id))
      const transport = {
        async subscribe(id, wake) {
          notify = value => {
            if (value === id) wake()
          }
          return () => {
            notify = undefined
          }
        },
        request(op, body) {
          requests++
          return events.changes(body, ({ id }) => channels[id])
        },
      }
      const waiting = channels.map((channel, id) =>
        observe(transport, { id, version: channel.version }, abort.signal)
      )
      const done = Promise.allSettled(waiting)
      await vi.advanceTimersByTimeAsync(45)
      expect(requests).toBe(1)
      expect(channels[0].waiters.size).toBe(1)
      await vi.advanceTimersByTimeAsync(25000)
      expect(requests).toBe(1)
      channels[40].update({ ...channels[40].state, phase: 'reading' })
      expect(channels[0].waiters.size).toBe(0)
      await vi.advanceTimersByTimeAsync(45)
      expect(requests).toBe(2)
      const result = await waiting[40]
      expect(result.phase).toBe('reading')
      expect(result).not.toHaveProperty('result')
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256)
      for (const channel of channels)
        channel.update({ interval: 15000, lastRun: { at: 24, outcome: 'complete' } })
      await vi.advanceTimersByTimeAsync(45)
      expect(requests).toBe(3)
      expect((await done).every(item => item.status === 'fulfilled' && !item.value.result)).toBe(
        true
      )
      abort.abort()
      await vi.advanceTimersByTimeAsync(46_000)
      expect(notify).toBeUndefined()
      expect(channels.every(channel => !channel.waiters.size)).toBe(true)
    } finally {
      abort.abort()
      vi.useRealTimers()
    }
  })
})
