import assert from 'node:assert/strict'
import { waitForSnapshot } from './conversation-layout.mjs'
import { sendPrompt, verifyUserMessageNavigation } from './conversation-navigation.mjs'
import {
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_REQUEST_TIMEOUT_MS,
  WORKBENCH_READY_TIMEOUT_MS,
} from './shared.mjs'
import { waitForTaskRowByText } from './task-state-flows.mjs'
import { waitForValue } from './wait.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const TASK_ROW_PREFIX = 'runtime-local-task-row-'

export async function openProjectConversation(
  control,
  { projectRowSelector, composerSelector, stableMs }
) {
  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`
  )
  await Promise.all([
    control.command('waitFor', '[data-testid="project-work-button"]', {
      text: 'workspace',
      stableMs,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }),
    control.command('waitFor', composerSelector, {
      stableMs,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    }),
  ])
}

export async function submitProjectConversation(
  control,
  {
    composerSelector,
    scenario,
    prompt,
    expectedRequests = 1,
    modelTimeoutMs = MODEL_REQUEST_TIMEOUT_MS,
    taskTitle,
  }
) {
  const existingRows = new Set(JSON.parse(await control.command('snapshot', 'body')).testIds)
  control.setScenario(scenario)
  const targetCount = (control.scenarioRequests.get(scenario)?.length ?? 0) + expectedRequests
  const waitForModel = () => control.awaitScenarioRequestCount(scenario, targetCount, modelTimeoutMs)
  let request
  if (scenario === 'cloud_initial') {
    await sendPrompt(control, composerSelector, prompt)
    request = await waitForModel()
  } else {
    const [modelRequest] = await Promise.all([
      waitForModel(),
      sendPrompt(control, composerSelector, prompt),
    ])
    request = modelRequest
  }
  const isNewTaskRow = id => id.startsWith(TASK_ROW_PREFIX) && !existingRows.has(id)
  const taskRowTestId = taskTitle
    ? await waitForTaskRowByText(control, taskTitle)
    : (
        await waitForSnapshot(
          control,
          snapshot => snapshot.testIds.some(isNewTaskRow),
          'The initial task row was not available before its response completed'
        )
      ).testIds.find(isNewTaskRow)
  assert.ok(taskRowTestId && isNewTaskRow(taskRowTestId), 'The first send must create a task row')
  return { request, taskRowTestId }
}

export async function verifyCompletedProjectConversation({
  assistantText,
  control,
  projectRowSelector,
  screenshotPrefix,
  taskRowTestId,
  userText,
  workspacePath,
  deviceId,
  readTask,
}) {
  const taskId = taskRowTestId.slice(TASK_ROW_PREFIX.length)
  const readBinding = async () => {
    const state = await waitForWorkbenchDebugState(
      control,
      snapshot => {
        const task = currentRuntimeTaskFromDebugSnapshot(snapshot)
        return task?.taskId === taskId && task.deviceId && task.workspacePath
      },
      'The completed conversation did not select its bound Runtime task'
    )
    const binding = currentRuntimeTaskFromDebugSnapshot(state)
    return {
      taskId: binding.taskId,
      workspacePath: binding.workspacePath,
      deviceId: binding.deviceId,
    }
  }
  const binding = await readBinding()
  assert.equal(binding.workspacePath, workspacePath, 'The task must use the selected project')
  if (deviceId) assert.equal(binding.deviceId, deviceId, 'The task ran on the wrong Executor')
  await verifyUserMessageNavigation({
    assistantText,
    control,
    projectRowSelector,
    screenshotPrefix,
    taskRowTestId,
    userText,
  })
  assert.deepEqual(await readBinding(), binding, 'Reopening the project task changed its binding')
  const task = await waitForValue(
    () => readTask(binding),
    value => value?.status === 'done' && Boolean(value.threadId),
    'The selected Executor did not persist the completed project conversation',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.equal(task.taskId, taskId, 'The completed task must match the reopened conversation')
  assert.equal(task.workspacePath, workspacePath, 'The Executor persisted the wrong workspace')
}
