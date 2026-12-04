import assert from 'node:assert/strict'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
} from './response-protocol.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { runtimeTranscriptBlocks } from './runtime-transcript-evidence.mjs'

const first =
  '在云机器上执行 pwd，告诉我工作目录，并用 wework_control 创建子任务，让它继续创建孙任务。'
const next = '再帮我执行下 ls。'
const firstWork = 'REMOTE_FOLLOWUP_WORK_PWD'
const nextWork = 'REMOTE_FOLLOWUP_WORK_LS'
const childWork = 'REMOTE_FOLLOWUP_CONTROL_CHILD_WORK'
const childDone = 'REMOTE_FOLLOWUP_CONTROL_CHILD_DONE'
const childCall = 'remote-control-child'
const siblingCall = 'remote-control-sibling'
const siblingWork = 'REMOTE_FOLLOWUP_CONTROL_SIBLING_WORK'
const siblingDone = 'REMOTE_FOLLOWUP_CONTROL_SIBLING_DONE'
const grandchildWork = 'REMOTE_FOLLOWUP_CONTROL_GRANDCHILD_WORK'
const grandchildDone = 'REMOTE_FOLLOWUP_CONTROL_GRANDCHILD_DONE'
const grandchildReported = 'REMOTE_FOLLOWUP_CONTROL_GRANDCHILD_REPORTED'
const firstDone = 'REMOTE_FOLLOWUP_PWD_DONE'
const ownerReported = 'REMOTE_FOLLOWUP_OWNER_RECEIVED_GRANDCHILD_RESULT'
const nextDone = 'REMOTE_FOLLOWUP_LS_DONE'

