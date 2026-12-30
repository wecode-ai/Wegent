import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForSnapshot } from './conversation-layout.mjs'
import { waitForValue, withTimeout } from './wait.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  COMPOSER_SELECTOR,
  latestModelInputText,
  openNewChatWithE2EModel,
  responseCompleted,
  sse,
  streamingEvents,
  textDeltaEvents,
  waitForRuntimePaneReadyToSend,
} from './streaming-text-fixture.mjs'
import {
  ensureRuntimeTokenMetricsEnabled,
  setRuntimeTokenMetricsEnabled,
} from './preferences-automation-flows.mjs'

const PROMPT = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS'
const COMPLETION = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS_DONE'
const SECOND_PROMPT = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS_SECOND'
const SECOND_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS_SECOND_DONE'
const HELD_PROMPT = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS_HELD'
const HELD_COMPLETION = 'WEWORK_DESKTOP_E2E_RUNTIME_TOKEN_METRICS_HELD_DONE'

// The client exposes task speed only after the model call completes with usage.
// Stream long enough to produce a meaningful decode-time window before the
// response is completed.
const CHUNK_COUNT = 48
const CHUNK_INTERVAL_MS = 30

// A rendered measurement, for example "48 tok/s · 缓存 0%". The fixture
// streams 48 chunks at 30ms and reports 4,096 input tokens with no cached
// tokens, so every measured summary must have a strictly positive speed and
// a cache rate of exactly zero. Parse the numbers and assert the values
// instead of pattern-matching: substrings like "50% cache" must not satisfy
// the cold-cache expectation, and positive values like "5.0" are valid.
function parseMeasuredMetrics(text) {
  const speed = /([0-9]+(?:\.[0-9]+)?) tok\/s/.exec(text ?? '')
  const zhCache = /缓存\s*([0-9]+(?:\.[0-9]+)?)%/.exec(text ?? '')
  const enCache = /([0-9]+(?:\.[0-9]+)?)%\s*cache/i.exec(text ?? '')
  return {
    speed: speed ? Number(speed[1]) : null,
    cachePercent: zhCache ? Number(zhCache[1]) : enCache ? Number(enCache[1]) : null,
  }
}

const assertMeasuredMetrics = (text, label) => {
  const { speed, cachePercent } = parseMeasuredMetrics(text)
  assert.ok(
    speed !== null && Number.isFinite(speed),
    label + ': no numeric speed in ' + JSON.stringify(text)
  )
  assert.ok(
    speed > 0,
    label + ': speed must be positive, got ' + speed + ' in ' + JSON.stringify(text)
  )
  assert.ok(
    cachePercent !== null && Number.isFinite(cachePercent),
    label + ': no numeric cache rate in ' + JSON.stringify(text)
  )
  assert.strictEqual(
    cachePercent,
    0,
    label + ': cache rate must be exactly 0%, got ' + cachePercent + ' in ' + JSON.stringify(text)
  )
  return { speed, cachePercent }
}

const TRIGGER = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="runtime-token-metrics-trigger"]`
const SUMMARY = `${TRIGGER} [data-testid^="runtime-token-summary"]`
const POPOVER = '[data-testid="runtime-token-metrics-popover"]'
const TOGGLE = '[data-testid="general-runtime-token-metrics-toggle"]'
const SEND_BUTTON = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`

const summaryVisible = snapshot => snapshot.testIds.includes('runtime-token-metrics-trigger')

/**
 * Exercises the real preference store, runtime stream parser, metrics store and
 * composer. Only the upstream model response is simulated.
 */
