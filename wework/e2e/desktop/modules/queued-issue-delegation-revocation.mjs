import assert from 'node:assert/strict'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { updateIssueAssistantDefinitions } from './stand-in-role-device-change.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'

const fixture = `ISSUE_DELEGATION_REVOCATION_${process.pid}`
const blocker = `${fixture}_HOLD_TARGET_SLOT`
const child = `${fixture}_MUST_NOT_EXECUTE`
const blockerCall = 'issue-revocation-occupy-target'
const childCall = 'issue-revocation-queue-child'
const sourceRoleId = 'issue-revocation-source'
const targetRoleId = 'issue-revocation-target'
const permissions = { permissionMode: 'read-only' }

function delegate(body, callId, message) {
  return mcpToolRequestEvents(body, {
    toolName: 'delegate_role_task',
    directToolName: 'mcp__wework_stand_in__delegate_role_task',
    argumentsValue: { roleId: targetRoleId, requestId: callId, title: message, message },
    searchCallId: callId + '-search',
    toolCallId: callId,
  }).events
}

function reply(response, id, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
}

async function createRevocableProject(request, userId, cloudRecordId) {
  const password = 'issue-delegation-e2e-only'
  const owner = await request('/admin/users', {
    user_name: `e2e-issue-revocation-owner-${process.pid}`,
    password,
    role: 'user',
    auth_source: 'password',
  })
  const login = await request('/auth/login', { user_name: owner.user_name, password })
  const asOwner = (path, body, method) => request(path, body, login.access_token, method)
  const workspace = await asOwner('/v1/workspaces', { name: fixture })
  const project = await asOwner('/v1/cloud-projects', {
    workspace_id: workspace.id,
    name: fixture,
    task_provider: 'local',
  })
  const workspacePath = `/v1/workspaces/${workspace.id}`
  const projectPath = `/v1/cloud-projects/${project.id}`
  await asOwner(`${workspacePath}/members`, { user_id: userId, role: 'Developer' })
  await asOwner(`${projectPath}/members`, { user_id: userId, role: 'Developer' })
  await request(`${workspacePath}/execution-environments`, { device_id: cloudRecordId })
  await asOwner(`${projectPath}/execution-environments`, { device_id: cloudRecordId })
  return {
    project,
    createIssue: body => asOwner(`${projectPath}/loop-items`, body),
    revoke: () => asOwner(`${projectPath}/members/${userId}`, { role: 'Viewer' }, 'PATCH'),
  }
}

async function configureRoles({ local, peer, request, userId, projectId, workspace }) {
  const sourceSettings = await local.rpc('runtime.stand_in.personal.get', { userId })
  const targetSettings = await peer.rpc('runtime.stand_in.personal.get', { userId })
  const tag = `issue-revocation-${process.pid}`
  const source = {
    ...standInRoleFixture(sourceSettings.executionDeviceId, sourceRoleId),
    name: 'Issue revocation source',
    enabled: true,
    workspace,
    taskPermissions: permissions,
    collaboration: {
      enabled: true,
      allProjects: false,
      projects: [{ id: String(projectId), store: 'cloud' }],
      excludedProjects: [],
      tags: [tag],
      policy: { automatic: true, askBeforeAct: false, immediate: true },
    },
  }
  const target = {
    ...standInRoleFixture(targetSettings.executionDeviceId, targetRoleId),
    name: 'Issue revocation specialist',
    enabled: true,
    taskPermissions: permissions,
  }
  const route = { ...target, executionDeviceId: peer.deviceId }
  await updateIssueAssistantDefinitions(request, [
    { ...source, executionDeviceId: local.deviceId },
    route,
  ])
  await peer.rpc('runtime.stand_in.personal.save', {
    userId,
    settings: { ...targetSettings, roles: [...targetSettings.roles, target] },
  })
  const saved = await local.rpc('runtime.stand_in.personal.save', {
    userId,
    settings: { ...sourceSettings, roles: [...sourceSettings.roles, source] },
  })
  await local.rpc('runtime.stand_in.personal.save', {
    userId,
    delegationRoute: { version: saved.version, roleId: targetRoleId, route },
  })
  return tag
}

