import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { waitForValue } from './wait.mjs'

const marker = 'REMOTE_PERSONAL_CALENDAR_DEADLINE'

// Reuse two existing container replacements. Leave dispatch stopped across the first
// discovery so the second worker must re-admit already persisted Pending events.
export function createRemoteCalendarCheck({ workspacePath, workbenchReadyTimeoutMs }) {
  const ids = {
    first: randomUUID(),
    second: randomUUID(),
    stale: randomUUID(),
    foreign: randomUUID(),
  }
  const automationId = randomUUID()
  let calls = 0
  let release
  let queued
  return {
    handleHttp(body, response) {
      if (!modelRequestTexts(body).includes(marker)) return false
      const id = `remote-calendar-${++calls}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const finish = () =>
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('【已处理】【无需接手】本轮安排已完成'),
            responseCompleted(id),
          ])
        )
      if (calls === 1) release = finish
      else finish()
      return true
    },
    async prepare(rpc, userId, selectedModel) {
      const settings = await rpc('runtime.stand_in.personal.get', { userId })
      await rpc('runtime.stand_in.personal.save', {
        userId,
        settings: {
          ...settings,
          primary: {
            ...settings.primary,
            enabled: true,
            model: {
              runtime: 'codex',
              provider: selectedModel.provider,
              model_id: selectedModel.model_id,
            },
            workspace: {
              projectKey: 'calendar',
              workspacePath,
              executionMode: 'current_workspace',
            },
            calendar: { policy: { automatic: true, askBeforeAct: false, immediate: true } },
          },
        },
      })
      await rpc('runtime.automations.create', {
        automation: {
          id: automationId,
          version: 0,
          name: marker,
          prompt: marker,
          enabled: true,
          timezone: 'UTC',
          schedule: { type: 'interval', value: 1, unit: 'days' },
          conversationMode: 'independent',
          taskRequest: { standInOwner: { userId, roleId: '@primary' }, standInCalendar: {} },
          taskPayload: { runtime: 'codex', title: marker },
        },
      })
      await rpc('runtime.stand_in.personal.lifecycle', { userId, operation: 'stop' })
    },
    async seed(docker, userId) {
      await docker.seedCalendar({ automationId, ids, userId })
    },
    async verifyQueued(docker, userId) {
      const { statuses, events } = await docker.readCalendar({ ids, checkpoint: 'queued' })
      assert.deepEqual(statuses, {
        first: 'pending',
        second: 'pending',
        stale: 'needs_attention',
        foreign: 'pending',
      })
      assert.deepEqual(
        events.map(({ runId, owner }) => [runId, owner]),
        [
          [ids.first, userId],
          [ids.second, userId],
        ]
      )
      assert.equal(calls, 0)
      queued = events
    },
    async verifyExecution(docker, rpc, userId) {
      await rpc('runtime.stand_in.personal.lifecycle', { userId, operation: 'start' })
      try {
        await waitForValue(
          () => calls,
          count => count === 1,
          'Oldest personal calendar deadline did not reach the model',
          workbenchReadyTimeoutMs
        )
        await docker.readCalendar({ ids, checkpoint: 'running' })
        assert.equal(calls, 1, 'The second deadline must not overlap the held turn')
      } finally {
        release?.()
        release = null
      }
      const { statuses, events } = await docker.readCalendar({ ids, checkpoint: 'settled' })
      assert.equal(statuses.foreign, 'pending')
      assert.equal(statuses.stale, 'needs_attention')
      assert.deepEqual(events, queued, 'Restart must reuse the exact two owner events')
      assert.equal(calls, 2)
    },
    verifyNoReplay() {
      assert.equal(calls, 2, 'The next device restart must not replay a settled day')
    },
  }
}
