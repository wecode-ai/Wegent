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
  await verifyIssueDetailsToggle(control)
}

async function verifyIssueDetailsToggle(control) {
  const pane = `${ACTIVE_WORKBENCH_SELECTOR}[data-active-workbench-pane="true"]`
  const title = `${pane} [data-testid="work-item-guide-open-summary"]`
  const icon = `${pane} [data-testid="work-item-open-details"]`
  const shell = `${pane} [data-testid="right-workspace-panel-shell"]`
  const panel = `${shell}[aria-hidden="false"] [data-testid="work-item-context-panel"]`
  const close = async trigger => {
    await control.command('clickWhenEnabled', `${trigger}[aria-expanded="true"]`)
    await control.command('waitFor', `${shell}[data-panel-present="false"]`)
  }
  const open = async trigger => {
    await control.command('clickWhenEnabled', `${trigger}[aria-expanded="false"]`)
    await control.command('waitFor', panel, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  }

  // The local association flow can return to an already open Issue after switching tabs.
  await control.command('waitFor', title, { visible: true })
  if ((await control.command('getAttribute', title, { value: 'aria-expanded' })) === 'true') {
    await close(title)
  }
  await open(title)
  await close(title)
  await open(title)
  await close(icon)
  await open(icon)
  await control.command('waitFor', `${title}[aria-expanded="true"]`, { visible: true })
}