export function createQueuedIssueDelegationRevocation() {
  const slotOccupied = Promise.withResolvers()
  const releaseSlot = Promise.withResolvers()
  const receipts = new Map()
  let childModelRequests = 0
  let phase = 'prepare-project'

  return {
    diagnostics() {
      return { phase, receipts: Object.fromEntries(receipts), childModelRequests }
    },

    async intercept(body, response, timeoutMs) {
      if (['prewarm', 'compaction'].includes(codexRequestKind(body))) return false
      const user = modelMessageText(
        Array.isArray(body.input) ? body.input.findLast(message => message.role === 'user') : null
      )
      // A result turn can include the Issue title but belongs to the result handler.
      if (user.startsWith('Wework delegated task result:') || !user.includes(fixture)) return false
      const responseId = `issue-delegation-revocation-${Date.now()}`
      if (user.includes(child)) {
        childModelRequests += 1
        reply(response, responseId, [assistantMessage('The revoked task ran.')])
      } else if (user.includes(blocker)) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.write(createSse([responseCreated(responseId)]))
        response.flushHeaders()
        slotOccupied.resolve()
        await releaseSlot.promise
        if (!response.destroyed)
          response.end(
            createSse([assistantMessage('Slot released.'), responseCompleted(responseId)])
          )
      } else if (requestContainsToolOutput(body, childCall)) {
        receipts.set(childCall, JSON.parse(readMcpToolOutput(body, childCall)))
        reply(response, responseId, [assistantMessage('Both delegation requests were sent.')])
      } else if (requestContainsToolOutput(body, blockerCall)) {
        receipts.set(blockerCall, JSON.parse(readMcpToolOutput(body, blockerCall)))
        const occupied = await waitForSlot(slotOccupied.promise, timeoutMs)
        assert.ok(occupied, 'Target did not start the real blocking model request')
        reply(response, responseId, delegate(body, childCall, child))
      } else {
        reply(response, responseId, delegate(body, blockerCall, blocker))
      }
      return true
    },

    async verify({ local, peer, request, userId, cloudRecordId, cloud, until, timeoutMs }) {
      const { project, createIssue, revoke } = await createRevocableProject(
        request,
        userId,
        cloudRecordId
      )
      const previous = await cloud.runtimeSettings()
      try {
        const tag = await configureRoles({
          local,
          peer,
          request,
          userId,
          projectId: project.id,
          workspace: local.workspace,
        })
        await cloud.updateRuntimeSettings({ max_concurrent_stand_in_tasks: 1 })
        phase = 'start-bound-issue'
        const issue = await createIssue({
          title: fixture,
          assignee_user_id: userId,
          tags: [tag],
        })
        const path = `/v1/loop-items/${issue.id}`
        const binding = await until(
          async () =>
            (await request(`${path}/tasks`)).find(row => row.device_id === local.deviceId),
          row => row?.stand_in_pending === false,
          timeoutMs,
          'The source Issue must bind to the real local Executor'
        )
        phase = 'verify-native-queue'
        const accepted = await until(
          () => receipts.get(childCall),
          Boolean,
          timeoutMs,
          'The source Issue model did not receive the native child delegation receipt'
        )
        assert.equal(accepted.accepted, true)
        assert.equal(accepted.deviceId, peer.deviceId)
        assert.ok(accepted.taskId)
        assert.equal(receipts.get(blockerCall)?.accepted, true)
        assert.equal(receipts.get(blockerCall)?.deviceId, peer.deviceId)
        const blockerId = receipts.get(blockerCall)?.taskId
        assert.notEqual(accepted.taskId, blockerId)
        const readBlocker = async () =>
          (await peer.rpc('runtime.tasks.get', { taskId: blockerId })).task
        const runningBlocker = await readBlocker()
        assert.equal(runningBlocker.running, true, 'The real blocker must occupy the target slot')
        const readBranch = async () => {
          const { items } = await local.rpc('runtime.stand_in.role_task.branches', {
            userId,
            taskId: binding.task_id,
          })
          return items.find(branch => branch.taskId === accepted.taskId)
        }
        // The source receipt reserves the child ID before the target accepts the task.
        const branch = await until(
          readBranch,
          row => {
            assert.notEqual(row?.status, 'failed', `Child dispatch failed: ${row?.errorCode}`)
            return Boolean(row?.taskAddress)
          },
          timeoutMs,
          'The source Runtime must record target acceptance of the queued child'
        )
        assert.equal(branch.taskAddress.taskId, accepted.taskId)
        assert.equal(branch.taskAddress.deviceId, peer.deviceId)
        assert.ok(branch?.root)
        assert.equal(branch.parentTaskId, binding.task_id)
        assert.equal(branch.deviceId, peer.deviceId)

        const readChild = async () =>
          (await peer.rpc('runtime.tasks.get', { taskId: accepted.taskId })).task
        const queued = await readChild()
        assert.equal(queued.status, 'queued')
        assert.equal(queued.running, false)
        assert.ok(queued.queuePosition > 0)
        assert.equal(queued.runtimeHandle.origin.sourceTaskId, binding.task_id)
        assert.deepEqual(queued.runtimeHandle.taskPermissions, permissions)

        const readReceipt = () =>
          peer.rpc('runtime.tasks.commands.get', {
            taskId: accepted.taskId,
            commandId: `${accepted.taskId}:create`,
            userId,
          })
        const beforeReceipt = await readReceipt()
        assert.equal(beforeReceipt.state, 'queued')
        assert.ok(beforeReceipt.commandFingerprint && beforeReceipt.acceptedAt)

        phase = 'revoke-project-execution'
        const before = await request(path)
        assert.equal(before.permissions.execute, true)
        assert.equal(before.assignee_user_id, userId)
        assert.ok(before.human_task_binding?.humanAssignmentId)
        await revoke()
        const after = await request(path)
        assert.equal(after.permissions.execute, false)
        assert.equal(after.assignee_user_id, before.assignee_user_id)
        assert.equal(
          after.human_task_binding?.humanAssignmentId,
          before.human_task_binding.humanAssignmentId
        )
        assert.equal(childModelRequests, 0)

        phase = 'verify-unlaunched-failure'
        releaseSlot.resolve()
        await until(
          readBlocker,
          task => task?.status === 'done',
          timeoutMs,
          'The original running specialist must finish after its model stream is released'
        )
        const rejected = await until(
          readChild,
          task => task?.status === 'failed',
          timeoutMs,
          'The real target must reject the queued child after the slot opens'
        )
        const afterReceipt = await until(
          readReceipt,
          receipt => receipt.state === 'failed',
          timeoutMs,
          'The command journal must settle the queued request as failed'
        )
        assert.equal(rejected.taskId, queued.taskId)
        assert.equal(rejected.threadId ?? null, null)
        const targetErrorCode = rejected.runtimeHandle.startupFailure?.code
        assert.equal(targetErrorCode, 'permission_denied')
        assert.deepEqual(rejected.runtimeHandle.taskPermissions, permissions)
        assert.equal(afterReceipt.commandId, beforeReceipt.commandId)
        assert.equal(afterReceipt.commandFingerprint, beforeReceipt.commandFingerprint)
        assert.equal(afterReceipt.acceptedAt, beforeReceipt.acceptedAt)
        phase = 'verify-source-reconciliation'
        const terminal = await until(
          readBranch,
          row => row?.status === 'failed',
          timeoutMs,
          'The original source must reconcile the same failed attempt'
        )
        assert.equal(terminal.root, branch.root)
        assert.equal(terminal.attempt, branch.attempt)
        // The source role reads the failed Issue in a separate turn after branch reconciliation.
        phase = 'verify-source-report'
        await until(
          () =>
            local.rpc('runtime.tasks.transcript', {
              taskId: `stand-in-chat-${userId}-role-${sourceRoleId}`,
              refresh: true,
              limit: 20,
            }),
          value =>
            value.messages?.some(
              row =>
                row.role === 'assistant' &&
                row.content?.startsWith(`任务 ${binding.task_id}（failed）：`)
            ),
          timeoutMs,
          'The source role must report the failed Issue before it is removed'
        )
        assert.equal(childModelRequests, 0)
        return {
          issueId: issue.id,
          sourceTaskId: binding.task_id,
          blocker: receipts.get(blockerCall),
          humanAssignmentId: before.human_task_binding.humanAssignmentId,
          before: { execute: before.permissions.execute, branch, receipt: beforeReceipt },
          after: { execute: after.permissions.execute, branch: terminal, receipt: afterReceipt },
          targetThreadId: rejected.threadId ?? null,
          targetErrorCode,
          childModelRequests,
        }
      } finally {
        releaseSlot.resolve()
        await cloud.updateRuntimeSettings({
          max_concurrent_stand_in_tasks: previous.max_concurrent_stand_in_tasks,
        })
        const source = await local.rpc('runtime.stand_in.personal.get', { userId })
        if (source.delegationRoutes?.some(route => route.id === targetRoleId))
          await local.rpc('runtime.stand_in.personal.save', {
            userId,
            delegationRoute: { version: source.version, roleId: targetRoleId, route: null },
          })
        await Promise.all([
          removeRole(local.rpc, userId, sourceRoleId),
          removeRole(peer.rpc, userId, targetRoleId),
        ])
        await updateIssueAssistantDefinitions(request, [], [sourceRoleId, targetRoleId])
      }
    },
  }
}

async function removeRole(rpc, userId, roleId) {
  const settings = await rpc('runtime.stand_in.personal.get', { userId })
  if (settings.roles.some(role => role.id === roleId))
    await rpc('runtime.stand_in.personal.save', {
      userId,
      settings: { ...settings, roles: settings.roles.filter(role => role.id !== roleId) },
    })
}

async function waitForSlot(promise, timeoutMs) {
  let timer
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
