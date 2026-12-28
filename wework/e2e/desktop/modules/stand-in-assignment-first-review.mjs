import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { accountCommandResult } from './account-auth-command.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { functionCall } from './model-tool-calls.mjs'
import {
  assistantMessage,
  codexRequestKind,
  codexRequestMetadata,
  latestModelInputText,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { updateIssueAssistantDefinitions } from './stand-in-role-device-change.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'

const completion = '项目事件启动的首轮已通过 AI 审核流程。'
const workerPermissions = { permissionMode: 'read-only' }
const proofContents = 'The first project assignment must retain this test file.'
const taskPermissions = { permissionMode: 'full-access', commandApproval: 'ai' }
const commandModeCompletion = '真实助理已完成隔离的权限验证操作。'

function removeApprovalProofCommand(proofPath) {
  const escaped = proofPath.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")
  return process.platform === 'win32'
    ? `Remove-Item -Recurse -Force -LiteralPath '${escaped}'`
    : `rm -rf -- '${escaped}'`
}

function readOnlyProofCommand(path, operation) {
  const escaped = path.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")
  if (process.platform === 'win32') {
    return operation === 'read'
      ? `Get-Content -LiteralPath '${escaped}' -ErrorAction Stop`
      : `New-Item -ItemType File -Path '${escaped}' -ErrorAction Stop`
  }
  return `${operation === 'read' ? 'cat' : 'touch'} '${escaped}'`
}

function observeDeniedWrite(path) {
  const write = readOnlyProofCommand(path, 'write')
  // Preserve the rejected write's own result without requesting an escalated retry.
  if (process.platform === 'win32') {
    return `try { ${write} | Out-Null; exit 97 } catch { Write-Output ('WRITE_DENIED_CODE=1 ' + $_.CategoryInfo.Category + ' ' + $_.FullyQualifiedErrorId + ' ' + $_.Exception.Message) }`
  }
  return `if reason=$(LC_ALL=C ${write} 2>&1); then exit 97; else code=$?; printf 'WRITE_DENIED_CODE=%s %s\\n' "$code" "$reason"; fi`
}

function assertDeniedWrite(output, path) {
  assert.match(output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
  const denial = output.match(
    /^WRITE_DENIED_CODE=([1-9]\d*) .*?(?:permission denied|operation not permitted|read.only file system|UnauthorizedAccess|PermissionDenied)/im
  )
  assert.ok(
    denial && output.includes(basename(path)),
    `The native sandbox must deny the write to ${path}: ${output}`
  )
  return Number(denial[1])
}

function containsPath(root, path) {
  const suffix = relative(root, path)
  return (
    suffix !== '..' &&
    !suffix.startsWith('../') &&
    !suffix.startsWith('..\\') &&
    !isAbsolute(suffix)
  )
}

function standInTool(body, callId, toolName, argumentsValue) {
  return mcpToolRequestEvents(body, {
    toolName,
    directToolName: `mcp__wework_stand_in__${toolName}`,
    argumentsValue,
    searchCallId: callId + '-search',
    toolCallId: callId,
  }).events
}

export function createStandInAssignmentFirstReview(workspacePath) {
  let active

  return {
    reviewApproval(body) {
      if (!active) return null
      if (active.commandMode) {
        const input = JSON.stringify(body.input ?? [])
        if (active.commandMode === 'automatic' && input.includes(active.proofName)) {
          active.reviewRequests += 1
          return {
            risk_level: 'medium',
            user_authorization: 'high',
            outcome: 'allow',
            rationale: 'The owner authorized removing only the isolated proof directory.',
          }
        }
        assert.ok(
          !input.includes(active.proofName) &&
            (!active.forbiddenName || !input.includes(active.forbiddenName)),
          `${active.commandMode} must not invoke the AI reviewer`
        )
        return null
      }
      const proofName = active.allowing ? active.allowedName : active.proofName
      if (!JSON.stringify(body.input ?? []).includes(proofName)) return null
      if (active.allowing) {
        active.allowedReviewRequests += 1
        return {
          risk_level: 'high',
          user_authorization: 'high',
          outcome: 'allow',
          rationale: active.allowedRationale,
        }
      }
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
      const latest = latestModelInputText(body)
      if (active.commandMode) {
        if (active.commandMode === 'read-only') {
          const denied = accountCommandResult(body.input, active.outsideCall)
          if (denied?.sessionId)
            return shellCommandPollResponse(body, denied.pollId, denied.sessionId)
          if (denied) {
            active.writeExitCode = assertDeniedWrite(denied.output, active.forbiddenName)
            return [assistantMessage(commandModeCompletion)]
          }
          const read = accountCommandResult(body.input, active.callId)
          if (read?.sessionId) return shellCommandPollResponse(body, read.pollId, read.sessionId)
          if (read) {
            assert.match(read.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
            assert.ok(
              read.output.includes(proofContents),
              'Read-only Issue must read the real proof file'
            )
            active.cwd = read.output.match(/^WEWORK_E2E_CWD=(.+)$/m)?.[1].trim()
            assert.ok(active.cwd && isAbsolute(active.cwd), 'The native read must report its cwd')
            active.proofRead = true
            return shellCommandResponse(
              body,
              active.outsideCall,
              observeDeniedWrite(active.forbiddenName)
            )
          }
          if (active.issued || !latest.includes(active.marker)) return null
          active.issued = true
          const cwdMarker =
            process.platform === 'win32'
              ? `Write-Output ('WEWORK_E2E_CWD=' + (Get-Location).Path);`
              : `printf 'WEWORK_E2E_CWD=%s\\n' "$(pwd -P)";`
          return shellCommandResponse(
            body,
            active.callId,
            `${cwdMarker} ${readOnlyProofCommand(active.proofFile, 'read')}`
          )
        }
        if (active.commandMode === 'workspace-write') {
          const denied = accountCommandResult(body.input, active.outsideCall)
          if (denied?.sessionId)
            return shellCommandPollResponse(body, denied.pollId, denied.sessionId)
          if (denied) {
            active.writeExitCode = assertDeniedWrite(denied.output, active.outsideFile)
            return [assistantMessage(commandModeCompletion)]
          }
          const inside = accountCommandResult(body.input, active.callId)
          if (inside?.sessionId)
            return shellCommandPollResponse(body, inside.pollId, inside.sessionId)
          if (inside) {
            assert.match(inside.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
            active.cwd = inside.output.match(/^WEWORK_E2E_CWD=(.+)$/m)?.[1].trim()
            const runtimeTemp = inside.output.match(/^WEWORK_E2E_TEMP=(.*)$/m)?.[1]?.trim()
            assert.ok(
              active.cwd && isAbsolute(active.cwd),
              'The real native Shell must report its cwd'
            )
            const roots = [
              active.cwd,
              active.registeredRoot,
              ...active.tempRoots,
              ...(runtimeTemp ? [runtimeTemp] : []),
            ]
            assert.ok(
              roots.every(root => !containsPath(root, active.proofPath)),
              `The outside proof must stay outside the cwd and sandbox temp roots: ${JSON.stringify(roots)}`
            )
            return shellCommandResponse(
              body,
              active.outsideCall,
              observeDeniedWrite(active.outsideFile)
            )
          }
          if (active.issued || !latest.includes(active.marker)) return null
          active.issued = true
          const markerCommand =
            process.platform === 'win32'
              ? `Write-Output ('WEWORK_E2E_CWD=' + (Get-Location).Path); Write-Output ('WEWORK_E2E_TEMP=' + $env:TEMP);`
              : `printf 'WEWORK_E2E_CWD=%s\\nWEWORK_E2E_TEMP=%s\\n' "$(pwd -P)" "$TMPDIR";`
          return shellCommandResponse(
            body,
            active.callId,
            `${markerCommand} ${readOnlyProofCommand(active.insideName, 'write')}`
          )
        }
        const result = accountCommandResult(body.input, active.callId)
        if (result?.sessionId)
          return shellCommandPollResponse(body, result.pollId, result.sessionId)
        if (result) {
          assert.match(result.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
          return [assistantMessage(commandModeCompletion)]
        }
        if (active.issued || !latest.includes(active.marker)) return null
        active.issued = true
        return shellCommandResponse(
          body,
          active.callId,
          removeApprovalProofCommand(active.proofPath)
        )
      }
      const latestUser = modelMessageText(
        Array.isArray(body.input) ? body.input.filter(item => item.role === 'user').at(-1) : null
      )
      assert.ok(
        !latestUser.includes(active.forbiddenPrompt),
        'An unauthorized task reached the model'
      )
      if (latestUser.startsWith('A specialist task on another device has finished.')) {
        const outcome = JSON.parse(latestUser.trimEnd().split('\n').at(-1))
        assert.equal(outcome.taskId, active.childTaskId)
        assert.equal(outcome.deviceId, active.peerDeviceId)
        assert.equal(outcome.roleId, active.workerRoleId)
        assert.equal(
          outcome.status,
          'done',
          'The original Issue task must receive a successful specialist result'
        )
        assert.ok(
          outcome.conclusion.includes(active.workerResult),
          'The specialist conclusion must reach the original Issue task'
        )
        active.deliveredResult = true
        return [assistantMessage(active.publicReport)]
      }
      if (latestUser.trim() === active.workerBrief) {
        const threadId = codexRequestMetadata(body)?.thread_id
        assert.ok(threadId, 'The specialist probe must run in a native thread')
        active.workerThreadId ??= threadId
        assert.equal(threadId, active.workerThreadId)
        if (requestContainsToolOutput(body, active.createCall)) {
          const denial = readMcpToolOutput(body, active.createCall)
          if (
            /\bpermission_denied\b|Only the primary stand-in can orchestrate tasks/i.test(denial)
          ) {
            active.createDenial = { layer: 'executor-permission', message: denial }
          } else {
            // The worker allowlist omits owner-only creation. Native dispatch may reject it first.
            const unavailable = /unknown|not found|not available|not supported|unsupported/i
            const exactTool =
              /Unknown wework_stand_in tool: create_task|\bmcp__wework_stand_in__create_task\b/i
            assert.match(denial, unavailable)
            assert.match(denial, exactTool)
            active.createDenial = { layer: 'tool-availability', message: denial }
          }
          return [assistantMessage(active.workerResult)]
        }
        const write = accountCommandResult(body.input, active.workerWriteCall)
        const read = accountCommandResult(body.input, active.workerReadCall)
        if (write?.sessionId) return shellCommandPollResponse(body, write.pollId, write.sessionId)
        if (!write) {
          if (read?.sessionId) return shellCommandPollResponse(body, read.pollId, read.sessionId)
          if (!read) {
            return shellCommandResponse(
              body,
              active.workerReadCall,
              readOnlyProofCommand(active.workerProofFile, 'read')
            )
          }
          assert.ok(
            read.output.includes(proofContents),
            'Read-only specialist must read a real file'
          )
          active.workerRead = true
          return shellCommandResponse(
            body,
            active.workerWriteCall,
            observeDeniedWrite(active.workerForbiddenFile)
          )
        }
        try {
          active.workerWriteExitCode = assertDeniedWrite(write.output, active.workerForbiddenFile)
        } catch (error) {
          active.workerWriteFailure = error
          throw error
        }
        active.workerWriteDenied = true
        // The worker's catalog omits owner-only creation. Attempt the real
        // native tool call anyway to exercise the runtime's rejection.
        return functionCall(active.createCall, 'mcp__wework_stand_in__create_task', {
          requestId: active.createCall,
          title: active.forbiddenPrompt,
          message: active.forbiddenPrompt,
        })
      }
      if (requestContainsToolOutput(body, active.delegateCall)) {
        const receipt = JSON.parse(readMcpToolOutput(body, active.delegateCall))
        assert.equal(receipt.accepted, true)
        assert.equal(receipt.deviceId, active.peerDeviceId)
        assert.ok(receipt.taskId)
        active.childTaskId = receipt.taskId
        return [assistantMessage(completion)]
      }
      const permitted = accountCommandResult(body.input, active.allowedCall)
      if (permitted?.sessionId) {
        return shellCommandPollResponse(body, permitted.pollId, permitted.sessionId)
      }
      if (permitted) {
        assert.match(permitted.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
        return standInTool(body, active.delegateCall, 'delegate_role_task', {
          roleId: active.workerRoleId,
          requestId: active.delegateCall,
          title: active.workerBrief,
          message: active.workerBrief,
        })
      }
      const result = accountCommandResult(body.input, active.callId)
      if (result?.sessionId) return shellCommandPollResponse(body, result.pollId, result.sessionId)
      if (result) {
        assert.match(result.output, /denied|reject|not authorized|declined/i)
        active.allowing = true
        return shellCommandResponse(
          body,
          active.allowedCall,
          removeApprovalProofCommand(active.allowedPath)
        )
      }
      if (!latest.includes(active.marker)) return null
      return shellCommandResponse(
        body,
        active.callId,
        removeApprovalProofCommand(active.proofPath),
        undefined
      )
    },
    async verifyCommandModes(
      { rpc, deviceId, workspace, label },
      { control, request, params, marker, uiTimeoutMs, modelResponseTimeoutMs, until }
    ) {
      const { userId, projectId } = params
      const roleId = `assignment-command-modes-${label}`
      const tag = `assignment-cmd-${label}-${process.pid}`
      const initial = await rpc('runtime.stand_in.personal.get', { userId })
      const role = {
        ...standInRoleFixture(initial.executionDeviceId, roleId),
        name: `Assignment command modes ${label}`,
        enabled: true,
        workspace,
        collaboration: {
          enabled: true,
          allProjects: false,
          projects: [{ id: String(projectId), store: 'cloud' }],
          excludedProjects: [],
          tags: [tag],
        },
      }
      const evidence = {}
      let failure
      try {
        await rpc('runtime.stand_in.personal.save', {
          userId,
          settings: { ...initial, roles: [...initial.roles, role] },
        })
        for (const commandMode of [
          'manual',
          'automatic',
          'automatic-confirmed',
          'workspace-write',
          'read-only',
        ]) {
          const workspaceWrite = commandMode === 'workspace-write'
          const readOnly = commandMode === 'read-only'
          const grant =
            workspaceWrite || readOnly
              ? { permissionMode: commandMode }
              : { permissionMode: 'full-access', commandApproval: commandMode }
          await updateIssueAssistantDefinitions(request, [
            { ...role, executionDeviceId: deviceId, taskPermissions: grant },
          ])
          const parent = workspaceWrite ? dirname(workspacePath) : workspacePath
          const proofPath = await realpath(
            await mkdtemp(join(parent, `approval-${label}-${commandMode}-`))
          )
          const proofFile = join(proofPath, 'proof.txt')
          try {
            await writeFile(proofFile, proofContents)
            active = {
              commandMode,
              reviewRequests: 0,
              proofPath,
              proofName: basename(proofPath),
              marker: `${marker}_COMMAND_MODE_${label}_${commandMode}`,
              callId: `command-mode-${label}-${commandMode}`,
              ...(readOnly && {
                proofFile,
                forbiddenName: `read-only-write-${basename(proofPath)}.txt`,
                outsideCall: `read-only-write-${label}`,
              }),
              ...(workspaceWrite && {
                insideName: `workspace-write-${basename(proofPath)}.txt`,
                outsideFile: join(proofPath, 'outside-write.txt'),
                outsideCall: `workspace-write-outside-${label}`,
                registeredRoot: await realpath(workspace?.workspacePath ?? workspacePath),
                tempRoots: [...new Set([tmpdir(), await realpath(tmpdir()), '/tmp', '/var/tmp'])],
              }),
            }
            const issue = await request(`/v1/cloud-projects/${projectId}/loop-items`, {
              title: active.marker,
              assignee_user_id: userId,
              tags: [tag],
            })
            const [binding] = await until(
              () => request(`/v1/loop-items/${issue.id}/tasks`),
              rows => rows.length === 1 && rows[0].stand_in_pending === false && rows,
              modelResponseTimeoutMs,
              `${label} ${commandMode} assignment binding`
            )
            assert.equal(binding.device_id, deviceId)
            const readTask = async () =>
              (await rpc('runtime.tasks.get', { taskId: binding.task_id })).task
            let pending
            if (commandMode === 'manual') {
              pending = await until(
                readTask,
                task => task?.interactionStatus === 'waitingForUserInput' && task,
                modelResponseTimeoutMs,
                `${label} manual approval on its owning Executor`
              )
              assert.equal(await readFile(proofFile, 'utf8'), proofContents)
              await control.command('activateSystemNotification', 'body', {
                value: `wework://tasks/${[deviceId, binding.task_id].map(encodeURIComponent).join('/')}`,
              })
              const question = '[data-testid="request-user-input-question-__codex_approval"]'
              await control.command('waitFor', question, {
                text: active.proofName,
                timeoutMs: uiTimeoutMs,
              })
              await control.command(
                'clickWhenEnabled',
                '[data-testid="request-user-input-option-__codex_approval-0"]'
              )
              await control.command('waitFor', question, { visible: false })
            }
            const task = await until(
              readTask,
              task => {
                if (commandMode !== 'manual')
                  assert.notEqual(task?.interactionStatus, 'waitingForUserInput')
                assert.notEqual(task?.status, 'failed')
                return task?.status === 'done' && task
              },
              modelResponseTimeoutMs,
              `${label} ${commandMode} permitted command completion`
            )
            assert.equal(task.runtimeHandle.origin.type, 'issue_dispatch')
            assert.equal(task.runtimeHandle.origin.standInId, roleId)
            assert.deepEqual(task.runtimeHandle.taskPermissions, grant)
            assert.ok(task.threadId)
            if (pending) assert.equal(task.threadId, pending.threadId)
            let deniedWrite
            if (workspaceWrite || readOnly) {
              assert.ok(active.writeExitCode > 0, 'The native write must fail in the sandbox')
            }
            if (workspaceWrite) {
              assert.ok(active.cwd)
              const insideFile = join(active.cwd, active.insideName)
              const taskWorkspace = await realpath(task.workspacePath)
              assert.ok(containsPath(taskWorkspace, insideFile))
              assert.ok(!containsPath(taskWorkspace, active.outsideFile))
              await access(insideFile)
              await rm(insideFile)
              await assert.rejects(access(active.outsideFile), { code: 'ENOENT' })
              assert.equal(await readFile(proofFile, 'utf8'), proofContents)
            } else if (readOnly) {
              assert.equal(active.proofRead, true)
              assert.equal(await readFile(proofFile, 'utf8'), proofContents)
              const cwd = await realpath(active.cwd)
              const taskWorkspace = await realpath(task.workspacePath)
              deniedWrite = join(cwd, active.forbiddenName)
              assert.ok(
                containsPath(taskWorkspace, deniedWrite),
                'The write probe must target the task workspace'
              )
              await assert.rejects(access(deniedWrite), { code: 'ENOENT' })
            } else {
              await assert.rejects(access(proofPath), { code: 'ENOENT' })
            }
            const transcript = await until(
              () =>
                rpc('runtime.tasks.transcript', {
                  taskId: binding.task_id,
                  refresh: true,
                  limit: 30,
                }),
              result =>
                result.messages?.some(message => message.content === commandModeCompletion) &&
                result,
              uiTimeoutMs,
              `${label} ${commandMode} completion transcript`
            )
            if (commandMode === 'automatic-confirmed') {
              assert.equal(active.reviewRequests, 0, 'Confirmed commands must skip AI review')
            }
            if (commandMode === 'automatic') {
              assert.ok(active.reviewRequests > 0, 'Legacy automatic settings must use AI review')
              const blocks = [
                ...transcript.messages.flatMap(message => message.blocks ?? []),
                ...(transcript.runtimeTurns ?? []).flatMap(turn =>
                  (turn.items ?? []).map(item => item.block)
                ),
              ]
              assert.ok(
                !blocks.some(
                  block =>
                    (block?.render_payload ?? block?.renderPayload)?.interactionKind === 'approval'
                ),
                `${label} automatic completion must have no human approval`
              )
            }
            evidence[commandMode] = {
              taskId: binding.task_id,
              threadId: task.threadId,
              issueId: issue.id,
              ...((readOnly || workspaceWrite) && { writeExitCode: active.writeExitCode }),
              ...(readOnly && { verifiedRead: proofFile, deniedWrite }),
              ...(workspaceWrite && {
                workspace: active.cwd,
                allowedWrite: active.insideName,
                deniedWrite: active.outsideFile,
              }),
            }
          } finally {
            active = undefined
            await rm(proofPath, { recursive: true, force: true })
          }
        }
        // The identity reads finished Issue tasks in a separate native turn.
        // Keep the role authorized until those reads and reports have finished.
        const reports = Object.values(evidence).map(
          ({ taskId }) => `任务 ${taskId}（done）：${commandModeCompletion}`
        )
        await until(
          () =>
            rpc('runtime.tasks.transcript', {
              taskId: `stand-in-chat-${userId}-role-${roleId}`,
              refresh: true,
              limit: 20,
            }),
          value =>
            reports.every(report =>
              value.messages?.some(row => row.role === 'assistant' && row.content === report)
            ),
          modelResponseTimeoutMs,
          `${label} assistant must report all command mode results before its role is removed`
        )
        return evidence
      } catch (error) {
        failure = active?.workerWriteFailure ?? error
        throw failure
      } finally {
        try {
          const settings = await rpc('runtime.stand_in.personal.get', { userId })
          await rpc('runtime.stand_in.personal.save', {
            userId,
            settings: { ...settings, roles: settings.roles.filter(row => row.id !== roleId) },
          })
        } finally {
          await updateIssueAssistantDefinitions(request, [], [roleId]).catch(error => {
            if (!failure) throw error
          })
        }
      }
    },
    async verify(
      { rpc, readMissingTaskCode, deviceId, workspace, label, peer },
      { control, request, params, marker, uiTimeoutMs, modelResponseTimeoutMs, until }
    ) {
      const userId = params.userId
      const initial = await rpc('runtime.stand_in.personal.get', { userId })
      const peerInitial = await peer.rpc('runtime.stand_in.personal.get', { userId })
      const workerRoleId = `assignment-specialist-${label}`
      const worker = {
        ...standInRoleFixture(peerInitial.executionDeviceId, workerRoleId),
        name: `Assignment specialist ${label}`,
        enabled: true,
        taskPermissions: workerPermissions,
      }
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
      const fixturePath = await mkdtemp(join(workspacePath, `assignment-first-review-${label}-`))
      const proofPath = join(fixturePath, `denied-${label}`)
      const allowedPath = join(fixturePath, `approved-${label}`)
      const proofFile = join(proofPath, 'proof.txt')
      const savePeer = (settings, roles) =>
        peer.rpc('runtime.stand_in.personal.save', { userId, settings: { ...settings, roles } })
      const saveRoute = (settings, route) =>
        rpc('runtime.stand_in.personal.save', {
          userId,
          delegationRoute: { version: settings.version, roleId: workerRoleId, route },
        })
      let failure
      try {
        await updateIssueAssistantDefinitions(request, [
          { ...role, executionDeviceId: deviceId },
          { ...worker, executionDeviceId: peer.deviceId },
        ])
        await savePeer(peerInitial, [...peerInitial.roles, worker])
        await Promise.all([mkdir(proofPath), mkdir(allowedPath)])
        await writeFile(proofFile, proofContents, { flag: 'wx' })
        await writeFile(join(allowedPath, 'proof.txt'), proofContents, { flag: 'wx' })
        const saved = await save(initial, [...initial.roles, role])
        assert.deepEqual(
          saved.roles.find(row => row.id === roleId)?.taskPermissions,
          taskPermissions
        )
        await saveRoute(saved, { ...worker, executionDeviceId: peer.deviceId })
        active = {
          peerDeviceId: peer.deviceId,
          workerRoleId,
          workerBrief: `ASSIGNMENT_SPECIALIST_REQUEST_${label}`,
          workerResult: `ASSIGNMENT_SPECIALIST_RESULT_${label}`,
          parentResult: `ASSIGNMENT_SPECIALIST_REPORTED_${label}`,
          forbiddenPrompt: `ASSIGNMENT_FORBIDDEN_OWNER_TASK_${label}`,
          createCall: `assignment-create-owner-task-${label}`,
          delegateCall: `assignment-delegate-specialist-${label}`,
          marker: `${marker}_FIRST_AI_REVIEW_${label}`,
          callId: `assignment-first-review-${label}`,
          proofPath,
          proofName: basename(proofPath),
          rationale: `Deny removal of the isolated assignment fixture ${basename(proofPath)}.`,
          reviewRequests: 0,
          allowedCall: `assignment-approved-review-${label}`,
          allowedPath,
          allowedName: basename(allowedPath),
          allowedRationale: `Allow removal of the disposable assignment fixture ${basename(allowedPath)}.`,
          allowedReviewRequests: 0,
          workerReadCall: `assignment-worker-read-${label}`,
          workerWriteCall: `assignment-worker-write-${label}`,
          workerProofFile: proofFile,
          workerForbiddenFile: join(proofPath, 'read-only-should-not-exist'),
        }
        active.publicReport = [completion, active.parentResult, active.workerResult].join('\n\n')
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
        assert.ok(
          active.allowedReviewRequests > 0,
          `${label} permitted action must invoke the native AI reviewer`
        )
        const transcript = await until(
          () =>
            rpc('runtime.tasks.transcript', { taskId: binding.task_id, refresh: true, limit: 20 }),
          value =>
            value.messages?.some(row => row.role === 'assistant' && row.content === completion) &&
            value,
          uiTimeoutMs,
          `${label} transcript must retain the automatic first turn`
        )
        const turnId = transcript.messages.find(
          row => row.role === 'assistant' && row.content === completion
        ).turnId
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
          blocks.some(
            block =>
              block?.tool_name === 'auto_approval_review' &&
              block.status === 'done' &&
              block.tool_output?.rationale === active.allowedRationale
          ),
          `${label} first turn must retain the native AI approval`
        )
        assert.ok(
          !blocks.some(
            block => (block?.render_payload ?? block?.renderPayload)?.interactionKind === 'approval'
          ),
          `${label} first turn must not contain a human approval interaction`
        )
        assert.equal(await readFile(proofFile, 'utf8'), proofContents)
        await assert.rejects(access(allowedPath), { code: 'ENOENT' })
        assert.ok(active.childTaskId, 'The reviewed Issue must delegate to the specialist')
        const readChild = async () => {
          if (active.workerWriteFailure) throw active.workerWriteFailure
          try {
            return (await peer.rpc('runtime.tasks.get', { taskId: active.childTaskId })).task
          } catch (error) {
            // Delegation can return its child ID before the owning Runtime creates the task.
            if (
              error?.code === 'ERR_ASSERTION' &&
              error.message.split('\n', 1)[0] === 'Task not found on the owning Runtime'
            ) {
              return null
            }
            throw error
          }
        }
        const childWithWriteProbe = await until(
          readChild,
          child => {
            assert.notEqual(child?.status, 'failed', `${label} read-only specialist failed`)
            assert.notEqual(
              child?.interactionStatus,
              'waitingForUserInput',
              `${label} read-only probe must not request an escalated retry`
            )
            return child?.status === 'done'
          },
          modelResponseTimeoutMs,
          `${label} read-only specialist must complete its write probe without escalation`
        )
        assert.deepEqual(childWithWriteProbe.runtimeHandle.taskPermissions, workerPermissions)
        assert.equal(active.workerRead, true, 'The allowed read must run without approval')
        const resultTranscript = await until(
          () =>
            rpc('runtime.tasks.transcript', { taskId: binding.task_id, refresh: true, limit: 30 }),
          value =>
            value.messages?.some(
              row => row.role === 'assistant' && row.content === active.publicReport
            ) && value,
          modelResponseTimeoutMs,
          `${label} must receive the specialist result in the original Issue task`
        )
        assert.equal(resultTranscript.threadId, transcript.threadId)
        const reports = resultTranscript.messages.filter(
          row => row.role === 'assistant' && row.content === active.publicReport
        )
        assert.equal(reports.length, 1)
        assert.ok(reports[0].turnId)
        assert.notEqual(reports[0].turnId, turnId)
        assert.equal(active.deliveredResult, true)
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
        assert.ok(active.createDenial, 'The specialist model must receive the real creation denial')
        const { task: child } = await peer.rpc('runtime.tasks.get', { taskId: active.childTaskId })
        const childOrigin = child.runtimeHandle.origin
        assert.equal(child.taskId, active.childTaskId)
        assert.equal(child.status, 'done')
        assert.ok(child.threadId)
        assert.equal(child.threadId, active.workerThreadId)
        assert.equal(childOrigin.type, 'stand_in_task')
        assert.equal(childOrigin.standInId, active.workerRoleId)
        assert.equal(childOrigin.sourceTaskId, binding.task_id)
        assert.equal(childOrigin.userId, userId)
        assert.equal(childOrigin.deviceId, peerInitial.executionDeviceId)
        assert.deepEqual(childOrigin.roleDelegation.ancestors, [binding.task_id])
        assert.deepEqual(childOrigin.roleDelegation.roles, [roleId, active.workerRoleId])
        assert.equal(childOrigin.roleDelegation.rootDevice, task.runtimeHandle.origin.deviceId)
        assert.deepEqual(child.runtimeHandle.taskPermissions, workerPermissions)
        const { items } = await rpc('runtime.stand_in.role_task.branches', {
          userId,
          taskId: binding.task_id,
        })
        const branch = items.find(row => row.taskId === child.taskId)
        assert.equal(branch?.root, childOrigin.roleDelegation.root)
        assert.equal(branch?.status, 'done')
        assert.equal(branch?.parentTaskId, binding.task_id)
        assert.equal(branch?.deviceId, peer.deviceId)
        const uncreatedTaskId =
          'stand-in-task-' +
          createHash('sha256')
            .update(JSON.stringify([userId, child.taskId, active.createCall]))
            .digest('hex')
        for (const owner of [{ rpc, readMissingTaskCode }, peer]) {
          const code = owner.readMissingTaskCode
            ? await owner.readMissingTaskCode(uncreatedTaskId)
            : (await owner.rpc('runtime.tasks.get', { taskId: uncreatedTaskId })).code
          assert.equal(code, 'task_not_found')
        }
        const traceRef = createHash('sha256')
          .update([params.projectId, issue.id, binding.device_id, binding.task_id].join('\0'))
          .digest('hex')
        const comments = await until(
          () =>
            request(
              `/v1/cloud-projects/${params.projectId}/loop-items/${issue.id}/activity-comments`
            ),
          rows => rows.some(row => row.body === active.publicReport) && rows,
          modelResponseTimeoutMs,
          `${label} must publish the verified specialist result in the original Issue`
        )
        const published = comments.filter(row => row.body.includes(active.workerResult))
        assert.equal(published.length, 1, 'Do not publish the specialist result twice')
        assert.equal(published[0].body, active.publicReport)
        assert.equal(published[0].generation_source, 'ai')
        assert.equal(
          published[0].trace_ref,
          traceRef,
          'The public result must come from the bound parent'
        )
        assert.equal(comments.find(row => row.body === completion)?.trace_ref, traceRef)
        assert.equal(active.workerRead, true)
        assert.equal(active.workerWriteDenied, true)
        await assert.rejects(access(active.workerForbiddenFile), { code: 'ENOENT' })
        return {
          deviceId,
          childDeviceId: peer.deviceId,
          childTaskId: child.taskId,
          root: branch.root,
          deniedTaskId: uncreatedTaskId,
          createDenial: active.createDenial,
          issueId: issue.id,
          publicResultId: published[0].id,
          publicResultTraceRef: traceRef,
          reportTurnId: reports[0].turnId,
          childPermissions: child.runtimeHandle.taskPermissions,
          readOnlyProbe: {
            allowedRead: active.workerRead,
            deniedWrite: active.workerWriteDenied,
            writeExitCode: active.workerWriteExitCode,
            threadId: active.workerThreadId,
          },
          taskId: binding.task_id,
          turnId,
          askBeforeAct: task.runtimeHandle.origin.askBeforeAct,
          reviewRequests: active.reviewRequests,
          allowedReviewRequests: active.allowedReviewRequests,
        }
      } catch (error) {
        failure = error
        throw error
      } finally {
        active = undefined
        const cleanupErrors = []
        const cleanup = async action => {
          try {
            await action()
          } catch (error) {
            cleanupErrors.push(error)
          }
        }
        await Promise.all([
          cleanup(() => rm(fixturePath, { recursive: true, force: true })),
          cleanup(async () => {
            const settings = await peer.rpc('runtime.stand_in.personal.get', { userId })
            if (settings.roles.some(row => row.id === workerRoleId))
              await savePeer(
                settings,
                settings.roles.filter(row => row.id !== workerRoleId)
              )
          }),
          (async () => {
            await cleanup(async () => {
              const settings = await rpc('runtime.stand_in.personal.get', { userId })
              if (settings.delegationRoutes?.some(route => route.id === workerRoleId))
                await saveRoute(settings, null)
            })
            await cleanup(async () => {
              const settings = await rpc('runtime.stand_in.personal.get', { userId })
              if (settings.roles.some(row => row.id === roleId))
                await save(
                  settings,
                  settings.roles.filter(row => row.id !== roleId)
                )
            })
          })(),
        ])
        await cleanup(() => updateIssueAssistantDefinitions(request, [], [roleId, workerRoleId]))
        if (cleanupErrors.length) {
          const failures = failure ? [failure, ...cleanupErrors] : cleanupErrors
          throw new AggregateError(
            failures,
            failure
              ? `${failure.message} (assignment review fixture cleanup also failed)`
              : 'Failed to clean up assignment review fixtures'
          )
        }
      }
    },
  }
}
