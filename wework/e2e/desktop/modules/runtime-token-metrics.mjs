import assert from 'node:assert/strict'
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

const summaryVisible = snapshot => snapshot.testIds.includes('runtime-token-metrics-trigger')

/**
 * Exercises the real preference store, runtime stream parser, metrics store and
 * composer. Only the upstream model response is simulated.
 */
export function createRuntimeTokenMetricsChecks({ uiTimeoutMs }) {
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

      await setRuntimeTokenMetricsEnabled(control, false)
      await waitForSnapshot(
        control,
        snapshot => !summaryVisible(snapshot),
        'Disabling the preference did not hide the runtime metrics indicator',
        uiTimeoutMs
      )
      await setRuntimeTokenMetricsEnabled(control, true)
      await waitForSnapshot(
        control,
        summaryVisible,
        'Re-enabling the preference did not restore the runtime metrics indicator',
        uiTimeoutMs
      )
    },
  }
}
