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
  return createStreamingScenario({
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
      const chip = '[data-testid="subagent-activity-chip"]'
      await control.command('waitFor', chip, { timeoutMs: uiTimeoutMs })
      await control.command('click', chip)
      const panel = '[data-testid="subagent-conversation-scroll"]'
      await control.command('waitFor', panel, {
        text: SUBAGENT_CHILD_PARTIAL,
        timeoutMs: uiTimeoutMs,
      })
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
