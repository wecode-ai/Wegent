import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import { captureQueuedTeamRestart } from './queued-team-restart.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { fetchJson } from './shared.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const taskPermissions = { permissionMode: 'workspace-write', commandApproval: 'manual' }
const result = 'The queued Team specialist verified the release after desktop restart.'
const deliveryMarker = 'A specialist task on another device has finished.'

export async function queueTeamRestart({
  model,
  cloud,
  source: { rpc: source, modelTarget: sourceModel },
  target: { rpc: target, modelTarget: targetModel },
  userId,
  timeoutMs,
}) {
  const sourceIdentity = await source('runtime.stand_in.device_identity', {})
  const targetIdentity = await target('runtime.stand_in.device_identity', {})
  const sourceDeviceId = sourceIdentity.backendDeviceId
  const deviceId = targetIdentity.backendDeviceId
  assert.ok(sourceDeviceId)
  assert.ok(deviceId)
  assert.notEqual(deviceId, sourceDeviceId)
  const roleId = `team-restart-${targetModel}-specialist`
  const teamId = randomUUID()
  const account = (method = 'GET', payload, query = '') =>
    fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant${query}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      body: payload && JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
  const { assistant } = await account()
  const definition = {
    roleId,
    name: 'Team restart specialist',
    prompt: '',
    executionDeviceId: deviceId,
    taskPermissions,
  }
  if (assistant) {
    const definitions = assistant.definitions.map(item => ({
      roleId: item.roleId,
      name: item.team?.metadata.displayName ?? item.bot.metadata.displayName ?? '',
      prompt: item.ghost.spec.systemPrompt,
      executionDeviceId: item.bot.spec?.execution_policy?.environment_id,
      taskPermissions: item.taskPermissions,
      settings: item.settings,
    }))
    await account('PATCH', {
      revision: assistant.revision,
      desired: { definitions: [...definitions, definition] },
    })
  } else {
    await account('POST', {
      definitions: [
        {
          roleId: '@primary',
          name: 'Team coordinator',
          prompt: '',
          executionDeviceId: sourceDeviceId,
        },
        definition,
      ],
    })
  }
  const grant = await account('GET', undefined, `?roleId=${encodeURIComponent(roleId)}`)
  assert.deepEqual(grant.taskPermissions, taskPermissions)

  async function defaultModel(rpc) {
    const catalog = await rpc('runtime.runner.catalog', {})
    const selection = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
    assert.ok(selection, 'Team restart requires the native Codex model')
    return { runtime: 'codex', provider: selection.provider, model_id: selection.model_id }
  }

  const targetSettings = await target('runtime.stand_in.personal.get', { userId })
  const role = {
    ...standInRoleFixture(targetIdentity.deviceId, roleId),
    name: definition.name,
    enabled: true,
    model: await defaultModel(target),
  }
  await target('runtime.stand_in.personal.save', {
    userId,
    settings: { ...targetSettings, roles: [...targetSettings.roles, role] },
  })
  await source('runtime.stand_in.onboarding.complete', {
    userId,
    weeklyReview: false,
    language: 'en-US',
  })
  const coordinator = await source('runtime.stand_in.personal.get', { userId })
  const routed = await source('runtime.stand_in.personal.save', {
    userId,
    delegationRoute: {
      roleId,
      version: coordinator.version,
      route: { ...role, executionDeviceId: deviceId },
    },
  })
  const team = {
    id: teamId,
    name: 'Team desktop restart',
    leadId: '@primary',
    members: { '@primary': '', [roleId]: definition.name },
    memberRoutes: { [roleId]: { executionDeviceId: deviceId, name: definition.name } },
  }
  await source('runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...routed,
      primary: {
        prompt: '',
        preferences: '',
        ...routed.primary,
        enabled: true,
        model: await defaultModel(source),
      },
      teams: [...(routed.teams ?? []), team],
    },
  })

  const previous = await target('runtime.settings.get', {})
  await target('runtime.settings.update', { maxConcurrentStandInTasks: 1 })
  const blockerBrief = 'WEWORK_TEAM_RESTART_HOLD_TARGET_SLOT'
  const queuedBrief = 'WEWORK_TEAM_RESTART_QUEUED_CHILD'
  const blocker = model.plan(
    blockerBrief,
    [{ hold: true }, { hold: true, text: 'Team slot released.' }],
    targetModel
  )
  const child = model.plan(queuedBrief, [{ hold: true, text: result }], targetModel)
  const taskIds = new Map()
  let deliveries = 0
  const parentTaskId = `stand-in-team-chat-${userId}-${teamId}-@primary`
  const releaseAfterRestart = () => {
    blocker.rounds[1].release()
    child.rounds[0].release()
  }
  const restore = async () => {
    blocker.rounds[0].release()
    releaseAfterRestart()
    await target('runtime.settings.update', {
      maxConcurrentStandInTasks: previous.maxConcurrentStandInTasks,
    })
  }

  try {
    for (const [index, brief] of [blockerBrief, queuedBrief].entries()) {
      const prompt = `WEWORK_TEAM_RESTART_COORDINATOR_${index}`
      const callId = `wework-team-restart-${index}`
      model.plan(
        prompt,
        body => {
          if (requestContainsToolOutput(body, callId)) {
            const receipt = JSON.parse(readMcpToolOutput(body, callId))
            assert.equal(receipt.accepted, true)
            assert.equal(receipt.deviceId, deviceId)
            assert.ok(receipt.taskId)
            taskIds.set(index, receipt.taskId)
            return [assistantMessage('The Team specialist accepted the assignment.')]
          }
          return mcpToolRequestEvents(body, {
            toolName: 'delegate_role_task',
            directToolName: 'mcp__wework_stand_in__delegate_role_task',
            argumentsValue: { roleId, requestId: callId, title: brief, message: brief },
            toolCallId: callId,
            searchCallId: `${callId}-search`,
          }).events
        },
        sourceModel
      )
      await source('runtime.stand_in.conversation', {
        userId,
        message: prompt,
        options: { conversationScope: `team:${teamId}` },
      })
      await storyUntil(
        () => taskIds.get(index),
        Boolean,
        timeoutMs,
        `Team assignment ${index} did not reach the original coordinator`
      )
      if (index === 0) {
        await storyUntil(
          () => blocker.count,
          count => count === 1,
          timeoutMs,
          'The Team blocker did not occupy the target slot'
        )
      }
    }
    const queuedId = taskIds.get(1)
    model.plan(
      deliveryMarker,
      body => {
        const latest = JSON.stringify(body.input?.filter(item => item.role === 'user').at(-1))
        assert.ok(latest.includes(deliveryMarker))
        if (latest.includes(queuedId)) {
          assert.ok(latest.includes(result))
          deliveries += 1
          return [assistantMessage(result)]
        }
        assert.ok(latest.includes(taskIds.get(0)), 'Unexpected Team completion identity')
        return [assistantMessage('The Team blocker has finished.')]
      },
      sourceModel
    )
    const queued = await captureQueuedTeamRestart({
      targetRpc: target,
      deviceId,
      queuedId,
      parentTaskId,
      readTeamBranches: () =>
        source('runtime.stand_in.role_task.branches', { userId, taskId: parentTaskId }),
      taskPermissions,
      executions: () => child.count,
      deliveries: () => deliveries,
      timeoutMs,
      userId,
    })
    return {
      afterStop() {
        queued.afterStop()
        blocker.rounds[0].release()
      },
      releaseAfterRestart,
      restore,
      verify: queued.verify,
    }
  } catch (error) {
    await restore()
    throw error
  }
}
