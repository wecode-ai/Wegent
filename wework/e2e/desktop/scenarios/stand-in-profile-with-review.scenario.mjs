import { addAllProjectScopes, openProjectScopeDetails } from '../modules/stand-in-flows.mjs'
import {
  openStandInExamples,
  openStandInSettings,
} from '../modules/stand-in-profile-navigation.mjs'
import assert from 'node:assert/strict'
import { createDesktopScenario as createProfile } from './stand-in-profile.scenario.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { focusLayers, readFocusPaint } from '../modules/focus-paint.mjs'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import { ensureExperimentalFeaturesDisabled } from '../modules/preferences-automation-flows.mjs'
import { openConnectionTypePicker } from '../modules/stand-in-flows.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { inCollaborationSidebar } from '../modules/workspace-flows.mjs'
import { waitForElementWidth } from '../modules/layout-metrics.mjs'
import { createWeeklyUserStory } from '../modules/stand-in-weekly-user-story.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const USER = 9001
const GUIDE = '[data-testid="stand-in-onboarding"]'
const CLIENT_TIME_ZONE = 'America/New_York'

async function openAssistantEntry(control, selector) {
  await control.command('waitFor', selector)
  const { text } = JSON.parse(await control.command('snapshot', selector))
  assert.doesNotMatch(text, /beta/i, `Unexpected Beta badge on ${selector}`)
  await control.command('clickWhenEnabled', selector)
}

export function onboardingArrangementIds(items) {
  const memoryId = `stand-in-memory-review-${USER}`
  const memory = items.filter(item => item.id === memoryId)
  assert.ok(memory.length <= 1, 'The scheduler must not duplicate the default memory review')
  if (memory.length) {
    assert.deepEqual(memory[0].taskRequest?.standInOwner, { userId: USER, roleId: '@primary' })
    assert.equal(memory[0].taskRequest?.standInCalendar?.template, 'memory_review')
    assert.equal(memory[0].conversationMode, 'independent')
    assert.equal(memory[0].notificationPolicy, 'attention_only')
  }
  // The native scheduler provisions this default independently of guide actions.
  // Every other arrangement remains part of the exact no-side-effects assertion.
  return items
    .filter(item => item.id !== memoryId)
    .map(item => item.id)
    .sort()
}

