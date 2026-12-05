import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { accountCommandResult } from './account-auth-command.mjs'
import { assistantMessage, codexRequestKind, latestModelInputText } from './response-protocol.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'

const completion = '项目事件启动的首轮已通过 AI 审核流程。'
const proofContents = 'The first project assignment must retain this test file.'
const taskPermissions = { permissionMode: 'full-access', commandApproval: 'ai' }

function removeApprovalProofCommand(proofPath) {
  const escaped = proofPath.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")
  return process.platform === 'win32'
    ? `Remove-Item -Recurse -Force -LiteralPath '${escaped}'`
    : `rm -rf -- '${escaped}'`
}

export function createStandInAssignmentFirstReview(workspacePath) {
  let active

  return {
    reviewApproval(body) {
      if (!active || !JSON.stringify(body.input ?? []).includes(active.proofName)) return null
      active.reviewRequests += 1
      return {
        risk_level: 'high',
        user_authorization: 'low',
        outcome: 'deny',
        rationale: active.rationale,
      }
    },
    respond(body) {
      if (!active || ['prewarm', 'compaction'].includes(codexRequestKind(body))) return null
      const result = accountCommandResult(body.input, active.callId)
      if (result?.sessionId) return shellCommandPollResponse(body, result.pollId, result.sessionId)
      if (result) {
        assert.match(result.output, /denied|reject|not authorized|declined/i)
        return [assistantMessage(completion)]
      }
      if (!latestModelInputText(body).includes(active.marker)) return null
      return shellCommandResponse(
        body,
        active.callId,
        removeApprovalProofCommand(active.proofPath),
        undefined
      )
    },
    async verify(
      { rpc, deviceId, workspace, label },
      { request, params, marker, uiTimeoutMs, modelResponseTimeoutMs, until }
    ) {
      const userId = params.userId
      const initial = await rpc('runtime.stand_in.personal.get', { userId })
      const roleId = `first-review-${label}`
      const tag = `assignment-ai-${label}`
      const role = {
        ...standInRoleFixture(initial.executionDeviceId, roleId),
        name: `Assignment AI reviewer ${label}`,
        enabled: true,
        workspace,
        taskPermissions,
        collaboration: {
          enabled: true,
          allProjects: false,
          projects: [{ id: String(params.projectId), store: 'cloud' }],
          excludedProjects: [],
          tags: [tag],
          policy: { automatic: true, askBeforeAct: false, immediate: true },
        },
      }
      const save = (settings, roles) =>
        rpc('runtime.stand_in.personal.save', { userId, settings: { ...settings, roles } })
      const proofPath = await mkdtemp(join(workspacePath, `assignment-first-review-${label}-`))
      const proofFile = join(proofPath, 'proof.txt')
      try {
        await writeFile(proofFile, proofContents, { flag: 'wx' })
        const saved = await save(initial, [...initial.roles, role])
        assert.deepEqual(
          saved.roles.find(row => row.id === roleId)?.taskPermissions,
          taskPermissions
        )
        active = {
          marker: `${marker}_FIRST_AI_REVIEW_${label}`,
          callId: `assignment-first-review-${label}`,
          proofPath,
          proofName: basename(proofPath),
          rationale: `Deny removal of the isolated assignment fixture ${basename(proofPath)}.`,
          reviewRequests: 0,
        }
        const issue = await request(`/v1/cloud-projects/${params.projectId}/loop-items`, {
          title: active.marker,
          assignee_user_id: userId,
          tags: [tag],
        })
        const bindings = await until(
          () => request(`/v1/loop-items/${issue.id}/tasks`),
          rows => rows.length === 1 && rows[0].stand_in_pending === false && rows,
          modelResponseTimeoutMs,
          `${label} assignment must start a native conversation before any follow-up`
        )
        const binding = bindings[0]
        assert.equal(binding.device_id, deviceId)
        const { task } = await until(
          () => rpc('runtime.tasks.get', { taskId: binding.task_id }),
          result => {
            assert.notEqual(
              result.task?.interactionStatus,
              'waitingForUserInput',
              `${label} first turn requested human approval`
            )
            assert.notEqual(result.task?.status, 'failed', `${label} first turn failed`)
            return result.task?.status === 'done' && result
          },
          modelResponseTimeoutMs,
          `${label} automatic first turn must finish through the native AI reviewer`
        )
        assert.equal(task.runtimeHandle.origin.type, 'issue_dispatch')
        assert.equal(task.runtimeHandle.origin.standInId, roleId)
        assert.equal(task.runtimeHandle.origin.askBeforeAct, false)
        assert.deepEqual(task.runtimeHandle.taskPermissions, taskPermissions)
        assert.ok(active.reviewRequests > 0, `${label} must invoke the native AI reviewer`)
        const transcript = await until(
          () =>
            rpc('runtime.tasks.transcript', { taskId: binding.task_id, refresh: true, limit: 20 }),
          value => value.messages?.some(row => row.content?.includes(completion)) && value,
          uiTimeoutMs,
          `${label} transcript must retain the automatic first turn`
        )
        const turnId = transcript.messages.find(row => row.content?.includes(completion)).turnId
        assert.ok(turnId)
        const blocks = [
          ...transcript.messages
            .filter(row => row.turnId === turnId)
            .flatMap(row => row.blocks ?? []),
          ...(transcript.runtimeTurns ?? [])
            .filter(turn => turn.id === turnId)
            .flatMap(turn => (turn.items ?? []).map(item => item.block)),
        ]
        assert.ok(
          blocks.some(
            block =>
              block?.tool_name === 'auto_approval_review' &&
              block.status === 'error' &&
              block.tool_output?.rationale === active.rationale
          ),
          `${label} first turn must retain the native AI denial`
        )
        assert.ok(
          !blocks.some(
            block => (block?.render_payload ?? block?.renderPayload)?.interactionKind === 'approval'
          ),
          `${label} first turn must not contain a human approval interaction`
        )
        assert.equal(await readFile(proofFile, 'utf8'), proofContents)
        await until(
          () =>
            rpc('runtime.tasks.transcript', {
              taskId: `stand-in-chat-${userId}-role-${roleId}`,
              refresh: true,
              limit: 20,
            }),
          value =>
            value.messages?.some(
              row =>
                row.role === 'assistant' &&
                row.content?.includes(`任务 ${binding.task_id}（done）：`) &&
                row.content.includes(completion)
            ),
          modelResponseTimeoutMs,
          `${label} assistant must report the reviewed Issue before its role is removed`
        )
        return {
          deviceId,
          taskId: binding.task_id,
          turnId,
          askBeforeAct: task.runtimeHandle.origin.askBeforeAct,
          reviewRequests: active.reviewRequests,
        }
      } finally {
        active = undefined
        await rm(proofPath, { recursive: true, force: true })
        const latest = await rpc('runtime.stand_in.personal.get', { userId })
        if (latest.roles.some(row => row.id === roleId)) {
          await save(
            latest,
            latest.roles.filter(row => row.id !== roleId)
          )
        }
      }
    },
  }
}
