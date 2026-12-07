import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readMcpInteractions } from './mcp-elicitation-evidence.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import { sendStandInNotificationFollowUp } from './stand-in-flows.mjs'
import { standInTaskFollowup } from './stand-in-task-followup.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const ISSUE_POLICY_REQUEST = 'ISSUE_CLOUD_POLICY：请在刚才发现的云设备上创建一个新任务。'
const ISSUE_POLICY_DENIED = '事项渠道已禁用跨设备任务。'
const ISSUE_POLICY_CALL = 'issue-cloud-policy-create'

function issueChannelPolicyEvents(body, latest) {
  if (!latest.includes(ISSUE_POLICY_REQUEST)) return null
  if (!requestContainsToolOutput(body, ISSUE_POLICY_CALL)) {
    return mcpToolRequestEvents(body, {
      toolName: 'create_task',
      directToolName: 'mcp__wework_stand_in__create_task',
      argumentsValue: {
        requestId: ISSUE_POLICY_CALL,
        title: ISSUE_POLICY_REQUEST,
        message: 'This task must never run on the cloud device.',
        execution: { deviceId: CLOUD_DEVICE_ID },
      },
      toolCallId: ISSUE_POLICY_CALL,
      searchCallId: ISSUE_POLICY_CALL + '-search',
    }).events
  }
  assert.match(
    readMcpToolOutput(body, ISSUE_POLICY_CALL),
    /Issue channel does not allow cross-device tasks/
  )
  return [assistantMessage(ISSUE_POLICY_DENIED)]
}

