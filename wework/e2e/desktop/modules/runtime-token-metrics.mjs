import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForSnapshot } from './conversation-layout.mjs'
import { waitForValue } from './wait.mjs'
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

// The client publishes no speed until the first delta is at least 250ms old, so
// the fixture streams for well over a second before completing. Ending earlier
// would settle the turn before any sample existed, and the assertion would be
// reading a state the implementation never promised to produce.
const CHUNK_COUNT = 48
const CHUNK_INTERVAL_MS = 30

// A rendered measurement, for example "48 tok/s · 缓存 0%". The compact
// summary and the popover use the same plain format. The fixture streams 48
// chunks at 30ms, so a real sample is always positive: the pattern rejects
// the "0 tok/s" idle state and requires a non-zero numeric speed.
const MEASURED_SPEED = /(?:[1-9]\d*|0?\.\d*[1-9]) tok\/s/
// The fixture reports 4,096 input tokens with no cached tokens, so the cache
// rate must be exactly 0%. The label precedes the value in Chinese and
// follows it in the English compact summary.
const COLD_CACHE = /(?:缓存\s*0%|0%\s*cache)/i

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

  const waitForMeasuredSummary = (control, message) =>
    waitForValue(
      () => control.command('getText', SUMMARY),
      text => MEASURED_SPEED.test(text) && COLD_CACHE.test(text),
      message,
      uiTimeoutMs
    )

  return {
    async handleModelRequest(body, response, id) {
      const prompt = latestModelInputText(body)
      const completion = prompt.includes(SECOND_PROMPT)
        ? SECOND_COMPLETION
        : prompt.includes(PROMPT)
          ? COMPLETION
          : null
      if (!completion) return false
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
          responseCompleted(id, undefined, 4_096),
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
      assert.match(summary, MEASURED_SPEED)
      assert.match(summary, COLD_CACHE, 'The reported cache rate was not the expected 0%')

      await control.command('click', TRIGGER)
      await waitForSnapshot(
        control,
        snapshot => snapshot.testIds.includes('runtime-token-metrics-popover'),
        'The runtime metrics popover did not open',
        uiTimeoutMs
      )
      const popover = await waitForValue(
        () => control.command('getText', POPOVER),
        text => MEASURED_SPEED.test(text),
        'The popover did not show a measured output speed',
        uiTimeoutMs
      )
      assert.match(popover, /输出速度|Output speed/, 'The popover omitted output speed')
      assert.match(popover, /缓存读取|Cache read/, 'The popover omitted cached input tokens')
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
      assert.match(settled, MEASURED_SPEED)
      assert.match(settled, COLD_CACHE)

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
      assert.match(restored, MEASURED_SPEED)
      assert.match(restored, COLD_CACHE)
    },
  }
}