/** Drive two real turns and compare the execution address and native thread. */
export function standInRemoteFollowup(deviceId) {
  let taskId
  let childTaskId
  let grandchildTaskId
  let siblingTaskId
  let workingDirectory
  let completed = 0

  function createChild(body, message, call = childCall) {
    if (!requestContainsToolOutput(body, call)) {
      const { events } = mcpToolRequestEvents(body, {
        toolName: 'create_conversation',
        directToolName: 'mcp__wework_control__create_conversation',
        argumentsValue: { message, request_key: call },
        toolCallId: call,
        searchCallId: `${call}-search`,
      })
      return { events }
    }
    const receipt = JSON.parse(readMcpToolOutput(body, call))
    assert.equal(receipt.accepted, true, JSON.stringify(receipt))
    assert.equal(receipt.device_id, deviceId)
    assert.ok(receipt.taskId)
    return { id: receipt.taskId }
  }

  function readChildResult(body, task, call, evidence, conclusion) {
    if (!requestContainsToolOutput(body, call)) {
      return mcpToolRequestEvents(body, {
        toolName: 'read_task',
        directToolName: 'mcp__wework_stand_in__read_task',
        argumentsValue: { taskId: task },
        toolCallId: call,
        searchCallId: `${call}-search`,
      }).events
    }
    assert.ok(readMcpToolOutput(body, call).includes(evidence))
    return [assistantMessage(conclusion)]
  }

  function model(body, latest) {
    if (latest.includes('Wework delegated task result:')) {
      if (grandchildTaskId && latest.includes(`taskId=${grandchildTaskId},`)) {
        return readChildResult(
          body,
          grandchildTaskId,
          'remote-grandchild-result',
          grandchildDone,
          grandchildReported
        )
      }
      if (childTaskId && latest.includes(`taskId=${childTaskId},`)) {
        return readChildResult(
          body,
          childTaskId,
          'remote-child-result',
          grandchildReported,
          childDone
        )
      }
      if (siblingTaskId && latest.includes(`taskId=${siblingTaskId},`)) {
        return readChildResult(
          body,
          siblingTaskId,
          'remote-sibling-result',
          siblingDone,
          siblingDone
        )
      }
    }
    if (latest.includes('An assistant task on the selected device has finished.')) {
      if (!taskId || !latest.includes(taskId)) return null
      const { content } = JSON.parse(latest)
      const message =
        typeof content === 'string'
          ? content
          : content.find(part =>
              part.text?.includes('An assistant task on the selected device has finished.')
            )?.text
      assert.ok(message)
      const outcome = JSON.parse(message.slice(message.indexOf('\n') + 1))
      if (outcome.conclusion === nextDone) return [assistantMessage(nextDone)]
      assert.deepEqual(
        new Set(outcome.conclusion.split('\n\n')),
        new Set([`${firstDone} ${workingDirectory}`, childDone, grandchildDone, siblingDone])
      )
      const branches = new Map(outcome.branches.map(branch => [branch.taskId, branch.conclusion]))
      assert.equal(branches.get(childTaskId), childDone)
      assert.equal(branches.get(grandchildTaskId), grandchildDone)
      assert.equal(branches.get(siblingTaskId), siblingDone)
      return [assistantMessage(`${ownerReported} ${outcome.conclusion}`)]
    }
    if (latest.includes(siblingWork)) return [assistantMessage(siblingDone)]
    if (latest.includes(grandchildWork)) return [assistantMessage(grandchildDone)]
    if (latest.includes(childWork)) {
      const created = createChild(body, grandchildWork)
      if (created.events) return created.events
      grandchildTaskId = created.id
      return [assistantMessage(childDone)]
    }
    if (latest.includes(firstWork) || latest.includes(nextWork)) {
      const followup = latest.includes(nextWork)
      const id = followup ? 'remote-ls-shell' : 'remote-pwd-shell'
      if (!requestContainsToolOutput(body, id)) {
        const cmd = followup ? 'pwd && ls' : 'pwd'
        return selectedToolCall(id, selectTool(body, 'exec_command', { cmd }))
      }
      const output = readMcpToolOutput(body, id)
      const directory = output
        .split('\n')
        .find(line => line.startsWith('/'))
        ?.trim()
      assert.ok(directory, 'The native shell must return its current directory')
      if (followup) assert.equal(directory, workingDirectory, 'ls must run in the original cwd')
      else workingDirectory = directory
      if (!followup) {
        const created = createChild(
          body,
          `${childWork}\nUse wework_control to create a grandchild conversation on this device.`
        )
        if (created.events) return created.events
        childTaskId = created.id
        const sibling = createChild(body, siblingWork, siblingCall)
        if (sibling.events) return sibling.events
        siblingTaskId = sibling.id
      }
      completed++
      return [assistantMessage(followup ? nextDone : `${firstDone} ${workingDirectory}`)]
    }
    if (!latest.includes(first) && !latest.includes(next)) return null
    const followup = latest.includes(next)
    const toolName = followup ? 'continue_task' : 'create_task'
    const requestId = followup ? 'remote-followup-ls' : 'remote-followup-pwd'
    if (requestContainsToolOutput(body, requestId)) {
      const receipt = JSON.parse(readMcpToolOutput(body, requestId))
      assert.equal(receipt.accepted, true, JSON.stringify(receipt))
      assert.equal(receipt.deviceId, deviceId)
      assert.ok(receipt.conversationId)
      if (followup) assert.equal(receipt.taskId, taskId)
      else taskId = receipt.taskId
      return [assistantMessage('已安排执行。')]
    }
    if (followup) {
      assert.ok(JSON.stringify(body).includes('continues the exact worker taskId'))
      assert.ok(taskId)
    }
    return mcpToolRequestEvents(body, {
      toolName,
      directToolName: `mcp__wework_stand_in__${toolName}`,
      argumentsValue: followup
        ? { requestId, taskId, message: nextWork }
        : {
            requestId,
            title: 'Cloud shell follow-up',
            message: firstWork,
            execution: { deviceId },
          },
      toolCallId: requestId,
      searchCallId: `${requestId}-search`,
    }).events
  }

  return {
    model,
    async verify({ send, waitForReply, remote, permissions, timeoutMs }) {
      const read = async () => (await remote('runtime.tasks.get', { taskId })).task
      const catalog = await remote('runtime.runner.catalog', {})
      assert.ok(
        catalog.models.some(model => model.runtime === 'codex' && model.is_default),
        'The cloud executor must have a native default to exercise model priority'
      )
      const approved = new Set()
      const approveCreation = async (getTaskId, failureMessage) => {
        const pending = await until(
          async () => {
            const taskId = getTaskId()
            if (!taskId) return undefined
            const transcript = await remote('runtime.tasks.transcript', { taskId })
            return runtimeTranscriptBlocks(transcript)
              .map(block => block.render_payload)
              .find(
                payload =>
                  payload?.interactionStatus === 'pending' &&
                  !approved.has(JSON.stringify([taskId, payload.requestId])) &&
                  payload.questions?.some(
                    question =>
                      question.id.startsWith('mcp_tool_call_approval_') &&
                      question.question.includes('create_conversation')
                  )
              )
          },
          Boolean,
          failureMessage,
          timeoutMs
        )
        const approval = pending.questions.find(question =>
          question.question.includes('create_conversation')
        )
        assert.ok(approval.options.some(option => option.label === 'Allow'))
        const confirmed = await remote('runtime.tasks.send', {
          taskId: getTaskId(),
          requestUserInputResponse: {
            requestId: pending.requestId,
            itemId: pending.itemId,
            interactionScope: pending.interactionScope,
            answers: { [approval.id]: { answers: ['Allow'] } },
          },
        })
        assert.equal(confirmed.accepted, true, JSON.stringify(confirmed))
        approved.add(JSON.stringify([getTaskId(), pending.requestId]))
      }
      await send(first)
      await approveCreation(
        () => taskId,
        'The cloud task must request native confirmation to create its child'
      )
      await approveCreation(
        () => taskId,
        'The cloud task must request native confirmation to create the second branch'
      )
      await approveCreation(
        () => childTaskId,
        'The child task must request native confirmation to create its own child'
      )
      await waitForReply(ownerReported)
      const original = await until(
        read,
        task => task.status === 'done',
        'The cloud task must settle before continuation',
        timeoutMs
      )
      assert.deepEqual(original.runtimeHandle.taskPermissions, permissions)
      const verifyDescendant = async (descendantId, parentId, completion) => {
        const { task } = await until(
          () => remote('runtime.tasks.get', { taskId: descendantId }),
          result => result.task?.status === 'done',
          `Cloud task ${descendantId} must complete`,
          timeoutMs
        )
        assert.equal(task.runtimeHandle.origin.sourceTaskId, parentId)
        assert.deepEqual(task.runtimeHandle.taskPermissions, permissions)
        assert.equal(task.workspacePath, original.workspacePath)
        const transcript = await remote('runtime.tasks.transcript', { taskId: descendantId })
        assert.ok(
          transcript.messages.some(
            message => message.role === 'assistant' && message.content === completion
          )
        )
      }
      await verifyDescendant(childTaskId, taskId, childDone)
      await verifyDescendant(grandchildTaskId, childTaskId, grandchildDone)
      await verifyDescendant(siblingTaskId, taskId, siblingDone)
      await until(
        () => remote('runtime.tasks.transcript', { taskId: childTaskId }),
        transcript =>
          transcript.messages.some(
            message => message.role === 'assistant' && message.content.includes(grandchildReported)
          ),
        'The direct parent must receive the result and read the finished child transcript',
        timeoutMs
      )
      assert.ok(original.threadId, 'The first cloud shell turn must persist a thread')
      assert.ok(
        ['user', 'group', 'public'].includes(original.runtimeHandle.modelSelection?.modelType),
        'A cloud model must win when the cloud executor also has a native model'
      )
      await send(next)
      await waitForReply(nextDone)
      const resumed = await until(
        read,
        task => task.status === 'done',
        'The continued cloud task must settle',
        timeoutMs
      )
      assert.ok(resumed.runtimeHandle.lastTurnId)
      assert.notEqual(
        resumed.runtimeHandle.lastTurnId,
        original.runtimeHandle.lastTurnId,
        'The second native turn must persist its own completed receipt'
      )
      assert.equal(resumed.threadId, original.threadId)
      assert.equal(resumed.workspacePath, original.workspacePath)
      assert.equal(completed, 2, 'Exactly one pwd and one ls turn must execute')
    },
  }
}
