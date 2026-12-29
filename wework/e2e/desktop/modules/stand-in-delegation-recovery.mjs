import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  responseCreated,
} from './response-protocol.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'
import { withTimeout } from './wait.mjs'

const DEPENDENCY_REQUEST = '先准备一份记录，再复核其内容，并将复核意见交回原任务。'
const DEPENDENCY_WORK = [
  { title: '准备记录', message: '整理一份记录供复核。' },
  { title: '复核记录', message: '使用已有记录核对所缺内容。' },
]
const PREREQUISITE_RESULT = '记录已就绪。'
const DEPENDENCY_FINAL = '复核完成，请补充结论。'
const REWORK_BRIEF = '请在原任务中补齐结论。'
const REWORK_RESULT = '结论已写入原记录。'
const REWORK_FINAL = '原任务已按复核意见完成。'

export function standInDelegationRecovery() {
  const dependencies = []
  const dependencyRuns = [0, 0]
  let reworkRuns = 0
  const releaseReview = Promise.withResolvers()
  const reworkAccepted = Promise.withResolvers()
  const reworkReturned = Promise.withResolvers()

  return {
    release: () => releaseReview.resolve(),

    async waitForOwnerResults(timeoutMs) {
      await withTimeout(
        reworkAccepted.promise,
        timeoutMs,
        'The owner did not receive the review and dispatch rework to the original task'
      )
      await withTimeout(
        reworkReturned.promise,
        timeoutMs,
        'The owner did not receive the rework result from the original task'
      )
    },

    async handleModel(body, latest, response, reply, roleId, targetDeviceId) {
      if (latest.includes('A specialist task on another device has finished.')) {
        if (latest.includes(DEPENDENCY_WORK[1].title)) {
          assert.ok(latest.includes(DEPENDENCY_FINAL))
          assert.ok(latest.includes(dependencies[1]), 'The review must identify its task')
          const id = 'remote-record-rework'
          if (!requestContainsToolOutput(body, id)) {
            const { events } = mcpToolRequestEvents(body, {
              toolName: 'delegate_role_task',
              directToolName: 'mcp__wework_stand_in__delegate_role_task',
              argumentsValue: {
                roleId,
                taskId: dependencies[0],
                requestId: id,
                message: REWORK_BRIEF,
                dependsOn: [dependencies[1]],
              },
              searchCallId: `${id}-search`,
              toolCallId: id,
            })
            reply(response, events)
            return true
          }
          const dispatch = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(dispatch.accepted, true)
          assert.equal(dispatch.taskId, dependencies[0])
          assert.equal(dispatch.deviceId, targetDeviceId)
          reply(response, [assistantMessage(DEPENDENCY_FINAL)])
          reworkAccepted.resolve()
          return true
        }
        if (latest.includes(DEPENDENCY_WORK[0].title)) {
          assert.ok(latest.includes(dependencies[0]))
          const reworked = latest.includes(REWORK_RESULT)
          reply(response, reworked ? [assistantMessage(REWORK_FINAL)] : [])
          if (reworked) reworkReturned.resolve()
          return true
        }
        return false
      }
      if (latest.includes(REWORK_BRIEF)) {
        assert.ok(latest.includes(DEPENDENCY_FINAL), 'Rework must receive the review conclusion')
        reworkRuns++
        reply(response, [assistantMessage(REWORK_RESULT)])
        return true
      }
      for (const [index, item] of DEPENDENCY_WORK.entries()) {
        if (!latest.includes(item.message)) continue
        dependencyRuns[index]++
        if (index === 0 && dependencyRuns[index] === 1) {
          const id = `cross-device-error-${crypto.randomUUID()}`
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            createSse([
              responseCreated(id),
              {
                type: 'response.failed',
                response: {
                  id,
                  status: 'failed',
                  error: {
                    code: 'invalid_prompt',
                    message: 'The model rejected the first execution attempt.',
                  },
                },
              },
            ])
          )
        } else if (index === 0) {
          reply(response, [assistantMessage(PREREQUISITE_RESULT)])
        } else {
          assert.ok(
            latest.includes(PREREQUISITE_RESULT),
            'The dependent needs the actual recorded result'
          )
          await releaseReview.promise
          if (!response.destroyed) reply(response, [assistantMessage(DEPENDENCY_FINAL)])
        }
        return true
      }
      if (latest.includes(DEPENDENCY_REQUEST)) {
        for (const [index, item] of DEPENDENCY_WORK.entries()) {
          const id = `remote-dependency-${index}`
          if (!requestContainsToolOutput(body, id)) {
            const { events } = mcpToolRequestEvents(body, {
              toolName: 'delegate_role_task',
              directToolName: 'mcp__wework_stand_in__delegate_role_task',
              argumentsValue: {
                roleId,
                requestId: id,
                ...item,
                ...(index ? { dependsOn: [dependencies[0]] } : {}),
              },
              searchCallId: `${id}-search`,
              toolCallId: id,
            })
            reply(response, events)
            return true
          }
          const dispatch = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(dispatch.accepted, true)
          assert.equal(dispatch.deviceId, targetDeviceId)
          assert.ok(dispatch.taskId)
          if (index) {
            assert.notEqual(dispatch.taskId, dependencies[0])
            assert.equal(dispatch.status, 'waiting_for_dependencies')
          }
          dependencies[index] = dispatch.taskId
        }
        reply(response, [assistantMessage('已安排准备与复核。')])
        return true
      }
      return false
    },

    async verify({
      target,
      targetLogPath,
      userId,
      readBranches,
      timeoutMs,
      start,
      observeFailure,
      retry,
      waitForOwnerReplies,
    }) {
      await start(DEPENDENCY_REQUEST)
      const { items } = await storyUntil(
        readBranches,
        ({ items }) =>
          items.some(
            branch =>
              branch.taskId === dependencies[0] && branch.status === 'failed' && branch.retryAllowed
          ) &&
          items.some(
            branch => branch.taskId === dependencies[1] && branch.status === 'blocked_by_dependency'
          ),
        timeoutMs,
        'The failed prerequisite must block the dependent and be eligible for retry'
      )
      const failed = items.find(branch => branch.taskId === dependencies[0])
      await observeFailure?.(failed)
      assert.deepEqual(dependencyRuns, [1, 0])
      await retry(failed)
      const originalId = dependencies[0]
      const getOriginal = async () =>
        (await target('runtime.tasks.get', { taskId: originalId })).task
      const writePermission = { permissionMode: 'workspace-write' }
      let beforeRework
      let reworkLogOffset
      try {
        const { items } = await storyUntil(
          readBranches,
          ({ items }) =>
            items.some(branch => branch.taskId === originalId && branch.status === 'done'),
          timeoutMs,
          'The original conversation should receive the successful prerequisite retry'
        )
        const retried = items.find(branch => branch.taskId === originalId)
        assert.equal(retried.attempt, 1)
        assert.equal(retried.taskAddress.taskId, originalId)
        beforeRework = await getOriginal()
        assert.equal(beforeRework.taskId, originalId)
        assert.ok(beforeRework.threadId)
        assert.ok(beforeRework.workspacePath)
        assert.equal(beforeRework.runtimeHandle.taskPermissions.permissionMode, 'full-access')
        const changed = await target('runtime.tasks.permissions.set', {
          userId,
          taskId: originalId,
          taskPermissions: writePermission,
        })
        assert.deepEqual(changed.taskPermissions, writePermission)
        reworkLogOffset = (await readFile(targetLogPath, 'utf8')).length
      } finally {
        releaseReview.resolve()
      }
      await waitForOwnerReplies([DEPENDENCY_FINAL, REWORK_FINAL])
      const branches = await storyUntil(
        readBranches,
        ({ items }) =>
          items.some(
            branch =>
              branch.taskId === originalId && branch.attempt === 2 && branch.status === 'done'
          ),
        timeoutMs,
        'The retried branch must record the rework result after the owner replies'
      )
      const reworked = branches.items.find(branch => branch.taskId === originalId)
      assert.equal(reworked.status, 'done')
      assert.equal(reworked.attempt, 2)
      assert.deepEqual(reworked.prerequisiteTaskIds, [dependencies[1]])
      assert.equal(branches.items.filter(branch => branch.root === reworked.root).length, 2)
      assert.deepEqual(dependencyRuns, [2, 1])
      assert.equal(reworkRuns, 1)
      const resumed = await getOriginal()
      assert.equal(resumed.threadId, beforeRework.threadId)
      assert.equal(resumed.workspacePath, beforeRework.workspacePath)
      assert.equal(resumed.title, beforeRework.title)
      assert.deepEqual(resumed.runtimeHandle.taskPermissions, writePermission)
      const sandboxLog = await readFile(targetLogPath, 'utf8')
      const applied = sandboxLog
        .slice(reworkLogOffset)
        .split('\n')
        .findLast(
          line =>
            line.includes('codex source sandbox applied ') &&
            line.includes(` thread_id=${resumed.threadId} `)
        )
      assert.ok(
        applied?.includes(String.raw`\"id\":\":workspace\"`) && applied.includes('workspaceWrite'),
        'The resumed Codex turn must use the owner-granted workspace-write profile'
      )
      const { messages } = await target('runtime.tasks.transcript', { taskId: originalId })
      const answers = messages.filter(item => item.role === 'assistant').map(item => item.content)
      assert.ok(answers.includes(PREREQUISITE_RESULT))
      assert.ok(answers.includes(REWORK_RESULT))
      return {
        originalId,
        dependentId: dependencies[1],
        threadId: resumed.threadId,
        workspacePath: resumed.workspacePath,
        beforeReworkPermissions: beforeRework.runtimeHandle.taskPermissions,
        taskPermissions: resumed.runtimeHandle.taskPermissions,
        dependencyRuns,
        reworkRuns,
      }
    },
  }
}
