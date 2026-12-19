import assert from 'node:assert/strict'
import { createDesktopScenario as createStreamingScenario } from './streaming-text.scenario.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  COMPOSER_SELECTOR,
  SUBAGENT_CHILD_PARTIAL,
  SUBAGENT_CHILD_TOOL_MARKER,
  SUBAGENT_PROMPT,
} from '../modules/streaming-text-fixture.mjs'

export function createDesktopScenario(options) {
  const { uiTimeoutMs, restartDesktopApp, cloud } = options
  const { promise: subagentToolRelease, resolve: releaseTool } = Promise.withResolvers()
  return createStreamingScenario({
    subagentToolRelease,
    ...options,
    async verifyInterruptedSubagent(control) {
      await control.command('fill', COMPOSER_SELECTOR, { value: SUBAGENT_PROMPT })
      if (cloud) {
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
          { timeoutMs: uiTimeoutMs }
        )
      } else {
        await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      }
      // Both parent responses report the same usage. Hold the child until the ring renders.
      const ring = '[data-testid="context-usage-indicator"]'
      await control.command('waitFor', ring, { timeoutMs: uiTimeoutMs })
      const rootUsage = await control.command('getAttribute', ring, { value: 'aria-label' })
      releaseTool()
      const chip = '[data-testid="subagent-activity-chip"]'
      await control.command('waitFor', chip, { timeoutMs: uiTimeoutMs })
      await control.command('click', chip)
      const panel = '[data-testid="subagent-conversation-scroll"]'
      await control.command('waitFor', panel, {
        text: SUBAGENT_CHILD_PARTIAL,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        await control.command('getAttribute', ring, { value: 'aria-label' }),
        rootUsage,
        'The child tool response overwrote the main conversation context usage'
      )
      const address = await cloud?.readTask()
      if (cloud) {
        await cloud.interrupt(address)
      } else {
        await restartDesktopApp({ forceStop: true })
      }
      await control.command('waitFor', '[data-testid="assistant-stopped-notice"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="subagent-activity-status"]', {
        text: (await control.command('getAttribute', 'html', { value: 'lang' })).startsWith('en')
          ? 'Interrupted'
          : '已中断',
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', chip)
      await control.command('waitFor', panel, {
        text: SUBAGENT_CHILD_TOOL_MARKER,
        timeoutMs: uiTimeoutMs,
      })
      await cloud?.verifyRestoredTask(address)
    },
  })
}
