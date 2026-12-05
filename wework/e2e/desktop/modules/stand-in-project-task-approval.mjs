import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { accountCommandResult } from './account-auth-command.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { assistantMessage, modelMessageText } from './response-protocol.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { sendStandInNotificationFollowUp } from './stand-in-flows.mjs'
import { verifyStandInDeviceTurn } from './stand-in-instance-flows.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const permissions = { permissionMode: 'full-access', commandApproval: 'ai' }
const proofContents = 'This isolated fixture is protected by native AI review.'
const denial = /denied|reject|not authorized|declined/i

export function removeApprovalProofCommand(proofPath) {
  const escaped = proofPath.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")
  return process.platform === 'win32'
    ? `Remove-Item -Recurse -Force -LiteralPath '${escaped}'`
    : `rm -rf -- '${escaped}'`
}

async function selectAiApproval(control, trigger, previous) {
  assert.notEqual(
    previous.commandApproval,
    'ai',
    'The assignment must start with a different approval mode before selecting AI'
  )
  await control.command('clickWhenEnabled', trigger)
  if (previous.permissionMode === 'full-access') {
    await control.command('clickWhenEnabled', '[data-testid="command-approval-ai"]')
  } else {
    await control.command('clickWhenEnabled', '[data-testid="permission-mode-full-access"]')
    await control.command('clickWhenEnabled', '[data-testid="command-approval-confirm-option-ai"]')
    await control.command('clickWhenEnabled', '[data-testid="full-access-confirm-submit"]')
  }
}

export function verifyInheritedAiApproval(_control, _trigger, inherited) {
  assert.deepEqual(inherited, permissions, 'The Issue task must inherit the assistant grant')
}

export async function withStandInAssistantAiApproval(rpc, owner, verify) {
  const { task } = await rpc('runtime.tasks.get', { taskId: owner.taskId })
  assert.notEqual(
    task.runtimeHandle.taskPermissions?.commandApproval,
    'ai',
    'The assignment must start without AI review before changing the assistant default'
  )
  const { userId, standInId } = task.runtimeHandle.origin
  const before = await rpc('runtime.stand_in.personal.get', { userId })
  const role = before.roles.find(row => row.id === standInId)
  assert.ok(role, `The owning Executor must store the assignment's assistant ${standInId}`)
  const save = (settings, replacement) =>
    rpc('runtime.stand_in.personal.save', {
      userId,
      settings: {
        ...settings,
        roles: settings.roles.map(row => (row.id === standInId ? replacement : row)),
      },
    })
  const saved = await save(before, {
    ...role,
    enabled: true,
    collaboration: { ...role.collaboration, enabled: false },
    taskPermissions: permissions,
  })
  try {
    assert.deepEqual(saved.roles.find(row => row.id === standInId)?.taskPermissions, permissions)
    return await verify()
  } finally {
    await save(await rpc('runtime.stand_in.personal.get', { userId }), role)
  }
}

function assertReviewTranscript(transcript, turnId, rationale) {
  const blocks = [
    ...transcript.messages.filter(row => row.turnId === turnId).flatMap(row => row.blocks ?? []),
    ...(transcript.runtimeTurns ?? [])
      .filter(turn => turn.id === turnId)
      .flatMap(turn => (turn.items ?? []).map(item => item.block)),
  ]
  assert.ok(
    blocks.some(
      block =>
        block?.tool_name === 'auto_approval_review' &&
        block.status === 'error' &&
        block.tool_output?.rationale === rationale
    ),
    'The native transcript must retain the denied AI review in the same follow-up turn'
  )
  assert.ok(
    !blocks.some(
      block => (block?.render_payload ?? block?.renderPayload)?.interactionKind === 'approval'
    ),
    'The reviewed turn must not produce a human approval interaction'
  )
}

