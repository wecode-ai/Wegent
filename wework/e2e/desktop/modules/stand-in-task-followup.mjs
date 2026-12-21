import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { accountCommandResult } from './account-auth-command.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
} from './response-protocol.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { CLOUD_PUBLIC_MODEL_NAME } from './shared.mjs'
import { shellCommandPollResponse } from './shell-command-response.mjs'
import { waitForValue } from './wait.mjs'

export function standInTaskFollowup({
  name,
  deviceId,
  discoverCloudDevice = false,
  first,
  next,
  matchDelivery,
  verifyReceipt,
  verifyDelivery,
  reportDelivery,
  verifySourceContext,
  verifyInitialTask,
}) {
  const firstWork = 'TASK_FOLLOWUP_' + name + '_WORK_PWD'
  const nextWork = 'TASK_FOLLOWUP_' + name + '_WORK_LS'
  const firstDone = 'TASK_FOLLOWUP_' + name + '_PWD_DONE'
  const nextDone = 'TASK_FOLLOWUP_' + name + '_LS_DONE'
  const paused = 'TASK_FOLLOWUP_' + name + '_PAUSED_REQUEST'
  const pausedWork = 'TASK_FOLLOWUP_' + name + '_PAUSED_WORK'
  const pausedResult = 'TASK_FOLLOWUP_' + name + '_PAUSED_RESULT'
  const initialCall = name + '-followup-pwd'
  const deviceCatalogCall = name + '-followup-find-cloud-device'
  const modelCatalogCall = name + '-followup-find-cloud-models'
  const projectCatalogCall = name + '-followup-find-cloud-projects'
  const catalogProjectKey = `${name}-followup-project-${process.pid}`
  const catalogProjectName = `${name} followup project ${process.pid}`
  const nextCall = name + '-followup-ls'
  const pausedCall = name + '-followup-paused'
  let taskId
  let discoveredDeviceId
  let discoveredModelId
  let discoveredProjectKey
  let workingDirectory
  let completed = 0
  let pausedExecutions = 0
  let pausedAttemptRequested = false

  const reportedResult = marker => (discoverCloudDevice ? marker + '\n' + workingDirectory : marker)

  function executionOptionCall(body, toolCallId, argumentsValue) {
    return mcpToolRequestEvents(body, {
      toolName: 'list_task_execution_options',
      directToolName: 'mcp__wework_stand_in__list_task_execution_options',
      argumentsValue,
      toolCallId,
      searchCallId: toolCallId + '-search',
    }).events
  }

  function executionOptionCatalog(body, toolCallId, label) {
    const output = readMcpToolOutput(body, toolCallId)
    let catalog
    try {
      catalog = JSON.parse(output)
    } catch (error) {
      assert.fail(`The ${label} MCP call failed: ${output}\n${error.message}`)
    }
    assert.equal(typeof catalog, 'object', `The ${label} MCP call must return a catalog`)
    assert.notEqual(catalog, null, `The ${label} MCP call must return a catalog`)
    return catalog
  }

  function model(body, latest) {
    if (latest.includes(pausedWork)) {
      pausedExecutions++
      return [assistantMessage('A paused target incorrectly executed the continuation.')]
    }
    if (taskId && latest.includes('An assistant task on the selected device has finished.')) {
      const userMessage = body.input.filter(item => item.role === 'user').at(-1)
      const [introduction, payload] = modelMessageText(userMessage).split('\n', 2)
      const result = introduction.startsWith(
        'An assistant task on the selected device has finished.'
      )
        ? JSON.parse(payload)
        : null
      if (result?.taskId === taskId && result.status === 'failed') {
        assert.equal(pausedAttemptRequested, true, 'Only the paused follow-up is expected to fail')
        assert.equal(completed, 2, 'The target must complete both turns before it is paused')
        assert.equal(result.deviceId, deviceId())
        assert.equal(result.roleId, '@primary')
        assert.equal(result.errorCode, 'role_unavailable')
        return [assistantMessage(pausedResult)]
      }
    }
    if (taskId && matchDelivery(latest, taskId)) {
      assert.ok(completed === 1 || completed === 2, 'A reported task must have executed')
      if (reportDelivery) return reportDelivery(body)
      const result = completed === 2 ? nextDone : firstDone
      verifyDelivery?.(latest, result)
      if (discoverCloudDevice) {
        assert.ok(
          latest.includes(workingDirectory),
          'The source must receive the native shell output'
        )
      }
      return [assistantMessage(reportedResult(result))]
    }
    if (latest.includes(firstWork) || latest.includes(nextWork)) {
      const followup = latest.includes(nextWork)
      const id = (followup ? nextCall : initialCall) + '-shell'
      const result = accountCommandResult(body.input, id)
      if (!result) {
        const cmd = followup ? 'pwd && ls' : 'pwd'
        return selectedToolCall(id, selectTool(body, 'exec_command', { cmd }))
      }
      if (result.sessionId) {
        return shellCommandPollResponse(body, result.pollId, result.sessionId)
      }
      assert.match(result.output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
      const directory = result.output
        .split('\n')
        .find(line => line.startsWith('/'))
        ?.trim()
      assert.ok(directory, 'The native shell must return its current directory')
      if (followup) assert.equal(directory, workingDirectory, 'ls must run in the original cwd')
      else workingDirectory = directory
      completed++
      return [assistantMessage(reportedResult(followup ? nextDone : firstDone))]
    }
    const pausedFollowup = latest.includes(paused)
    if (!latest.includes(first) && !latest.includes(next) && !pausedFollowup) return null
    const followup = pausedFollowup || latest.includes(next)
    const toolName = followup ? 'continue_task' : 'create_task'
    const requestId = pausedFollowup ? pausedCall : followup ? nextCall : initialCall
    if (requestContainsToolOutput(body, requestId)) {
      const receipt = JSON.parse(readMcpToolOutput(body, requestId))
      if (pausedFollowup) {
        assert.equal(receipt.taskId, taskId)
        return [assistantMessage('已提交续接申请。')]
      }
      assert.equal(receipt.accepted, true, JSON.stringify(receipt))
      assert.equal(receipt.deviceId, deviceId())
      assert.ok(receipt.taskId)
      verifyReceipt(receipt)
      if (followup) assert.equal(receipt.taskId, taskId)
      else taskId = receipt.taskId
      return [assistantMessage('已安排执行。')]
    }
    if (followup) {
      if (!pausedFollowup) verifySourceContext?.(body)
      assert.ok(taskId)
    }
    if (!followup && discoverCloudDevice) {
      if (!requestContainsToolOutput(body, deviceCatalogCall)) {
        return executionOptionCall(body, deviceCatalogCall, { kind: 'devices' })
      }
      const catalog = executionOptionCatalog(body, deviceCatalogCall, 'device catalog')
      const selected = catalog.items?.find(
        device =>
          device.device_type === 'cloud' &&
          !device.current &&
          ['online', 'busy'].includes(device.status)
      )
      assert.ok(selected, 'The source assistant must discover an online cloud device')
      assert.equal(
        selected.device_id,
        deviceId(),
        'The discovered device must be the cloud fixture'
      )
      discoveredDeviceId = selected.device_id
      if (!requestContainsToolOutput(body, modelCatalogCall)) {
        return executionOptionCall(body, modelCatalogCall, {
          kind: 'models',
          deviceId: discoveredDeviceId,
        })
      }
      const modelCatalog = executionOptionCatalog(
        body,
        modelCatalogCall,
        'cross-device model catalog'
      )
      const selectedModel = modelCatalog.models?.find(
        model => model.runtime === 'codex' && model.is_default
      )
      assert.ok(
        selectedModel,
        'The cross-device model catalog must expose the cloud Executor default Codex model'
      )
      assert.equal(
        modelCatalog.cloud_models_error,
        undefined,
        `The cross-device cloud model catalog failed: ${JSON.stringify(modelCatalog.cloud_models_error)}`
      )
      assert.ok(
        modelCatalog.cloud_models?.some(
          model => model.source === 'cloud' && model.model_id === CLOUD_PUBLIC_MODEL_NAME
        ),
        'The cross-device model catalog must include the seeded account cloud model'
      )
      discoveredModelId = selectedModel.model_id
      if (!requestContainsToolOutput(body, projectCatalogCall)) {
        return executionOptionCall(body, projectCatalogCall, {
          kind: 'projects',
          deviceId: discoveredDeviceId,
          query: catalogProjectName,
        })
      }
      const projectCatalog = executionOptionCatalog(
        body,
        projectCatalogCall,
        'cross-device project catalog'
      )
      const selectedProject = projectCatalog.items?.find(
        project => project.key === catalogProjectKey && project.name === catalogProjectName
      )
      assert.ok(
        selectedProject,
        'The cross-device project catalog must expose the cloud Executor local project'
      )
      assert.equal(projectCatalog.total, 1)
      discoveredProjectKey = selectedProject.key
    }
    return mcpToolRequestEvents(body, {
      toolName,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      argumentsValue: followup
        ? { requestId, taskId, message: pausedFollowup ? pausedWork : nextWork }
        : {
            requestId,
            title: name + ' shell follow-up',
            message: firstWork,
            execution: { deviceId: discoveredDeviceId ?? deviceId() },
          },
      toolCallId: requestId,
      searchCallId: `${requestId}-search`,
    }).events
  }

  return {
    model,
    async verify({
      send,
      waitForReply,
      rpc,
      sourceRpc,
      userId,
      modelResponseTimeoutMs,
      expectedTaskPermissions,
      issueTaskId,
    }) {
      const read = async () => (await rpc('runtime.tasks.get', { taskId })).task
      async function verifyPersistedReply(task, marker) {
        const turnId = task.runtimeHandle.lastTurnId
        const matchingReplies = history =>
          history.messages?.filter(
            message =>
              message.role === 'assistant' &&
              message.status === 'done' &&
              message.turnId === turnId &&
              message.content?.trim() === marker
          ) ?? []
        const history = await waitForValue(
          () => rpc('runtime.tasks.transcript', { taskId, refresh: true, limit: 20 }),
          value => matchingReplies(value).length > 0,
          `The native turn ${turnId} did not persist its assistant reply ${marker}`,
          modelResponseTimeoutMs
        )
        assert.equal(history.taskId, taskId)
        assert.equal(history.sessionThreadId ?? history.threadId, task.threadId)
        assert.equal(matchingReplies(history).length, 1)
        assert.ok(history.turns.some(turn => turn.id === turnId))
      }
      const catalog = await rpc('runtime.runner.catalog', {})
      assert.ok(
        catalog.models.some(model => model.runtime === 'codex' && model.is_default),
        'The selected Executor must expose a native default Codex model'
      )
      if (discoverCloudDevice) {
        const registered = await rpc('runtime.projects.upsert_local', {
          projectKey: catalogProjectKey,
          name: catalogProjectName,
          roots: [tmpdir()],
          runtime: 'codex',
        })
        assert.equal(registered.success, true, JSON.stringify(registered))
        assert.equal(registered.projectKey, catalogProjectKey)
      }
      await send(first)
      await waitForReply(firstDone)
      const original = await read()
      assert.equal(original.status, 'done')
      assert.equal(original.taskId, taskId)
      assert.ok(original.threadId, 'The first shell turn must persist a thread')
      assert.ok(original.runtimeHandle.lastTurnId)
      assert.ok(original.workspacePath, 'The first turn must persist its workspace')
      if (expectedTaskPermissions) {
        assert.deepEqual(original.runtimeHandle.taskPermissions, expectedTaskPermissions)
      }
      verifyInitialTask?.(original)
      await verifyPersistedReply(original, reportedResult(firstDone))
      await send(next)
      await waitForReply(nextDone)
      const resumed = await read()
      assert.equal(resumed.status, 'done')
      assert.equal(resumed.taskId, taskId)
      assert.ok(resumed.runtimeHandle.lastTurnId)
      assert.notEqual(
        resumed.runtimeHandle.lastTurnId,
        original.runtimeHandle.lastTurnId,
        'The second native turn must persist its own completed receipt'
      )
      assert.equal(resumed.threadId, original.threadId)
      assert.equal(resumed.workspacePath, original.workspacePath)
      if (expectedTaskPermissions) {
        assert.deepEqual(resumed.runtimeHandle.taskPermissions, expectedTaskPermissions)
      }
      await verifyPersistedReply(resumed, reportedResult(nextDone))
      assert.equal(completed, 2, 'Exactly one pwd and one ls turn must execute')
      if (discoverCloudDevice) {
        assert.equal(discoveredDeviceId, deviceId())
        assert.ok(discoveredModelId, 'The cross-device model catalog was not queried')
        assert.equal(discoveredProjectKey, catalogProjectKey)
      }
      const sourceTaskId =
        issueTaskId ??
        (await sourceRpc('runtime.stand_in.conversation', { userId, resolveOnly: true }))
          .conversationTaskId
      if (discoverCloudDevice) {
        const target = await rpc('runtime.stand_in.device_identity', {})
        assert.ok(target.deviceId, 'The cloud Executor must identify itself')
        assert.equal(original.runtimeHandle.origin.deviceId, target.deviceId)
        assert.equal(original.runtimeHandle.origin.sourceTaskId, sourceTaskId)
      }
      const readBranch = async () => {
        const { items } = await sourceRpc('runtime.stand_in.role_task.branches', {
          userId,
          taskId: sourceTaskId,
        })
        return items.find(branch => branch.taskId === taskId)
      }
      const settled = await waitForValue(
        readBranch,
        branch => branch?.status === 'done',
        'The source did not persist the successful specialist continuation',
        modelResponseTimeoutMs
      )
      if (discoverCloudDevice) {
        assert.equal(settled.deviceId, discoveredDeviceId)
      }
      const evidence = {
        deviceId: deviceId(),
        ...(discoverCloudDevice && {
          discoveredDeviceId,
          discoveredModelId,
          discoveredProjectKey,
        }),
        ...(expectedTaskPermissions && { taskPermissions: resumed.runtimeHandle.taskPermissions }),
        taskId,
        threadId: original.threadId,
        workspacePath: original.workspacePath,
        workingDirectory,
        turnIds: [original.runtimeHandle.lastTurnId, resumed.runtimeHandle.lastTurnId],
        executions: completed,
        modelType: original.runtimeHandle.modelSelection?.modelType,
      }
      if (issueTaskId) return evidence
      const readSettings = () => rpc('runtime.stand_in.personal.get', { userId })
      const setPrimaryEnabled = (settings, enabled) =>
        rpc('runtime.stand_in.personal.save', {
          userId,
          settings: { ...settings, primary: { ...settings.primary, enabled } },
        })
      const settings = await readSettings()
      assert.equal(
        settings.primary?.enabled,
        true,
        'The target was not enabled for the first rounds'
      )
      let rejected
      try {
        const saved = await setPrimaryEnabled(settings, false)
        assert.equal(saved.primary.enabled, false)
        // Send through the same source conversation even when its own automatic role is paused.
        pausedAttemptRequested = true
        const sent = await sourceRpc('runtime.stand_in.conversation', {
          userId,
          message: paused,
          options: { expectedConversationTaskId: sourceTaskId },
        })
        assert.equal(sent.taskId, sourceTaskId)
        rejected = await waitForValue(
          readBranch,
          branch => branch?.attempt === settled.attempt + 1 && branch.status === 'failed',
          'The paused target did not reject the new attempt',
          modelResponseTimeoutMs
        )
        assert.equal(rejected.errorCode, 'role_unavailable')
        assert.equal(rejected.deviceId, settled.deviceId)
        const unchanged = await read()
        assert.equal(unchanged.threadId, resumed.threadId)
        assert.equal(unchanged.runtimeHandle.lastTurnId, resumed.runtimeHandle.lastTurnId)
        assert.equal(pausedExecutions, 0, 'The rejected continuation reached the model')
      } finally {
        const restored = await setPrimaryEnabled(await readSettings(), settings.primary.enabled)
        assert.equal(restored.primary.enabled, settings.primary.enabled)
      }
      // In the local flow the paused target also owns the result conversation.
      // Restore automatic input there before waiting for the rejected attempt's reply.
      await waitForReply(pausedResult)
      return {
        ...evidence,
        pausedContinuation: {
          attempt: rejected.attempt,
          errorCode: rejected.errorCode,
          executions: pausedExecutions,
        },
      }
    },
  }
}