/** Checks first-use connection setup separately from the existing help examples. */
async function verifyGuideExamples(control, completed = false) {
  if (!completed) {
    const advanced = '[data-testid="stand-in-welcome-advanced"][aria-label="设置我的助理"]'
    await control.command('waitFor', `${advanced}, ${GUIDE}`, { visible: true })
    if ((await control.command('getElementCount', GUIDE, { visible: true })) === '0')
      await control.command('clickWhenEnabled', advanced)
    await control.command('waitFor', '[data-testid="stand-in-connection-type-picker"]')
    await control.command('waitFor', '[data-testid="stand-in-onboarding-complete"]:enabled')
    assert.equal(
      await control.command(
        'getElementCount',
        `${GUIDE} button[data-testid^="stand-in-onboarding-example-"]`
      ),
      '0'
    )
    assert.equal(
      await control.command('getElementCount', '[data-testid="stand-in-onboarding-summary"]'),
      '0'
    )
    return
  }
  for (const example of [
    'daily_brief',
    'meeting_prep',
    'project_followup',
    'dingtalk_reply',
    'weekly_review',
  ]) {
    await control.command('waitFor', `button[data-testid="stand-in-onboarding-example-${example}"]`)
  }
  const exampleLayout = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${GUIDE}, ${GUIDE} button[data-testid^="stand-in-onboarding-example-"]`,
      { value: 'includeText' }
    )
  )
  assert.equal(exampleLayout.length, 6)
  for (const item of exampleLayout) {
    assert.ok(
      item.clientWidth > 0 && item.scrollWidth <= item.clientWidth + 1,
      `${item.testId} must fit horizontally (scroll: ${item.scrollWidth}, client: ${item.clientWidth})`
    )
  }
  for (const selector of [
    `${GUIDE} input[type="checkbox"]`,
    `${GUIDE} input[type="time"]`,
    '[data-testid="stand-in-onboarding-review"]',
    '[data-testid="stand-in-onboarding-time"]',
  ]) {
    assert.equal(await control.command('getElementCount', selector), '0')
  }
  assert.equal(
    await control.command('getElementCount', '[data-testid="stand-in-onboarding-complete"]'),
    completed ? '0' : '1',
    'Only first-run onboarding has a completion action; reopened examples do not repeat setup'
  )
}

async function verifyGuideExampleFocus(control) {
  const example = '[data-testid="stand-in-onboarding-example-daily_brief"]'
  await withProjectRenderer(async (client, target) => {
    const capture = async () => {
      const response = await client({
        action: 'command',
        target,
        method: 'Runtime.evaluate',
        params: {
          returnByValue: true,
          awaitPromise: true,
          expression: `(async () => {
            const button = document.querySelector(${JSON.stringify(example)})
            const nodes = [button, button.parentElement]
            await Promise.allSettled(nodes.flatMap(node => node.getAnimations().map(a => a.finished)))
            return { focused: button.matches(':focus'), layers: nodes.map(${readFocusPaint}) }
          })()`,
        },
      })
      return response.result.value
    }
    const unfocused = await capture()
    assert.equal(unfocused.focused, false, 'The guide example must start unfocused')
    await control.command('nativePress', '[data-testid="stand-in-onboarding-close"]', {
      key: 'Tab',
    })
    await control.command('waitFor', `${example}:focus-visible`)
    const focused = await capture()
    assert.equal(focused.focused, true)
    assert.equal(
      focused.layers.reduce(
        (count, paint, index) => count + focusLayers(paint, unfocused.layers[index]),
        0
      ),
      1,
      'The first guide example should have a single keyboard focus indicator'
    )
  })
}

async function openCalendarReviewTemplate(control) {
  await openStandInSettings(control)
  await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
  await openConnectionTypePicker(control)
  await control.command('click', '[data-testid="stand-in-time-connections"]')
  await control.command('clickWhenEnabled', '[data-testid="stand-in-weekly-review-template"]')
  await control.command('waitFor', '[data-testid="automation-name-input"]')
}

/** Add review coverage to the existing CI checkpoint without another app build or startup. */
export function createDesktopScenario(options) {
  const original = createProfile(options)
  const weeklyStory = createWeeklyUserStory(options)
  let readEvidence = false
  let reviewCall
  let reviewSequence = 0
  const reviewTaskIds = new Set()
  const pendingReviewReads = []
  const requestReviewRead = (body, name, args) => {
    reviewCall = { name, args, id: `review-call-${++reviewSequence}` }
    return emitReviewRead(body)
  }
  const emitReviewRead = body =>
    mcpToolRequestEvents(body, {
      toolName: reviewCall.name,
      directToolName: `mcp__wework_stand_in__${reviewCall.name}`,
      argumentsValue: reviewCall.args,
      searchCallId: `${reviewCall.id}-search`,
      toolCallId: reviewCall.id,
    }).events
  return {
    ...original,
    verifiesStandInOnboarding: true,
    async prepareApp(context) {
      await original.prepareApp?.(context)
      context.appEnvironment.TZ = CLIENT_TIME_ZONE
    },
    async handleHttp(req, response, url) {
      if (await weeklyStory.handleHttp(req, response, url)) return true
      if (req.method === 'POST' && ['/responses', '/v1/responses'].includes(url.pathname)) {
        const body = await readRequestBody(req)
        if (
          !isReplyPredictionRequest(body) &&
          JSON.stringify(body.input ?? []).includes('The host fixes the read window')
        ) {
          let events
          if (!reviewCall) {
            events = requestReviewRead(body, 'list_tasks', {})
          } else if (!requestContainsToolOutput(body, reviewCall.id)) {
            events = emitReviewRead(body)
          } else {
            const page = JSON.parse(readMcpToolOutput(body, reviewCall.id))
            if (reviewCall.name === 'list_tasks') {
              for (const item of page.items) reviewTaskIds.add(item.taskId)
              if (page.hasMore) {
                assert.equal(typeof page.nextCursor, 'string')
                events = requestReviewRead(body, 'list_tasks', { cursor: page.nextCursor })
              } else {
                assert.ok(reviewTaskIds.has(`stand-in-chat-${USER}-primary`))
                events = requestReviewRead(body, 'read_task', {
                  taskId: `stand-in-chat-${USER}-primary`,
                })
              }
            } else {
              assert.equal(page.success, true)
              if (Array.isArray(page.messages)) {
                readEvidence ||= page.messages.length > 0
                for (const message of page.messages) {
                  if (message.contentComplete === false) {
                    assert.equal(typeof message.messageContentCursor, 'string')
                    pendingReviewReads.push({ messageContentCursor: message.messageContentCursor })
                  }
                }
                if (page.hasMoreBefore) {
                  assert.equal(typeof page.beforeCursor, 'string')
                  pendingReviewReads.push({ beforeCursor: page.beforeCursor })
                }
              } else {
                assert.equal(typeof page.content, 'string')
                if (page.contentComplete === false) {
                  assert.equal(typeof page.messageContentCursor, 'string')
                  pendingReviewReads.unshift({ messageContentCursor: page.messageContentCursor })
                }
              }
              if (pendingReviewReads.length) {
                events = requestReviewRead(body, 'read_task', {
                  taskId: `stand-in-chat-${USER}-primary`,
                  ...pendingReviewReads.shift(),
                })
              } else {
                assert.ok(readEvidence, 'The real transcript must contain review evidence')
                events = [assistantMessage('WEEKLY_REVIEW_VERIFIED：已根据工作对话给出改进建议。')]
              }
            }
          }
          const id = `review-${Date.now()}`
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
          return true
        }
      }
      return original.handleHttp(req, response, url)
    },
    setCloudEnvironment(environment, token) {
      original.setCloudEnvironment(environment, token)
    },
    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, options.uiTimeoutMs)
      const arrangementIds = async () =>
        onboardingArrangementIds((await rpc('runtime.automations.list', {})).items)
      const initialScheduleIds = await arrangementIds()
      await ensureExperimentalFeaturesDisabled(control)
      await openAssistantEntry(control, '[data-testid="personal-stand-in-button"]')
      await verifyGuideExamples(control)
      const tip = `${GUIDE} [data-testid="capability-tip"]`
      await control.command('waitFor', tip, {
        text: '我可以把任务交给你的其他电脑执行',
        timeoutMs: 5000,
      })
      await control.command('clickWhenEnabled', `${tip} [data-testid="capability-tip-toggle"]`)
      await control.command('waitFor', tip, { text: '允许远程访问本机任务', timeoutMs: 3000 })
      await control.command('clickWhenEnabled', `${tip} [data-testid="capability-tip-dismiss"]`)
      await control.command('waitFor', tip, { visible: false, timeoutMs: 3000 })
      await options.captureScreenshot(control, 'review-01-onboarding-desktop.png')
      await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 760, height: 850 }),
      })
      await waitForElementWidth(
        control,
        '[data-testid="stand-in-onboarding"]',
        width => width <= 760,
        'narrow review onboarding'
      )
      const [narrow] = JSON.parse(
        await control.command('getElementMetrics', '[data-testid="stand-in-onboarding"]')
      )
      assert.ok(
        narrow.scrollWidth <= narrow.clientWidth,
        'Onboarding must not overflow horizontally'
      )
      await options.captureScreenshot(control, 'review-02-onboarding-narrow.png')
      await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 1280, height: 720 }),
      })
      await control.command('navigate', 'body', { value: '/settings/appearance' })
      await control.command('clickWhenEnabled', '[data-testid="appearance-mode-dark"]')
      await control.command('waitFor', 'html[data-theme="dark"]')
      await control.command('navigate', 'body', { value: '/stand-in' })
      await verifyGuideExamples(control)
      await options.captureScreenshot(control, 'review-03-onboarding-dark.png')
      await control.command('navigate', 'body', { value: '/settings/appearance' })
      await control.command('clickWhenEnabled', '[data-testid="appearance-mode-light"]')
      await control.command('waitFor', 'html[data-theme="light"]')
      await control.command('navigate', 'body', { value: '/stand-in' })
      await verifyGuideExamples(control)
      await control.command('click', '[data-testid="stand-in-onboarding-close"]')
      await control.command('waitFor', GUIDE, { visible: false })
      assert.equal(
        (await rpc('runtime.stand_in.onboarding.get', { userId: USER })).state.completed,
        false
      )
      assert.deepEqual(
        await arrangementIds(),
        initialScheduleIds,
        'Closing the introduction must not create any arrangement beyond the native memory default'
      )
      await verifyGuideExamples(control)
      const beforeSetup = await rpc('runtime.stand_in.personal.get', { userId: USER })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-projects-connection"]')
      await addAllProjectScopes(control)
      assert.deepEqual(
        await rpc('runtime.stand_in.personal.get', { userId: USER }),
        beforeSetup,
        'Selecting a scope must remain a draft until saving'
      )
      const saveConnection = '[data-testid="stand-in-onboarding-save-connections"]'
      const concurrentSettings = await rpc('runtime.stand_in.personal.save', {
        userId: USER,
        settings: {
          ...beforeSetup,
          primary: {
            prompt: '',
            ...beforeSetup.primary,
            enabled: false,
            preferences: 'E2E concurrent settings',
          },
        },
      })
      await control.command('clickWhenEnabled', saveConnection)
      await control.command('waitFor', '[data-testid="stand-in-onboarding-setup"] [role="alert"]')
      assert.equal(
        (await rpc('runtime.stand_in.onboarding.get', { userId: USER })).state.completed,
        false,
        'A version conflict must not complete setup or overwrite concurrent settings'
      )
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-onboarding-settings-retry"]'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-onboarding-discard"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-projects-connection"]')
      await addAllProjectScopes(control)
      await control.command('waitFor', saveConnection, { enabled: true })
      await options.captureScreenshot(control, 'onboarding-project-scope-before-save.png', GUIDE)
      await control.command('clickWhenEnabled', saveConnection)
      await control.command('waitFor', '[data-testid="stand-in-project-open-scope-projects"]')
      await control.command('waitFor', saveConnection, { visible: false })
      assert.equal(
        await control.command('getElementCount', '[data-testid="stand-in-onboarding-complete"]'),
        '0'
      )
      const savedConnection = await rpc('runtime.stand_in.personal.get', { userId: USER })
      assert.equal(savedConnection.primary.collaboration.allProjects, true)
      assert.equal(savedConnection.primary.enabled, false)
      assert.equal(
        (await rpc('runtime.stand_in.onboarding.get', { userId: USER })).state.completed,
        false
      )
      await options.captureScreenshot(control, 'onboarding-project-scope-saved.png', GUIDE)
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-onboarding-connections-back"]'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-onboarding-complete"]')
      await control.command('waitFor', GUIDE, { visible: false })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await control.command('waitFor', '[data-testid="stand-in-details-open"]')
      const afterSetup = await rpc('runtime.stand_in.personal.get', { userId: USER })
      const roleSelector = '[data-testid="stand-in-role-selector"]'
      await control.command('waitFor', `${roleSelector} [data-testid="stand-in-primary-open"]`, {
        text: '默认助理',
      })
      assert.equal(
        await control.command(
          'getElementCount',
          `${roleSelector} [data-testid^="stand-in-overview-role-"]`
        ),
        '0',
        'First-time setup must display only the primary stand-in'
      )
      assert.deepEqual(afterSetup.roles, [], 'First-time setup must not save a scenario role')
      assert.equal(afterSetup.primary.enabled, true, 'Starting chat enables the stand-in')
      assert.equal(afterSetup.primary.preferences, 'E2E concurrent settings')
      assert.equal(afterSetup.primary.collaboration.enabled, true)
      assert.equal(afterSetup.primary.collaboration.allProjects, true)
      assert.equal(afterSetup.primary.connections?.length ?? 0, 0)
      assert.deepEqual(
        afterSetup.roles.map(role => ({ ...role, version: 0 })),
        concurrentSettings.roles.map(role => ({ ...role, version: 0 })),
        'Onboarding must preserve existing scenario roles'
      )
      assert.equal(
        (await rpc('runtime.stand_in.onboarding.get', { userId: USER })).state.completed,
        true
      )
      assert.deepEqual(
        await arrangementIds(),
        initialScheduleIds,
        'Completing the guide must not create any arrangement beyond the native memory default'
      )
      // Changing the connection later reuses the same settings UI without repeating setup.
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-connections-open"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-add-projects-connection"]')
      await openProjectScopeDetails(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-list-mode"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-project-list-mode-off"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
      await control.command('waitFor', '[data-testid="stand-in-path-scope"]', {
        visible: false,
      })
      await control.command('waitFor', '[data-testid="stand-in-project-add-scope"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
      await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', {
        visible: false,
      })
      const connectedLater = await rpc('runtime.stand_in.personal.get', { userId: USER })
      assert.equal(connectedLater.primary.enabled, true)
      assert.equal(connectedLater.primary.collaboration.enabled, true)
      assert.equal(connectedLater.primary.collaboration.allProjects, false)
      assert.equal(connectedLater.primary.collaboration.policy.immediate, false)
      await openStandInExamples(control)
      await verifyGuideExamples(control, true)
      await verifyGuideExampleFocus(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-onboarding-close"]')
      await control.command('waitFor', GUIDE, { visible: false })
      assert.equal(
        (await rpc('runtime.stand_in.onboarding.get', { userId: USER })).state.completed,
        true,
        'Closing usage examples must preserve completed onboarding'
      )
      assert.deepEqual(
        await arrangementIds(),
        initialScheduleIds,
        'Closing usage examples must not create any arrangement beyond the native memory default'
      )
      await openStandInExamples(control)
      await verifyGuideExamples(control, true)
      await control.command(
        'nativePress',
        '[data-testid="stand-in-onboarding-example-weekly_review"]',
        {
          key: 'Enter',
        }
      )
      await control.command('waitFor', GUIDE, { visible: false })
      await control.command(
        'waitFor',
        '[data-testid="stand-in-conversation"] [data-testid="chat-message-input"]',
        {
          text: '每周回顾本设备',
        }
      )
      assert.deepEqual(
        await arrangementIds(),
        initialScheduleIds,
        'Choosing a review example must fill a draft without scheduling it'
      )
      await options.captureScreenshot(control, 'review-04-review-example-draft.png')
      await openCalendarReviewTemplate(control)
      await control.command('clickWhenEnabled', '[data-testid="automation-frequency-settings"]')
      await control.command('waitFor', '[data-testid="automation-timezone-input"]')
      assert.equal(
        await control.command('getValue', '[data-testid="automation-timezone-input"]'),
        CLIENT_TIME_ZONE,
        'The weekly template must inherit the client timezone'
      )
      await control.command('fill', '[data-testid="automation-timezone-input"]', {
        value: 'Asia/Shanghai',
      })
      await control.command('click', '[data-testid="automation-cron-time"]')
      await control.command('scrollIntoView', '[data-testid="automation-cron-time-option-10:30"]')
      await control.command('clickWhenEnabled', '[data-testid="automation-cron-time-option-10:30"]')
      await control.command('waitFor', '[data-testid="automation-cron-time"]', { text: '10:30' })
      await control.command('clickWhenEnabled', '[data-testid="automation-save-button"]')
      await control.command('waitFor', '[data-testid="automation-save-button"]', { visible: false })
      const review = (await rpc('runtime.automations.list', {})).items.find(
        item => item.taskRequest?.standInCalendar?.template === 'weekly_review'
      )
      assert.ok(review)
      assert.equal(review.enabled, true)
      assert.equal(review.timezone, 'Asia/Shanghai')
      assert.equal(review.schedule.expression, '30 10 * * 1')
      assert.ok(review.nextRunAt, 'The scheduler must compute the next run for the edited timezone')
      const savedNext = new Intl.DateTimeFormat('en-US', {
        timeZone: review.timezone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(review.nextRunAt))
      const savedNextPart = type => savedNext.find(part => part.type === type)?.value
      assert.equal(savedNextPart('weekday'), 'Mon')
      assert.equal(savedNextPart('hour'), '10')
      assert.equal(savedNextPart('minute'), '30')
      await control.command('click', '[data-testid="stand-in-primary-profile-close"]')
      await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', {
        visible: false,
      })
      await rpc('runtime.automations.toggle', { automationId: review.id, enabled: false })
      await rpc('runtime.stand_in.onboarding.complete', { userId: USER, weeklyReview: true })
      assert.equal(
        (await rpc('runtime.automations.get', { automationId: review.id })).automation.enabled,
        false
      )
      await rpc('runtime.automations.delete', { automationId: review.id })
      await rpc('runtime.stand_in.onboarding.complete', { userId: USER, weeklyReview: true })
      assert.ok(
        !(await rpc('runtime.automations.list', {})).items.some(item => item.id === review.id)
      )
      assert.ok(
        !(await rpc('runtime.automations.list', {})).items.some(
          item => item.taskRequest?.standInCalendar?.template === 'weekly_review'
        ),
        'Completing the guide again must not recreate a deleted review'
      )

      // The original checkpoint retains every assertion and establishes its own model/calendar prerequisites.
      await original.verify(control)
      await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 1280, height: 720 }),
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await openCalendarReviewTemplate(control)
      assert.equal(
        await control.command('getValue', '[data-testid="automation-name-input"]'),
        '每周工作复盘'
      )
      await options.captureScreenshot(control, 'review-05-calendar-template.png')
      await control.command('clickWhenEnabled', '[data-testid="automation-save-button"]')
      await control.command('waitFor', '[data-testid="automation-save-button"]', { visible: false })
      const recreated = (await rpc('runtime.automations.list', {})).items.find(
        item => item.taskRequest?.standInCalendar?.template === 'weekly_review'
      )
      assert.ok(recreated)
      assert.equal(recreated.timezone, CLIENT_TIME_ZONE)
      assert.ok(
        recreated.nextRunAt,
        'The scheduler must compute the next run for the saved timezone'
      )
      const next = new Intl.DateTimeFormat('en-US', {
        timeZone: recreated.timezone,
        weekday: 'long',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(new Date(recreated.nextRunAt))
      const nextPart = type => next.find(part => part.type === type)?.value
      assert.equal(nextPart('weekday'), 'Monday')
      assert.equal(nextPart('hour'), '09')
      assert.equal(nextPart('minute'), '00')
      await control.command('click', `[data-testid="automation-open-${recreated.id}"]`)
      await control.command('click', `[data-testid="automation-detail-actions-${recreated.id}"]`)
      await control.command('click', '[data-testid="automation-run-now-button"]')
      await control.command('waitFor', '[data-testid="automation-run-history"]', {
        text: '已完成',
        timeoutMs: options.modelResponseTimeoutMs,
      })
      assert.equal(
        readEvidence,
        true,
        'The real scheduled execution must read authorized task history'
      )
      const runs = (await rpc('runtime.automation_runs.list', { automationId: recreated.id })).items
      const completed = runs.find(run => run.status === 'succeeded')
      assert.ok(completed?.taskId)
      await control.command('click', `[data-testid="automation-run-open-${completed.id}"]`)
      await control.command('waitFor', 'body', { text: 'WEEKLY_REVIEW_VERIFIED' })
      await options.captureScreenshot(control, 'review-06-report-conversation.png')
      await rpc('runtime.automations.delete', { automationId: recreated.id })
      await weeklyStory.verify(control, openCalendarReviewTemplate, CLIENT_TIME_ZONE)
      await ensureExperimentalFeaturesDisabled(control)
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]')
      const projects = await rpc('projects.list', {})
      const project = projects.find(row => row.name === `负责人上下文验证-${process.pid}`)
      assert.ok(project, 'Reuse the coordinator project from the original profile story')
      await control.command(
        'clickWhenEnabled',
        inCollaborationSidebar(`[data-testid="collaboration-workspace-project-${project.id}"]`)
      )
      await openAssistantEntry(control, '[data-testid="stand-in-open"]')
      await control.command('waitFor', '[data-testid="stand-in-dialog"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
      await control.command('waitFor', '[data-testid="stand-in-dialog"]', { visible: false })
    },
  }
}
