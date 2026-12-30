import { openInteractionInbox, reopenClearedInbox } from './pending-interactions-tab.mjs'
import { selectedToolCall } from './model-tool-calls.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import { createCloudProjectFixture } from './cloud-checkpoint-flows.mjs'
import { readSeededCloudPublicModel } from './cloud-model-recovery.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { fetchJson, selectE2EModel } from './shared.mjs'
import { reloadMainWindow, waitForWorkbenchDebugState } from './workspace-flows.mjs'
import { requestExecutor } from './executor-rpc.mjs'

const PROMPT = 'HUMAN_INTERACTIONS_REVIEW_ARCHIVED_TASK'
const QUESTION = '归档任务后，这条未回答的问题应从待办中移除。'
const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const ORIGINAL = `${ACTIVE} [data-testid="desktop-workbench-surface"][aria-hidden="false"]`
const PAGE = `${ACTIVE} [data-testid="runtime-interactions-page"]`
const COMPOSER = `${ACTIVE} [data-active-workbench-pane="true"] [data-testid="chat-message-input"][contenteditable="true"]`

export function archivedTaskInteractionEvents(body) {
  if (!JSON.stringify(body.input ?? '').includes(PROMPT)) return
  if (toolOutputText(body, PROMPT) !== null) return [assistantMessage('问题已提出，等待归档测试。')]
  return selectedToolCall(
    PROMPT,
    selectTool(body, 'request_user_input_async', { questions: [{ title: QUESTION }] }),
    1
  )
}

export function handleArchivedTaskInteractionModel(body, response) {
  const items = archivedTaskInteractionEvents(body)
  if (!items) return false
  response.end(createSse([responseCreated(PROMPT), ...items, responseCompleted(PROMPT)]))
  return true
}

/** Exercise real archival after the inbox has cached an unanswered question. */
export async function verifyArchivedTaskInteractionCleanup(control, timeoutMs) {
  // Open the preceding handled question through its history entry.
  await control.command('clickWhenEnabled', `${PAGE} [data-testid="interactions-history"]`)
  await control.command('waitFor', `${PAGE} [data-testid="interactions-history-count"]`, {
    visible: true,
  })
  await control.command('clickWhenEnabled', `${PAGE} [data-testid="interaction-open-original"]`)
  const newTask = `${ORIGINAL} [data-testid="new-chat-button"]`
  await control.command('waitFor', newTask, { visible: true })
  await control.command('click', newTask)
  await selectE2EModel(control, undefined, undefined, ORIGINAL)
  await control.command('fill', COMPOSER, { value: PROMPT })
  const send = `${ORIGINAL} [data-testid="send-message-button"]:not(:disabled)`
  await control.command('waitFor', send)
  await control.command('click', send)
  await control.command('waitFor', `${ORIGINAL} [data-testid="request-user-input-card"]`, {
    text: QUESTION,
    timeoutMs,
  })
  const state = await waitForWorkbenchDebugState(
    control,
    value => Boolean(value.workbench?.currentRuntimeTask?.taskId),
    'The archive regression must create a real runtime task',
    timeoutMs
  )
  const taskId = state.workbench.currentRuntimeTask.taskId
  await archivePendingInteraction(control, taskId, timeoutMs, { startsInHistory: true })
  const task = await requestExecutor(control, 'runtime.tasks.get', { taskId }, timeoutMs)
  assert.equal(task.code, 'task_archived', 'Inbox refresh must never restore an archived task')
}

export async function verifyCloudArchivedTaskInteractionCleanup(cloud, control, timeoutMs) {
  const workspacePath = join(cloud.runtimeWorkspaceRoot, 'archived-interaction')
  await mkdir(workspacePath, { recursive: true })
  const model = await readSeededCloudPublicModel(path =>
    fetchJson(cloud.backendUrl + path, {
      headers: { Authorization: 'Bearer ' + cloud.authToken },
    })
  )
  const { composerSelector } = await createCloudProjectFixture(
    control,
    workspacePath,
    model.name,
    model.displayName || model.modelId || model.name
  )
  await control.command('fill', composerSelector, { value: PROMPT })
  await control.command('clickWhenEnabled', `${ORIGINAL} [data-testid="send-message-button"]`, {
    timeoutMs,
  })
  await control.command('waitFor', `${ORIGINAL} [data-testid="request-user-input-card"]`, {
    text: QUESTION,
    timeoutMs,
  })
  const address = await readCloudProjectTask(control, cloud, workspacePath)
  await archivePendingInteraction(control, address.taskId, timeoutMs)
  await withCloudRuntimeRequest(cloud, async (_request, requestAck) => {
    const ack = await requestAck('runtime.tasks.get', { address }, address.deviceId)
    assert.equal(ack.ok, false)
    assert.equal(
      ack.error?.code,
      'task_archived',
      'Inbox refresh must never restore the cloud task'
    )
  })
}

async function archivePendingInteraction(
  control,
  taskId,
  timeoutMs,
  { startsInHistory = false } = {}
) {
  await openInteractionInbox(control)
  const historyCount = `${PAGE} [data-testid="interactions-history-count"]`
  if (startsInHistory) await control.command('waitFor', historyCount, { visible: true, timeoutMs })
  else await control.command('waitFor', PAGE, { visible: true, timeoutMs })
  if (startsInHistory || Number(await control.command('getElementCount', historyCount)) > 0)
    await control.command('clickWhenEnabled', `${PAGE} [data-testid="interactions-history"]`)
  await control.command('waitFor', `${PAGE} [data-testid="interaction-list-item"]`, {
    text: QUESTION,
    timeoutMs,
  })
  await control.command('click', `${PAGE} [data-testid="interaction-list-item"]`, {
    text: QUESTION,
  })
  await control.command('clickWhenEnabled', `${PAGE} [data-testid="interaction-open-original"]`)
  await control.command('hover', `[data-testid="runtime-local-task-row-${taskId}"]`)
  await control.command('click', `[data-testid="runtime-local-task-archive-${taskId}"]`)
  const toast = `[data-testid="runtime-local-task-archive-toast-${taskId}"]`
  await control.command('waitFor', toast, { visible: true, timeoutMs })
  // The archive request starts only after the undo window closes.
  await control.command('waitFor', toast, { visible: false, timeoutMs })
  await reopenClearedInbox(control)
  // Archival changes the inventory signature and can already be refreshing this page.
  await control.command('clickWhenEnabled', `${PAGE} [data-testid="interactions-refresh"]`)
  await control.command('waitFor', `${PAGE} [data-testid="interactions-empty"]`, {
    visible: true,
    timeoutMs,
  })
  // The empty placeholder changes during loading; the count spans a full background poll.
  await control.command('waitFor', `${PAGE} [data-testid="interactions-pending-count"]`, {
    text: '0',
    stableMs: 6_000,
    timeoutMs,
  })
  assert.equal(await control.command('getElementCount', `${PAGE} [role="alert"]`), '0')
  await reloadMainWindow(control, 'Archived pending work must remain absent after reload')
  await control.command('waitFor', `${PAGE} [data-testid="interactions-empty"]`, {
    visible: true,
    timeoutMs,
  })
  assert.equal(await control.command('getElementCount', `${PAGE} [role="alert"]`), '0')
}
