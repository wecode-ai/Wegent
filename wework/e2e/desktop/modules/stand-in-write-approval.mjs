import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { waitForValue } from './wait.mjs'
import { modelRequestTexts } from './model-tool-output.mjs'
import {
  assistantMessage,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { shellCommandPollResponse } from './shell-command-response.mjs'

const QUESTION = '[data-testid="request-user-input-question-__codex_approval"]'
const OPTION = 'request-user-input-option-__codex_approval-'
const REMOVAL = `${QUESTION} strong.text-destructive`

export function approvedWriteEvents(
  body,
  callPrefix,
  expectedFollowup,
  completionMessage,
  decision = 'allow'
) {
  let callId = callPrefix
  for (let sequence = 1; requestContainsToolOutput(body, callId); sequence += 1) {
    const output = toolOutputText(body, callId)
    const cellId = output.match(/^Script running with cell ID (\S+)/)?.[1]
    const sessionId = output.match(/^Process running with session ID (\d+)/m)?.[1]
    if (!cellId && !sessionId) {
      assert.equal(decision, 'allow', 'A cancelled approval returned a model tool result')
      assert.match(output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
      assert.ok(
        modelRequestTexts(body, 'user').includes(expectedFollowup) ||
          JSON.stringify(body.input ?? []).includes(expectedFollowup),
        'The pending guidance did not reach the original turn'
      )
      return [assistantMessage(completionMessage)]
    }
    callId = `${callPrefix}-poll-${sequence}`
    if (!requestContainsToolOutput(body, callId)) {
      if (cellId) {
        return selectedToolCall(
          callId,
          selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
        )
      }
      return shellCommandPollResponse(body, callId, Number(sessionId))
    }
  }
  throw new Error('The approved command has no tool result')
}

export async function configureStandInManualReview(rpc, userId, settings) {
  const [role, ...otherRoles] = settings.roles
  assert.ok(role, 'The manual approval case requires a configured assistant')
  const saved = await rpc('runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...settings,
      roles: [
        {
          ...role,
          taskPermissions: {
            permissionMode: role.taskPermissions?.permissionMode ?? 'read-only',
            commandApproval: 'manual',
          },
        },
        ...otherRoles,
      ],
    },
  })
  assert.equal(saved.roles[0].taskPermissions.commandApproval, 'manual')
  return saved
}

export async function createStandInWriteApprovalTask(
  rpc,
  {
    deviceId,
    userId,
    roleId,
    workspacePath,
    projectId,
    taskId,
    turnId,
    clientUserMessageId,
    title,
    message,
    prompt,
    model,
  }
) {
  const origin = {
    type: 'connection_work',
    initiatedBy: 'stand_in',
    userId,
    standInId: roleId,
    deviceId,
    askBeforeAct: true,
  }
  const created = await rpc('runtime.tasks.create', {
    taskId,
    title,
    runtime: 'codex',
    workspacePath,
    message,
    clientUserMessageId,
    restoreUserMessageContent: true,
    origin,
    executionRequest: {
      task_id: taskId,
      subtask_id: turnId,
      user_id: userId,
      prompt,
      new_session: true,
      ...(projectId !== undefined && { cloudProjectId: projectId }),
      bot: [{ shell_type: 'Codex', name: 'Confirmation verification' }],
      model_config: { model_id: model.local_model_id, model_provider: model.provider },
      origin,
    },
    modelSelection: {
      modelName: model.local_model_id,
      modelType: 'runtime',
      options: { runnerModelProvider: model.provider },
    },
  })
  assert.equal(created.accepted, true, JSON.stringify(created))
  return origin
}

export async function verifyStandInWriteApproval(
  control,
  {
    taskId,
    readTask,
    openTask,
    message,
    prompt,
    questionText,
    file,
    cleanupFile,
    decision,
    submitGuidance,
    completion,
    uiTimeoutMs,
    modelResponseTimeoutMs,
    observe = {},
  }
) {
  const pending = await waitForValue(
    readTask,
    task => task?.interactionStatus === 'waitingForUserInput',
    `Executor did not report a pending command confirmation for ${taskId}`,
    modelResponseTimeoutMs
  )
  assert.equal(pending.taskId, taskId)
  assert.ok(pending.threadId)
  await openTask()

  const waitForQuestion = () =>
    control.command('waitFor', QUESTION, {
      text: questionText,
      timeoutMs: modelResponseTimeoutMs,
    })
  await waitForQuestion()
  await control.command('waitFor', '[data-testid="user-message-content"]', {
    text: message,
    timeoutMs: uiTimeoutMs,
  })
  const displayed = await control.command('getText', '[data-testid="user-message-content"]')
  assert.ok(!displayed.includes(prompt), 'Internal execution instructions must stay hidden')
  await access(cleanupFile)
  await assert.rejects(access(file), { code: 'ENOENT' })
  assert.equal(Number(await control.command('getElementCount', `[data-testid^="${OPTION}"]`)), 2)
  assert.equal(await control.command('getText', REMOVAL), 'rm')
  assert.equal(Number(await control.command('getElementCount', REMOVAL)), 1)
  assert.notEqual(
    await control.command('getComputedStyleValue', REMOVAL, { value: 'color' }),
    await control.command('getComputedStyleValue', QUESTION, { value: 'color' })
  )
  const approvalText = await control.command('getText', '[data-testid="request-user-input-card"]')
  assert.ok(!approvalText.includes('允许此命令规则') && !approvalText.includes('以后不再询问'))
  await observe.pending?.()

  if (submitGuidance) {
    const guidance = await submitGuidance()
    assert.equal(guidance.accepted, true, JSON.stringify(guidance))
    await waitForQuestion()
    assert.equal((await readTask()).interactionStatus, 'waitingForUserInput')
    await access(cleanupFile)
    await assert.rejects(access(file), { code: 'ENOENT' })
  }
  await observe.beforeAnswer?.()

  const option = decision === 'allow' ? 0 : 1
  await control.command('clickWhenEnabled', `[data-testid="${OPTION}${option}"]`)
  await control.command('waitFor', QUESTION, { visible: false })
  const settled = await waitForValue(
    readTask,
    task => task && ['done', 'cancelled'].includes(task.status) && !task.interactionStatus,
    `The action did not settle after the user answered for ${taskId}`,
    modelResponseTimeoutMs
  )
  assert.equal(settled.threadId, pending.threadId)
  if (decision === 'allow') {
    assert.equal(settled.status, 'done')
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: completion,
      timeoutMs: modelResponseTimeoutMs,
    })
    await access(file)
    await assert.rejects(access(cleanupFile), { code: 'ENOENT' })
  } else {
    await access(cleanupFile)
    await assert.rejects(access(file), { code: 'ENOENT' })
  }
  await observe.completed?.()
}
