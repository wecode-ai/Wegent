import { createDesktopScenario as createStreamingScenario } from './streaming-text.scenario.mjs'
import { verifySubagentParentGuidance } from '../modules/subagent-parent-guidance.mjs'

/** Reuse the real subagent lifecycle, steering only while its final stream is held. */
export function createDesktopScenario(options) {
  let releaseChildText
  const subagentTextRelease = new Promise(resolve => {
    releaseChildText = resolve
  })
  const scenario = createStreamingScenario({
    ...options,
    checkpoint: 'streaming-subagent-guidance',
    subagentTextRelease,
    async beforeSubagentOutput(control) {
      await verifySubagentParentGuidance(control)
      releaseChildText()
    },
  })
  return {
    ...scenario,
    cleanup() {
      releaseChildText()
      scenario.cleanup()
    },
  }
}
