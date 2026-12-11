import assert from 'node:assert/strict'
import { toolOutputText } from './response-protocol.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  LATE_BOUND_PROJECT_SPACE_COMPLETION_TEXT,
  LATE_BOUND_PROJECT_SPACE_PROMPT,
  sendPromptUntilScenarioRequest,
} from './shared.mjs'

export async function verifyLateBoundIssueTools(control, composerSelector, expectedIssue) {
  const scenario = 'late_bound_project_space'
  const previousRequests = control.scenarioRequests.get(scenario)?.length ?? 0
  control.setScenario(scenario)
  // Establish native admission before timing the four-request MCP loop.
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    LATE_BOUND_PROJECT_SPACE_PROMPT,
    scenario
  )
  await control.awaitScenarioRequestCount(scenario, previousRequests + 4)
  if (expectedIssue) {
    const request = control.scenarioRequests.get(scenario)[previousRequests + 2]
    const context = JSON.parse(toolOutputText(request.body, 'late-bound-project-space-context'))
    assert.equal(String(context.space_id), String(expectedIssue.projectId))
    assert.equal(context.item_id, expectedIssue.itemId)
  }
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: LATE_BOUND_PROJECT_SPACE_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="work-item-guide-open-summary"]')
  await control.command('waitFor', '[data-testid="work-item-context-panel"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const detailsButton = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="work-item-open-details"]`
  const panelShell = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
  await control.command('click', `${detailsButton}[aria-expanded="true"]`)
  await control.command('waitFor', `${panelShell}[data-panel-present="false"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `${detailsButton}[aria-expanded="false"]`)
  await control.command(
    'waitFor',
    `${panelShell}[aria-hidden="false"] [data-testid="work-item-context-panel"]`,
    { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', `${detailsButton}[aria-expanded="true"]`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}
