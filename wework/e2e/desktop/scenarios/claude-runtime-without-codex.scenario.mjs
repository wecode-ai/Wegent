import { createDesktopScenario as createClaudeRuntimeScenario } from './claude-runtime.scenario.mjs'

export function createDesktopScenario(input) {
  if (process.env.WEWORK_E2E_WITHOUT_CODEX !== '1') {
    throw new Error('The Claude Code independence checkpoint requires WEWORK_E2E_WITHOUT_CODEX=1')
  }
  return createClaudeRuntimeScenario(input, { includeCodexComparison: false })
}
