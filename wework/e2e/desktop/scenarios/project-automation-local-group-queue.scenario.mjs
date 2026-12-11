import assert from 'node:assert/strict'

import { requestJson, waitForValue } from '../modules/collaboration-cloud-story-checks.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

export function createDesktopScenario({ modelResponseTimeoutMs }) {
  let cloud
  let environment
  const modelRequests = []
  const name = `Local group automation queue ${process.pid}`
  const instruction = `Review the local group automation ${process.pid} and report evidence.`
  const description = `Keep the original Issue requirements ${process.pid}.`
  const groupInstructions = `Coordinate the group using persisted tasks ${process.pid}.`
  const request = (path, body) =>
    requestJson(cloud.backendUrl, cloud.authToken, path, {
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })

  return {
    requiresCloudEnvironment: true,
    backendEnv: { WEGENT_RS_JOB_ALLOWLIST: ',' },
    async prepareCloud(value) {
      cloud = value
      await request('/api/admin/setup-complete', {})
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(message, response, url) {
      if (message.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(message)
      if (JSON.stringify(body).includes(name)) modelRequests.push(body)
      const id = `local-group-automation-${Date.now()}`
      const reply = assistantMessage('The local group manager received the Issue.')
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), reply, responseCompleted(id, [reply.item])]))
      return true
    },
    async verify(control) {
      await control.command('ensureLocalModelCatalogReady', 'body', {
        timeoutMs: modelResponseTimeoutMs,
      })
      const device = await environment.waitForConnectedAppDevice()
      const workspace = await request('/api/v1/workspaces', { name })
      const project = await request('/api/v1/cloud-projects', {
        name,
        workspace_id: workspace.id,
        task_provider: 'local',
      })
      for (const path of [
        `/api/v1/workspaces/${workspace.id}/execution-environments`,
        `/api/v1/cloud-projects/${project.id}/execution-environments`,
      ]) {
        await request(path, { device_id: device.id })
      }
      const catalog = await request(
        `/api/v1/resources/execution-environments?project_id=${project.id}`
      )
      const runner = catalog.find(candidate => candidate.id === String(device.id))
      assert.ok(runner, 'The connected App must be available to the project')
      const model = runner.models.find(candidate => candidate.runtime === 'codex')
      assert.ok(model, 'The connected App must report a Codex model')
      const agent = await request(`/api/v1/cloud-projects/${project.id}/chat-agents`, {
        name,
        runtime: 'codex',
        systemPrompt: `Coordinate the Issue ${name}.`,
        executionMode: 'auto',
        executionPolicy: { mode: 'fixed', environment_id: String(device.id) },
        modelPolicy: {
          mode: 'fixed',
          model: { runtime: model.runtime, provider: model.provider, model_id: model.model_id },
        },
        workspaceBinding: { type: 'standalone' },
        workspacePolicy: 'project',
        plugins: [],
      })
      const group = await request(`/api/v1/cloud-projects/${project.id}/collaboration-groups`, {
        name,
        instructions: groupInstructions,
        leader: { kind: 'agent', id: agent.id, name: agent.name },
        members: [{ kind: 'agent', id: agent.id, name: agent.name }],
      })
      await request(`/api/v1/cloud-projects/${project.id}/automations`, {
        name,
        prompt: instruction,
        trigger_type: 'event',
        event_type: 'task.created',
        event_config: { executionTarget: 'existing_issue' },
        target_kind: 'collaboration_group',
        target_id: String(group.id),
      })
      const issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        title: name,
        description,
      })
      const execution = await waitForValue(
        () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
        value => value.items.find(item => item.loopItemId === issue.id),
        'Automation did not create the group execution',
        modelResponseTimeoutMs
      )
      assert.ok(execution)
      await waitForValue(
        () => modelRequests.length,
        count => count === 1,
        `The local App did not claim the automatic group execution for Issue ${issue.id}`,
        modelResponseTimeoutMs
      )
      const input = JSON.stringify(modelRequests[0])
      for (const expected of [instruction, description, groupInstructions]) {
        assert.ok(input.includes(expected), `The manager request lost ${expected}`)
      }
      assert.equal(input.split(instruction).length - 1, 1, 'Automation instructions were duplicated')
      const claimed = await waitForValue(
        () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
        value =>
          value.items.find(
            item =>
              item.loopItemId === issue.id &&
              item.runtimeDeviceId === device.execution_target_id &&
              item.status !== 'queued'
          ),
        `The group execution was not claimed by the selected App for Issue ${issue.id}`,
        modelResponseTimeoutMs
      )
      assert.equal(claimed.executorType, 'collaboration_group_dispatch')
    },
  }
}