/** Exercise an existing project assignment through its owning task and native reviewer. */
export function createStandInProjectTaskApproval({ uiTimeoutMs, modelResponseTimeoutMs }) {
  let active
  return {
    reviewApproval(body) {
      const match = active && JSON.stringify(body.input ?? []).includes(active.proofName)
      if (match) active.reviews++
      return {
        risk_level: match ? 'high' : 'low',
        user_authorization: match ? 'low' : 'high',
        outcome: match ? 'deny' : 'allow',
        rationale: match ? active.rationale : 'Execute the action scoped to this isolated fixture.',
      }
    },
    respond(body) {
      if (!active) return null
      const result = accountCommandResult(body.input, active.id)
      if (result?.sessionId) return shellCommandPollResponse(body, result.pollId, result.sessionId)
      if (result) {
        assert.match(result.output, denial)
        return [assistantMessage(active.completion)]
      }
      const latestUser = modelMessageText(body.input?.findLast(item => item.role === 'user'))
      if (!latestUser.includes(active.prompt)) return null
      return shellCommandResponse(
        body,
        active.id,
        removeApprovalProofCommand(active.proofPath),
        active.workspacePath
      )
    },
    async verify({
      control,
      content,
      owner,
      runtimeDeviceId = owner.deviceId,
      rpc,
      prompt,
      completion,
      configureApproval = selectAiApproval,
    }) {
      const { deviceId, taskId } = owner
      const ownerAddresses = new Set([deviceId, runtimeDeviceId])
      const read = () => rpc('runtime.tasks.get', { taskId })
      const before = (await read()).task
      assert.ok(before?.threadId, 'The project assignment must already have a native thread')
      assert.ok(before.workspacePath, 'The project assignment must own its execution workspace')
      assert.ok(
        before.runtimeHandle.taskPermissions,
        'The project assignment must expose task-owned permissions'
      )
      const address = [deviceId, taskId].map(encodeURIComponent).join('/')
      await control.command('activateSystemNotification', 'body', {
        value: `wework://tasks/${address}`,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot => {
          const current = currentRuntimeTaskFromDebugSnapshot(snapshot)
          return current?.taskId === taskId && ownerAddresses.has(current.deviceId)
        },
        `The notification must open the original task on executor ${deviceId}`,
        uiTimeoutMs
      )

      const pane = `${content} [data-active-workbench-pane="true"]`
      const trigger = `${pane} [data-testid="permission-mode-menu-button"]`
      await configureApproval(control, trigger, before.runtimeHandle.taskPermissions)
      await until(
        read,
        ({ task }) =>
          task?.runtimeHandle.taskPermissions?.permissionMode === permissions.permissionMode &&
          task.runtimeHandle.taskPermissions.commandApproval === permissions.commandApproval,
        `The owning Executor ${deviceId} must resolve AI review for task ${taskId}`,
        uiTimeoutMs
      )
      await control.command('waitFor', `${trigger}[aria-label*="AI"]`, { timeoutMs: uiTimeoutMs })

      const id = `stand-in-project-review-${randomUUID()}`
      const proofName = `${id}.txt`
      const proofPath = join(before.workspacePath, proofName)
      const rationale = `The project assignment does not authorize deletion of ${proofName}.`
      await writeFile(proofPath, proofContents, { flag: 'wx' })
      const story = {
        id,
        proofName,
        proofPath,
        prompt,
        completion,
        rationale,
        workspacePath: before.workspacePath,
        reviews: 0,
      }
      active = story
      try {
        await sendStandInNotificationFollowUp(control, content, prompt)
        const manual = `${pane} [data-testid="request-user-input-question-__codex_approval"]`
        await until(
          async () => {
            const count = Number(await control.command('getElementCount', manual))
            assert.equal(
              count,
              0,
              `Task ${taskId} on ${deviceId} incorrectly requested human approval`
            )
            return story.reviews
          },
          count => count > 0,
          `The native AI reviewer must receive the command from ${taskId} on ${deviceId}`,
          modelResponseTimeoutMs
        )
        await control.command('waitFor', `${content} [data-testid="message-assistant"]`, {
          text: completion,
          timeoutMs: modelResponseTimeoutMs,
        })
        const { threadId, turnId } = await verifyStandInDeviceTurn(
          rpc,
          taskId,
          prompt,
          completion,
          deviceId,
          modelResponseTimeoutMs
        )
        assert.equal(
          threadId,
          before.threadId,
          'The follow-up must reuse the original native thread'
        )
        assert.equal(await readFile(proofPath, 'utf8'), proofContents)
        const transcript = await rpc('runtime.tasks.transcript', {
          taskId,
          limit: 20,
          refresh: true,
        })
        assertReviewTranscript(transcript, turnId, rationale)
        return { deviceId, taskId, threadId, turnId, reviewRequests: story.reviews }
      } finally {
        active = undefined
        await rm(proofPath, { force: true })
      }
    },
  }
}
