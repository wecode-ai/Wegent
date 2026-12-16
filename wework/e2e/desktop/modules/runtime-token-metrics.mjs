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
const TRIGGER = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="runtime-token-metrics-trigger"]`
const SUMMARY = `${TRIGGER} [data-testid^="runtime-token-summary"]`
const POPOVER = '[data-testid="runtime-token-metrics-popover"]'
const TOGGLE = '[data-testid="general-runtime-token-metrics-toggle"]'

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
  return {
    async handleModelRequest(body, response, id) {
      if (!latestModelInputText(body).includes(PROMPT)) return false
      const stream = streamingEvents(id, COMPLETION, 'final_answer')
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.flushHeaders()
      response.write(sse(stream.start))
      // Spread the deltas over time so the trailing speed window has real data.
      for (const chunk of COMPLETION.match(/.{1,8}/g) ?? []) {
        response.write(sse(textDeltaEvents(stream.itemId, chunk)))
        await new Promise(resolve => setTimeout(resolve, 20))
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
      await openNewChatWithE2EModel(control, uiTimeoutMs)
      await control.command('fill', COMPOSER_SELECTOR, { value: PROMPT })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForSnapshot(
        control,
        summaryVisible,
        'The runtime metrics indicator never appeared in the composer',
        uiTimeoutMs
      )
      const summary = await waitForValue(
        () => control.command('getText', SUMMARY),
        text => /tok\/s|缓存命中|cache/i.test(text),
        'The runtime metrics indicator never rendered a measurement',
        uiTimeoutMs
      )
      assert.match(summary, /tok\/s|缓存命中|cache/i)

      await control.command('click', TRIGGER)
      await waitForSnapshot(
        control,
        snapshot => snapshot.testIds.includes('runtime-token-metrics-popover'),
        'The runtime metrics popover did not open',
        uiTimeoutMs
      )
      const popover = await control.command('getText', POPOVER)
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
      // The settled snapshot must survive the popover interaction.
      assert.match(await control.command('getText', SUMMARY), /tok\/s|缓存命中|cache/i)

      // The metric is the lowest-priority composer chrome: it hides in a narrow
      // composer and comes back once the window widens again.
      const previousSize = JSON.parse(
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 720, height: 900 }),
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

      // A device preference has to survive a real Electron restart.
      await restartDesktopApp({ forceStop: true })
      await control.command('navigate', 'body', { value: '/settings/general' })
      await waitForSnapshot(
        control,
        snapshot => snapshot.testIds.includes('general-runtime-token-metrics-toggle'),
        'The settings page did not render after the restart',
        uiTimeoutMs
      )
      await control.command('waitFor', TOGGLE, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(
        await control.command('getAttribute', TOGGLE, { value: 'aria-checked' }),
        'false',
        'The restarted app did not restore the disabled metric preference'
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
      await waitForSnapshot(
        control,
        summaryVisible,
        'Re-enabling the preference did not restore the runtime metrics indicator',
        uiTimeoutMs
      )
    },
  }
}
