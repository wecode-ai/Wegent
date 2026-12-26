import assert from 'node:assert/strict'
import { ensureExperimentalFeaturesEnabled } from './preferences-automation-flows.mjs'
import { openStandInDetails, openStandInSettings } from './stand-in-profile-navigation.mjs'
import { openStoryPrimary, STORY_USER } from './stand-in-source-story-evidence.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { standInToolCall } from './stand-in-source-story-model.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const DUTY = '每周跟进版本交付进度，整理需要我判断的依赖。'
const WORK = '核对本周交付清单并汇总依赖。'
const OUTCOME = '已整理本周交付清单，尚待确认测试环境的使用时间。'
const PRIMARY = '@primary'

// Profile edits can also wake the coordinator. Only the planning story has actionable work.
export function createPlanningAssessment(onCreate) {
  let round = 0
  return function assess(body) {
    const read = `planning-read-${round}`
    const action = `planning-action-${round}`
    const acted = requestContainsToolOutput(body, action)
    if (!acted && !requestContainsToolOutput(body, read))
      return standInToolCall(body, read, 'read_intake', {})
    const output = readMcpToolOutput(body, acted ? action : read)
    // A profile save can revoke the batch at MCP entry or while ignore_events is queued.
    if (
      !onCreate &&
      (output === 'Coordinator batch or tool is no longer available' ||
        (acted &&
          (output === 'invalid task data: Coordinator batch is no longer current' ||
            output === 'invalid task data: Coordinator configuration changed')))
    ) {
      round++
      return [assistantMessage('批次已失效，停止处理。')]
    }
    if (acted) {
      const intent = JSON.parse(output)
      assert.equal(intent.status, 'pending')
      if (intent.kind === 'create_work') onCreate(intent.id)
      else assert.equal(intent.kind, 'ignore_events')
      round++
      return [assistantMessage('本轮检查完成。')]
    }
    const { snapshot } = JSON.parse(output)
    const plan = snapshot.events.find(event => event.kind === 'assistant_planning')
    if (!onCreate) assert.ok(plan, 'A planning request must carry an authorized planning event')
    if (!plan || !onCreate) {
      return standInToolCall(body, action, 'ignore_events', {
        eventIds: snapshot.events.map(event => event.id),
        reason: '无需额外跟进。',
      })
    }
    assert.deepEqual(plan.roleIds, [PRIMARY])
    assert.ok(
      JSON.stringify(snapshot).includes(DUTY),
      'The authorized intake must expose the saved responsibility'
    )
    return standInToolCall(body, action, 'create_work', {
      roleId: PRIMARY,
      eventIds: [plan.id],
      title: '本周交付依赖',
      message: WORK,
    })
  }
}

/** The owner sets a standing responsibility once. No handoff, check-now or schedule is sent. */
export function createPlanningStory({ captureScreenshot, modelResponseTimeoutMs }) {
  let active = false
  let actionId
  let executions = 0
  const assess = createPlanningAssessment(id => {
    actionId = id
  })
  return {
    handleModel(body, response) {
      if (!active || isReplyPredictionRequest(body)) return false
      const input = Array.isArray(body.input) ? body.input : []
      const latest = modelMessageText(input.findLast(item => item.role === 'user'))
      let events
      if (
        latest.includes('Review assistant responsibilities') ||
        latest.startsWith('Review this silent intake batch')
      ) {
        events = assess(body)
      } else if (latest.includes(WORK)) {
        executions++
        events = [assistantMessage(OUTCOME)]
      } else return false
      const id = `assistant-planning-${Date.now()}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control, rpc) {
      const owner = { userId: STORY_USER }
      await ensureExperimentalFeaturesEnabled(control)
      await openStoryPrimary(control)
      await openStandInSettings(control)
      const mode = testId('assistant-initiative-mode-autonomous')
      await control.command('clickWhenEnabled', mode)
      const interval = testId('assistant-initiative-interval')
      await control.command('fill', interval, { value: '0' })
      await control.command('waitFor', interval + '[aria-invalid="true"]')
      await control.command('fill', interval, { value: '120' })
      await control.command('fill', testId('assistant-initiative-limit'), { value: '2' })
      await control.command('fill', testId('stand-in-primary-ghost-prompt'), { value: DUTY })
      await control.command('scrollIntoView', testId('stand-in-primary-ghost-prompt'))
      await captureScreenshot(control, 'assistant-planning-01-standing-responsibility.png')
      active = true
      await control.command('clickWhenEnabled', testId('stand-in-primary-save'))
      await control.command('waitFor', testId('stand-in-primary-profile'), { visible: false })
      const saved = await rpc('runtime.stand_in.personal.get', owner)
      assert.equal(saved.primary.prompt, DUTY)
      assert.equal(saved.primary.enabled, true)
      assert.equal(saved.primary.model.runtime, 'codex')
      assert.equal(saved.primary.initiative.mode, 'autonomous')

      assert.equal(saved.primary.initiative.reviewIntervalMinutes, 120)
      assert.equal(saved.primary.initiative.maxConcurrentWork, 2)
      const processing = () => rpc('runtime.stand_in.processing.status', owner)
      const created = state =>
        state.actions.find(action => action.id === actionId && action.kind === 'create_work')
      const result = await until(
        processing,
        state => created(state)?.status === 'succeeded' && state.planning?.[PRIMARY]?.nextReviewAt,
        'Saving a responsibility must trigger planning and dispatch without a manual assignment',
        modelResponseTimeoutMs
      )
      const { lastReviewAt, nextReviewAt } = result.planning[PRIMARY]
      assert.ok(Date.parse(nextReviewAt) > Date.parse(lastReviewAt))
      const { taskId } = created(result).result
      assert.ok(taskId)
      await until(
        () => rpc('runtime.tasks.transcript', { taskId }),
        value =>
          value.running === false &&
          value.messages.some(
            message => message.role === 'assistant' && message.content?.includes(OUTCOME)
          ),
        'The real planning task must deliver its own work result',
        modelResponseTimeoutMs
      )
      assert.equal(executions, 1)
      await openStandInDetails(control)
      await control.command('clickWhenEnabled', testId(`stand-in-details-task-${taskId}`))
      await control.command('waitFor', testId('stand-in-details-activity'), { text: OUTCOME })
      await captureScreenshot(control, 'assistant-planning-02-completed-work.png')
      await control.command('clickWhenEnabled', testId('stand-in-details-back'))
      await openStandInSettings(control)
      const status = testId('assistant-initiative-status')
      // The processing status resource refreshes on a 15-second interval.
      await control.command('waitFor', status, { text: '下次规划', timeoutMs: 20_000 })
      await control.command('waitFor', mode + '[data-checked]')
      assert.equal(await control.command('getValue', interval), '120')
      assert.equal(await control.command('getValue', testId('stand-in-primary-ghost-prompt')), DUTY)
      await control.command('scrollIntoView', testId('stand-in-primary-ghost-prompt'))
      await captureScreenshot(control, 'assistant-planning-03-next-review.png')
    },
  }
}