export function createStandInIssueCloudFollowup() {
  const execution = standInTaskFollowup({
    name: 'issue-cloud',
    deviceId: () => CLOUD_DEVICE_ID,
    discoverCloudDevice: true,
    first: 'ISSUE_CLOUD_PWD：请找在线云设备，新建任务执行 pwd 并把目录回报给本事项。',
    next: 'ISSUE_CLOUD_LS：请在原云端任务的相同目录中继续执行 ls。',
    matchDelivery: (latest, taskId) =>
      latest.includes('An assistant task on the selected device has finished.') &&
      latest.includes(taskId),
    verifyReceipt: receipt => assert.ok(receipt.conversationId),
    verifyDelivery: (latest, result) => assert.ok(latest.includes(result)),
  })
  return {
    model: (body, latest) =>
      execution.model(body, latest) ?? issueChannelPolicyEvents(body, latest),
    async verify(
      { issueId, taskId, deviceId },
      {
        userId,
        projectId,
        bindings,
        control,
        cloudRpc,
        localRpc,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        request,
        resultDir,
        until,
      }
    ) {
      const readTask = async () => (await localRpc('runtime.tasks.get', { taskId })).task
      const original = await readTask()
      assert.ok(original.threadId, 'The assigned Issue must already have a native thread')
      const { standInId: roleId, deviceId: runtimeDeviceId } = original.runtimeHandle.origin
      assert.ok(runtimeDeviceId, 'The Issue origin must identify the Runtime device')
      const targetDefaults = await request('/v1/personal-assistant?roleId=%40primary')
      const permissions = {
        permissionMode:
          targetDefaults.taskPermissions?.permissionMode === 'workspace-write'
            ? 'read-only'
            : 'workspace-write',
      }
      const saved = await localRpc('runtime.tasks.permissions.set', {
        userId,
        taskId,
        taskPermissions: permissions,
      })
      assert.deepEqual(saved.taskPermissions, permissions)
      const commentPath = `/v1/cloud-projects/${projectId}/loop-items/${issueId}/activity-comments`
      const openIssueTask = async () => {
        await control.command('openWeworkScheme', 'body', {
          value: `wework://tasks/${encodeURIComponent(deviceId)}/${encodeURIComponent(taskId)}`,
        })
        await waitForWorkbenchDebugState(
          control,
          snapshot => {
            const current = currentRuntimeTaskFromDebugSnapshot(snapshot)
            return current?.taskId === taskId && current.deviceId === runtimeDeviceId
          },
          'The Issue link did not select its bound Runtime task',
          uiTimeoutMs
        )
      }
      await openIssueTask()
      const approvals = new Map()
      const approvalKey = item => JSON.stringify([item.interactionScope, item.requestId])
      const issueConversation = {
        send: message =>
          sendStandInNotificationFollowUp(
            control,
            '[data-workspace-tab-content][aria-hidden="false"]',
            message
          ),
        async waitForReply(marker) {
          await until(
            async () => {
              const pending = (await readMcpInteractions(control, taskId)).find(
                item => item.interactionStatus === 'pending' && !approvals.has(approvalKey(item))
              )
              if (pending) {
                assert.equal(pending.serverName, 'wework_stand_in')
                assert.ok(
                  ['list_task_execution_options', 'create_task', 'continue_task'].includes(
                    pending.toolName
                  )
                )
                const reply = await localRpc('runtime.tasks.send', {
                  taskId,
                  requestUserInputResponse: {
                    requestId: pending.requestId,
                    interactionScope: pending.interactionScope,
                    answers: { __mcp_approval: { answers: ['Allow'] } },
                  },
                })
                assert.equal(reply.success, true, JSON.stringify(reply))
                approvals.set(approvalKey(pending), pending.toolName)
              }
              return request(commentPath)
            },
            comments => comments.some(comment => comment.body?.includes(marker)),
            modelResponseTimeoutMs,
            `The cloud task result ${marker} must return to its original Issue`
          )
        },
      }
      const evidence = await execution.verify({
        ...issueConversation,
        userId,
        issueTaskId: taskId,
        sourceRpc: localRpc,
        rpc: cloudRpc,
        modelResponseTimeoutMs,
        expectedTaskPermissions: permissions,
      })
      const readBranches = async () =>
        (await localRpc('runtime.stand_in.role_task.branches', { userId, taskId })).items
          .map(branch => branch.taskId)
          .sort()
      const previousBranches = await readBranches()
      const primary = roleId === '@primary'
      const readRole = async () => {
        const settings = await localRpc('runtime.stand_in.personal.get', { userId })
        return primary ? settings.primary : settings.roles.find(role => role.id === roleId)
      }
      const saveCrossDevicePolicy = async enabled => {
        await control.command('navigate', 'body', {
          value: `/stand-in?${new URLSearchParams({
            deviceId: runtimeDeviceId,
            profileId: roleId,
            settingsRequest: crypto.randomUUID(),
          })}`,
        })
        const executionSettings = primary
          ? 'stand-in-primary-execution-toggle'
          : 'stand-in-advanced-open'
        await control.command('clickWhenEnabled', `[data-testid="${executionSettings}"]`)
        const toggle = '[data-testid="stand-in-issue-cross-device"]'
        await control.command('waitFor', toggle, { visible: true })
        assert.equal(
          await control.command('getAttribute', toggle, { value: 'aria-checked' }),
          String(!enabled)
        )
        await control.command('clickWhenEnabled', toggle)
        const save = primary ? 'stand-in-primary-save' : 'stand-in-save'
        await control.command('clickWhenEnabled', `[data-testid="${save}"]`)
        await until(
          readRole,
          role => role?.channelTaskPolicy?.issue?.crossDevice === enabled,
          modelResponseTimeoutMs,
          'The assistant must persist the Issue cross-device switch'
        )
        const close = primary
          ? '[data-testid="stand-in-primary-profile-close"]'
          : '[data-testid="stand-in-close"]'
        await control.command('waitFor', `${close}:disabled`, { visible: false })
        await control.command('clickIfPresent', close)
        await control.command('waitFor', close, { visible: false })
        await openIssueTask()
      }
      let checkpointError
      try {
        await saveCrossDevicePolicy(false)
        await issueConversation.send(ISSUE_POLICY_REQUEST)
        await issueConversation.waitForReply(ISSUE_POLICY_DENIED)
        assert.deepEqual(await readBranches(), previousBranches)
      } catch (error) {
        checkpointError = error
        throw error
      } finally {
        try {
          if ((await readRole())?.channelTaskPolicy?.issue?.crossDevice === false) {
            await saveCrossDevicePolicy(true)
          }
        } catch (restoreError) {
          if (checkpointError) {
            throw new AggregateError(
              [checkpointError, restoreError],
              'The Issue policy check failed and restoring the policy also failed',
              { cause: checkpointError }
            )
          }
          throw restoreError
        }
      }
      assert.equal((await readTask()).threadId, original.threadId)
      assert.deepEqual(
        (await bindings({ id: issueId })).map(row => [row.device_id, row.task_id]),
        [[deviceId, taskId]]
      )
      await writeFile(
        join(resultDir, 'stand-in-issue-cloud-followup-evidence.json'),
        JSON.stringify(
          {
            issueId,
            sourceTaskId: taskId,
            ...evidence,
            channelDenied: true,
            nativeApprovals: [...approvals.values()],
          },
          null,
          2
        )
      )
    },
  }
}
