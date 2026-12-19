import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CLOUD_DEVICE_ID, REMOTE_DOCKER_DEVICE_ID } from './shared.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  delegatedTaskResultEvents,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'

const requestText = '请三个部署环境的值班助理分别核对本机排班。'
const workers = ['同云设备', '桌面本机', '另一云端设备'].map((name, i) => ({
  id: 'shift-' + i,
  name,
  brief: '请核对' + name + '的排班编号。',
  result: name + '的排班编号是 S' + i + '。',
}))

export function createCloudTeamMemberStory() {
  const receipts = new Map()
  return {
    model(body, latest) {
      for (const worker of workers) {
        if (
          latest.includes('A specialist task on another device has finished.') &&
          latest.includes(worker.result)
        ) {
          assert.ok(latest.includes(receipts.get(worker.id)))
          return [assistantMessage(worker.result)]
        }
        if (latest.includes(worker.brief)) return [assistantMessage(worker.result)]
      }
      if (
        latest.includes('Wework delegated task result:') &&
        [...receipts.values()].some(id => latest.includes(id))
      ) {
        return delegatedTaskResultEvents(body, { includeExecutionMetadata: false })
      }
      if (!latest.includes(requestText)) return null
      for (const worker of workers) {
        if (!requestContainsToolOutput(body, worker.id)) {
          return mcpToolRequestEvents(body, {
            toolName: 'delegate_role_task',
            directToolName: 'mcp__wework_stand_in__delegate_role_task',
            argumentsValue: {
              roleId: worker.id,
              requestId: worker.id,
              title: worker.name,
              message: worker.brief,
            },
            toolCallId: worker.id,
            searchCallId: worker.id + '-search',
          }).events
        }
        const { taskId } = JSON.parse(readMcpToolOutput(body, worker.id))
        assert.ok(taskId, 'The selected device must accept ' + worker.name)
        receipts.set(worker.id, taskId)
      }
      return [assistantMessage('已向三个设备派发排班核对任务。')]
    },
    async verify({ localRpc, remoteRpc, localDevice, userId, timeoutMs }) {
      const localIdentity = await localRpc('runtime.stand_in.device_identity', {})
      assert.ok(localIdentity.backendDeviceId)
      const devices = [CLOUD_DEVICE_ID, localDevice, REMOTE_DOCKER_DEVICE_ID]
      const rpc = (device, method, params) =>
        device === localDevice ? localRpc(method, params) : remoteRpc(method, params, device)
      const team = {
        id: randomUUID(),
        name: '跨设备值班团队',
        leadId: '@primary',
        members: { '@primary': '' },
        memberRoutes: {},
      }
      for (const [i, worker] of workers.entries()) {
        const device = devices[i]
        team.members[worker.id] = worker.name
        if (device !== CLOUD_DEVICE_ID)
          team.memberRoutes[worker.id] = {
            executionDeviceId: device === localDevice ? localIdentity.backendDeviceId : device,
            name: worker.name,
          }
        const settings = await rpc(device, 'runtime.stand_in.personal.get', { userId })
        const catalog = await rpc(device, 'runtime.runner.catalog', {})
        const selected = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
        assert.ok(selected, 'Expected configured Codex model on ' + device)
        const model = { runtime: 'codex', provider: selected.provider, model_id: selected.model_id }
        const role = {
          ...standInRoleFixture(device, worker.id),
          name: worker.name,
          enabled: true,
          model,
        }
        await rpc(device, 'runtime.stand_in.personal.save', {
          userId,
          settings: {
            ...settings,
            ...(device === CLOUD_DEVICE_ID
              ? {
                  primary: {
                    prompt: '',
                    preferences: '',
                    ...settings.primary,
                    enabled: true,
                    model,
                  },
                }
              : {}),
            roles: [...settings.roles, role],
          },
        })
      }
      const source = await remoteRpc('runtime.stand_in.personal.get', { userId }, CLOUD_DEVICE_ID)
      // Both devices host the same role ID. The team's chosen locator must win.
      const shadow = { ...source.roles.find(role => role.id === workers[0].id), id: workers[1].id }
      await remoteRpc(
        'runtime.stand_in.personal.save',
        {
          userId,
          settings: {
            ...source,
            roles: [...source.roles, shadow],
            teams: [...(source.teams ?? []), team],
          },
        },
        CLOUD_DEVICE_ID
      )
      await remoteRpc(
        'runtime.stand_in.conversation',
        { userId, message: requestText, options: { conversationScope: 'team:' + team.id } },
        CLOUD_DEVICE_ID
      )
      const parent = 'stand-in-team-chat-' + userId + '-' + team.id + '-@primary'
      await storyUntil(
        () =>
          remoteRpc('runtime.tasks.transcript', { taskId: parent, refresh: true }, CLOUD_DEVICE_ID),
        transcript =>
          workers.every(worker =>
            transcript.messages?.some(
              row => row.role === 'assistant' && row.content.includes(worker.result)
            )
          ),
        timeoutMs,
        'The cloud team conversation must receive all three execution results'
      )
      for (const [i, worker] of workers.entries()) {
        const evidence = await rpc(devices[i], 'runtime.tasks.transcript', {
          taskId: receipts.get(worker.id),
          refresh: true,
        })
        assert.ok(
          evidence.messages.some(row => row.role === 'assistant' && row.content === worker.result),
          worker.name
        )
      }
    },
  }
}
