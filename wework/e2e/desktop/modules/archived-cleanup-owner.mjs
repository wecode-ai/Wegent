import { requestExecutor } from './executor-rpc.mjs'
import { createSse, streamingTextEvents } from './response-protocol.mjs'
import { findRuntimeWorkTask, waitForCompletedOwnerTaskThread } from './runtime-task-evidence.mjs'
import { createSingleRootLocalProject, selectE2EModel } from './shared.mjs'

const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const INPUT = `${ACTIVE} [data-testid="chat-message-input"]`

export function localArchivedCleanupOwner({
  control,
  workspacePath,
  projectName,
  uiTimeoutMs,
  executorHome,
  codexSqliteHome,
}) {
  const open = () => createSingleRootLocalProject(control, workspacePath, projectName)
  return {
    open,
    openWorkspace: open,
    openAnother: () => control.command('clickWhenEnabled', '[data-testid="new-chat-button"]'),
    rpc: (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
    async readTask(taskId) {
      return findRuntimeWorkTask(
        JSON.parse(await control.command('getLocalRuntimeWork', 'body')),
        taskId
      )
    },
    executorHome,
    codexSqliteHome,
  }
}

export async function startArchivedCleanupTask({
  control,
  owner,
  prompt,
  answer,
  prepare,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  await control.command('waitFor', INPUT)
  await selectE2EModel(control)
  await prepare?.()
  await control.command('fill', INPUT, { value: prompt })
  await control.command('waitFor', `${ACTIVE} [data-testid="send-message-button"]`, {
    enabled: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('press', INPUT, { key: 'Enter' })
  await control.command('waitFor', `${ACTIVE} [data-testid="message-assistant"]`, {
    text: answer,
    timeoutMs: modelResponseTimeoutMs,
  })
  const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const selected = debug.workbench.currentRuntimeTask
  owner.verifySelected?.(selected)
  const threadId = await waitForCompletedOwnerTaskThread(
    owner.readTask,
    selected.taskId,
    uiTimeoutMs
  )
  return { ...selected, threadId }
}

export function archivedCleanupModel(id, answer) {
  return async (request, response, url) => {
    if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
      return false
    for await (const _chunk of request) {
      /* Drain the real model request. */
    }
    const events = streamingTextEvents(`${id}-${Date.now()}`, answer, 'final_answer')
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(createSse([...events.start, ...events.finish]))
    return true
  }
}

export function archivedDeleteButton(task) {
  const suffix = `${task.deviceId}-${task.taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-')
  return `[data-testid="archived-delete-button-${suffix}"]`
}

export async function removeArchivedTask(control, button) {
  await control.command('waitFor', button)
  await control.command('click', button)
  await control.command('click', '[data-testid="archived-delete-confirm-dialog-confirm-button"]')
}