export function createRuntimeTokenMetricsChecks({
  uiTimeoutMs,
  electronUserDataDirectory,
  restartDesktopApp,
}) {
  const readSavedPreference = async () =>
    JSON.parse(await readFile(join(electronUserDataDirectory, 'app-preferences.json'), 'utf8'))
      .runtimeTokenMetricsEnabled

  const submitPrompt = async (control, prompt) => {
    await openNewChatWithE2EModel(control, uiTimeoutMs)
    await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
    // Model restoration can still be pending after the helper returns, and a
    // disabled composer ignores Enter and silently drops the submit.
    await control.command('clickWhenEnabled', SEND_BUTTON, { timeoutMs: uiTimeoutMs })
  }

  const submitFollowUp = async (control, prompt) => {
    await control.command('fill', COMPOSER_SELECTOR, { value: prompt })
    await control.command('clickWhenEnabled', SEND_BUTTON, { timeoutMs: uiTimeoutMs })
  }

  let markHeldRequestStarted
  const heldRequestStarted = new Promise(resolve => {
    markHeldRequestStarted = resolve
  })
  let releaseHeldResponse
  const heldResponseReleased = new Promise(resolve => {
    releaseHeldResponse = resolve
  })
  let heldRequestSeen = false

  const waitForMeasuredSummary = (control, message) =>
    waitForValue(
      () => control.command('getText', SUMMARY),
      text => {
        const { speed, cachePercent } = parseMeasuredMetrics(text)
        return speed !== null && speed > 0 && cachePercent === 0
      },
      message,
      uiTimeoutMs
    )

  return {
    async handleModelRequest(body, response, id) {
      const prompt = latestModelInputText(body)
      const held = prompt.includes(HELD_PROMPT) && !heldRequestSeen
      const completion = prompt.includes(HELD_PROMPT)
        ? HELD_COMPLETION
        : prompt.includes(SECOND_PROMPT)
          ? SECOND_COMPLETION
          : prompt.includes(PROMPT)
            ? COMPLETION
            : null
      if (!completion) return false
      if (held) {
        heldRequestSeen = true
        markHeldRequestStarted()
        await heldResponseReleased
      }
      const stream = streamingEvents(id, completion, 'final_answer')
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.flushHeaders()
      response.write(sse(stream.start))
      const chunks = completion.match(/.{1,8}/g) ?? [completion]
      for (let index = 0; index < CHUNK_COUNT; index += 1) {
        response.write(sse(textDeltaEvents(stream.itemId, chunks[index % chunks.length])))
        await new Promise(resolve => setTimeout(resolve, CHUNK_INTERVAL_MS))
      }
      response.end(
        sse([
          ...stream.finish.filter(event => event.type !== 'response.completed'),
          responseCompleted(id, undefined, 4_096, 96),
        ])
      )
      return true
    },

    async verify(control) {
      await ensureRuntimeTokenMetricsEnabled(control)
      await submitPrompt(control, PROMPT)
      await waitForSnapshot(
        control,
        summaryVisible,
        'The runtime metrics indicator never appeared in the composer',
        uiTimeoutMs
      )
      const summary = await waitForMeasuredSummary(
        control,
        'The runtime metrics indicator never rendered a measured speed and cache rate'
      )
      assertMeasuredMetrics(summary, 'streaming summary')

      await control.command('click', TRIGGER)
      await waitForSnapshot(
        control,
        snapshot => snapshot.testIds.includes('runtime-token-metrics-popover'),
        'The runtime metrics popover did not open',
        uiTimeoutMs
      )
      const overview = await control.command('getText', POPOVER)
      assert.match(overview, /最近一次|Latest/, 'Missing most recent speed')
      assert.match(overview, /任务平均|Task avg/, 'Missing weighted average')
      assert.match(overview, /实测峰值|Measured peak/, 'Missing measured peak')
      await control.command('click', '[data-testid="runtime-token-metrics-details"]')
      const popover = await waitForValue(
        () => control.command('getText', POPOVER),
        text => {
          const { speed } = parseMeasuredMetrics(text)
          return speed !== null && speed > 0
        },
        'The popover did not show a measured output speed',
        uiTimeoutMs
      )
      assert.match(popover, /输出速度|Output speed/, 'The popover omitted output speed')
      assert.match(popover, /缓存读取|Cache read/, 'The popover omitted cached input tokens')
      assert.match(popover, /本任务统计|Task statistics/, 'The popover omitted the task scope')
      assert.match(
        popover,
        /平均首字等待|Average first token wait/,
        'The popover omitted first-token wait'
      )
      assert.doesNotMatch(
        popover,
        /上下文窗口|Context window|压缩上下文|Compact context|测速中|Measuring|最近一次调用|Latest call/,
        'The popover duplicated context occupancy or retained the removed transient states'
      )
      await control.command('press', 'body', { key: 'Escape' })
      await waitForSnapshot(
        control,
        snapshot => !snapshot.testIds.includes('runtime-token-metrics-popover'),
        'Escape did not close the runtime metrics popover',
        uiTimeoutMs
      )
      await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
      const settled = await waitForMeasuredSummary(
        control,
        'The settled summary lost its speed or cache rate'
      )
      assertMeasuredMetrics(settled, 'settled summary')

      await submitFollowUp(control, HELD_PROMPT)
      await withTimeout(
        heldRequestStarted,
        uiTimeoutMs,
        'The held follow-up model request did not start'
      )
      try {
        const heldSummary = await control.command('getText', SUMMARY)
        assertMeasuredMetrics(heldSummary, 'summary while the next call is waiting')
      } finally {
        releaseHeldResponse()
      }
      await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
      const afterHeld = await waitForMeasuredSummary(
        control,
        'The summary lost its measured value after the held follow-up completed'
      )
      assertMeasuredMetrics(afterHeld, 'summary after the held follow-up')

      // The metric is the lowest-priority composer chrome: it hides in a
      // genuinely narrow composer and comes back once the window widens again.
      // The 640px toolbar threshold keeps the metric visible in the
      // conversation reading column at ordinary window sizes, so the narrow
      // case needs a window small enough that the toolbar drops well below the
      // threshold on every layout; 560px measures roughly 520px of toolbar.
      const previousSize = JSON.parse(
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 560, height: 900 }),
        })
      )
      try {
        await waitForSnapshot(
          control,
          snapshot => !summaryVisible(snapshot),
          'Narrowing the window did not hide the runtime metrics indicator',
          uiTimeoutMs
        )
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 1440, height: 900 }),
        })
        await waitForSnapshot(
          control,
          summaryVisible,
          'Widening the window did not restore the runtime metrics indicator',
          uiTimeoutMs
        )
      } finally {
        await control.command('setMainWindowSize', 'body', { value: JSON.stringify(previousSize) })
      }

      await setRuntimeTokenMetricsEnabled(control, false)
      await waitForSnapshot(
        control,
        snapshot => !summaryVisible(snapshot),
        'Disabling the preference did not hide the runtime metrics indicator',
        uiTimeoutMs
      )
      assert.equal(
        await readSavedPreference(),
        false,
        'Disabling the metric display did not persist to disk'
      )

      // A device preference has to survive a real Electron restart. The switch
      // can render its default (on, disabled) before the saved preference
      // loads, so the state is asserted through the attribute until it settles
      // and through the preference file, both of which are independent of
      // whether the settings page happens to be scrolled to the row.
      await restartDesktopApp({ forceStop: true })
      await control.command('navigate', 'body', { value: '/settings/general' })
      await waitForSnapshot(
        control,
        snapshot => snapshot.testIds.includes('general-runtime-token-metrics-toggle'),
        'The settings page did not render after the restart',
        uiTimeoutMs
      )
      await waitForValue(
        () => control.command('getAttribute', TOGGLE, { value: 'aria-checked' }),
        checked => checked === 'false',
        'The restarted app did not restore the disabled metric preference',
        uiTimeoutMs
      )
      assert.equal(
        await readSavedPreference(),
        false,
        'Restarting Wework rewrote the disabled metric preference'
      )

      await setRuntimeTokenMetricsEnabled(control, true)
      assert.equal(
        await readSavedPreference(),
        true,
        'Re-enabling the metric display did not persist to disk'
      )
      // Disabling cleared the snapshots, so restoration needs a fresh measured
      // turn before the indicator can render anything.
      await submitPrompt(control, SECOND_PROMPT)
      await waitForSnapshot(
        control,
        summaryVisible,
        'Re-enabling the preference did not restore the runtime metrics indicator',
        uiTimeoutMs
      )
      const restored = await waitForMeasuredSummary(
        control,
        'The indicators did not measure again after the preference was re-enabled'
      )
      assertMeasuredMetrics(restored, 'restored summary')
    },
  }
}
