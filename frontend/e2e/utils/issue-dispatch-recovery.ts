// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, type APIRequestContext, type Page, type TestInfo } from '@playwright/test'
import { createApiClient, type ApiClient } from './api-client'
import { startArtifactDevice, type ArtifactDevice } from './artifact-device-fixture'
import { exerciseSharedDeliveries } from './issue-dispatch-deliveries'
import {
  configureIssueDispatchModelScenario,
  confirmDispatchRunner,
  createCollaborationGroup,
  createProjectAgent,
  createProjectFixture,
  type IssueDispatchMockModel,
} from './issue-dispatch-test-support'
import { apiData } from './project-mention-test-support'
import {
  configureHeldStreamResponse,
  getScenarioModelBodies,
  modelRequestText,
  waitForHeldStreamResponse,
} from './provider-native-test-support'

interface Issue {
  version: number
  status: string
  coordination?: { canResume?: boolean; dispatchId: string }
}

interface Execution {
  id: number
  loopItemId: string
  agentId: string
  executorType: string
  runtimeDeviceId: string
  status: string
}

async function shareDevice(
  owner: ApiClient,
  member: ApiClient,
  workspace: string,
  project: string,
  device: ArtifactDevice
) {
  const data = { device_id: device.recordId }
  await apiData(member.post(workspace + '/execution-environments', data))
  await apiData(owner.post(project + '/execution-environments', data))
  const { version } = await apiData(owner.get<{ version: number }>(project))
  await apiData(owner.post(project + '/execution-environment/initialize', { ...data, version }))
}

async function bindMember(owner: ApiClient, project: string, id: string, deviceId: number) {
  const path = project + '/chat-agents'
  const agents = await apiData(owner.get<Array<{ id: string; version: number }>>(path))
  const member = agents.find(agent => agent.id === id)
  if (!member) throw new Error('Missing project member agent')
  await apiData(
    owner.patch(path + '/' + id, {
      version: member.version,
      execution_policy: { mode: 'fixed', environment_id: String(deviceId) },
      model_policy: { mode: 'user_select' },
    })
  )
}

export async function exerciseDispatchRecovery(
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
  model: IssueDispatchMockModel,
  primaryId: number,
  primaryRoute: string
) {
  const suffix = crypto.randomUUID().slice(0, 12)
  const title = 'Reconcile shipment ' + suffix
  const task = 'Inspect ' + suffix
  const assignment = 'receipt-' + suffix
  const proof = 'SIGNED_RECEIPT_' + suffix
  const fixture = await createProjectFixture(page, suffix, title)
  const owner = createApiClient(request, undefined, model.token)
  const member = createApiClient(request)
  const workspace = '/api/v1/workspaces/' + fixture.workspaceId
  const project = '/api/v1/cloud-projects/' + fixture.projectId
  const issue = '/api/v1/loop-items/' + fixture.issueId
  const read = () => apiData(owner.get<Issue>(issue))
  const executions = async () => {
    const { items } = await apiData(
      owner.get<{ items: Execution[] }>(project + '/executions?include_terminal=true')
    )
    return items.filter(row => row.loopItemId === fixture.issueId)
  }
  const password = 'Delivery-' + suffix
  const user = await apiData(
    owner.post<{ id: number; user_name: string }>('/api/admin/users', {
      user_name: 'dispatch-' + suffix,
      password,
      role: 'user',
    })
  )
  const cleanup: Array<() => Promise<void>> = []
  try {
    const { access_token: token } = await apiData(member.login(user.user_name, password, 1))
    await apiData(owner.post(workspace + '/members', { user_id: user.id, role: 'Developer' }))
    const second = await startArtifactDevice(request, token, 'Codex', testInfo)
    cleanup.push(second.close)
    expect(second.targetId).not.toBe(primaryRoute)
    await shareDevice(owner, member, workspace, project, second)
    const manager = await createProjectAgent(page, 'Logistics supervisor ' + suffix)
    const agent = await createProjectAgent(page, 'Warehouse inspector ' + suffix)
    await bindMember(owner, project, agent.id, primaryId)
    const group = await createCollaborationGroup(page, fixture.projectId, 'Logistics ' + suffix, {
      agents: [manager, agent],
      humanId: '',
      leader: { id: manager.id, type: 'agent' },
    })
    cleanup.push(
      await configureIssueDispatchModelScenario(request, title, [
        {
          toolCalls: [
            {
              toolName: 'wework_space__submit_workflow_plan',
              arguments: {
                plan: {
                  round_id: 'collect-' + suffix,
                  summary: 'Get the signed receipt from the warehouse.',
                  items: [
                    {
                      assignment_id: assignment,
                      title: task,
                      instructions: task + '. Return the receipt.',
                      assignee_type: 'agent',
                      assignee_id: agent.id,
                    },
                  ],
                },
              },
            },
          ],
        },
        { responseContent: 'Waiting for the warehouse.' },
        { responseContent: 'Reviewing the signed receipt.' },
        {
          toolCalls: [
            {
              toolName: 'wework_space__update_issue_status',
              arguments: {
                status: 'in_review',
                reason: 'The warehouse inspection is complete.',
                comment: 'Receipt checked.',
              },
            },
          ],
        },
        { responseContent: 'Ready for review.' },
      ])
    )
    cleanup.push(
      await configureIssueDispatchModelScenario(request, task, [{ responseContent: proof }])
    )
    // Only the model is held. The receipt is absent from both initial prompts,
    // so the gate opens only after delivery from the inspector to the manager.
    cleanup.push(await configureHeldStreamResponse(request, proof, 'Reviewing the signed receipt.'))
    await page.goto(fixture.projectPath + '/issues/' + fixture.issueId)
    await page.getByTestId('cloud-todo-detail-assignee').click()
    const assigned = page.waitForResponse(
      response =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname === issue &&
        response.request().postDataJSON()?.runner_selection?.model
    )
    await page.getByTestId('cloud-todo-detail-assignee-option-group:' + group).click()
    await confirmDispatchRunner(page, String(second.recordId), model.modelName)
    const initial = await assigned
    expect(initial.status(), await initial.text()).toBe(200)
    const selection = initial.request().postDataJSON().runner_selection
    await waitForHeldStreamResponse(request, proof)
    const before = await executions()
    expect(before).toHaveLength(2)
    const leader = before.find(row => row.executorType === 'collaboration_group_dispatch')
    // Planning turns run on the child conversation. The parent stays claimed
    // after start acknowledgement until a decision or a confirmed stop.
    expect(leader).toMatchObject({
      runtimeDeviceId: second.targetId,
      runtimeTaskId: 'codex-queue-' + leader!.id,
      status: 'claimed',
      observedState: 'accepted',
      startRequestedAt: expect.any(String),
    })
    expect(modelRequestText(await getScenarioModelBodies(request, title))).toContain(proof)
    const delivery = before.find(row => row.agentId === agent.id)
    expect(delivery).toMatchObject({ runtimeDeviceId: primaryRoute, status: 'completed' })
    const checkpoint = await read()
    expect(checkpoint.coordination?.canResume).toBe(true)
    const resume = {
      version: checkpoint.version,
      assignee_group_id: group,
      runner_selection: selection,
      resume_dispatch_id: checkpoint.coordination!.dispatchId,
    }
    // Sharing the device does not grant remote task control. The manager is
    // still working, so the Issue and its checkpoint must remain intact.
    expect((await owner.patch(issue, resume)).status, 'Remote stop lacks local consent').toBe(423)
    const blocked = await executions()
    expect(blocked).toHaveLength(2)
    expect(blocked.find(row => row.id === leader!.id)?.status).toBe('cancel_requested')
    expect(await read()).toMatchObject({
      version: checkpoint.version,
      coordination: { canResume: true, dispatchId: resume.resume_dispatch_id },
    })
    await second.setRemoteTaskAccess(true)
    const result = await owner.patch<Issue>(issue, resume)
    expect(result.status, 'Resume after the held manager confirms termination').toBe(200)
    expect((await executions()).find(row => row.id === leader!.id)?.status).toBe('cancelled')
    expect(
      (await owner.patch(issue, resume)).status,
      'A replay must not create another manager'
    ).toBe(409)
    await expect
      .poll(async () => (await read()).status, {
        timeout: 45_000,
        message: 'The replacement manager should submit the Issue for review',
      })
      .toBe('in_review')
    await expect
      .poll(
        async () =>
          (await executions()).filter(
            row => row.executorType === 'collaboration_group_dispatch' && row.status === 'completed'
          ).length,
        { timeout: 20_000, message: 'Exactly one replacement manager should finish' }
      )
      .toBe(1)
    const after = await executions()
    expect(after).toHaveLength(3)
    expect(after.filter(row => row.agentId === agent.id)).toMatchObject([
      { id: delivery!.id, runtimeDeviceId: primaryRoute, status: 'completed' },
    ])
    expect(after.find(row => row.id !== leader!.id && row.id !== delivery!.id)).toMatchObject({
      executorType: 'collaboration_group_dispatch',
      runtimeDeviceId: second.targetId,
      status: 'completed',
    })
    const prompts = await getScenarioModelBodies(request, title)
    // Providers can discover deferred tools in separate requests.
    const resumed = prompts.findIndex(body =>
      modelRequestText([body]).includes('previousAssignments')
    )
    expect(resumed).toBeGreaterThan(0)
    expect(modelRequestText(prompts.slice(0, resumed))).toContain(proof)
    expect(modelRequestText([prompts[resumed]])).toContain(assignment)
    expect(modelRequestText([prompts[resumed]])).not.toContain(proof)

    const environments = async () => {
      const list = await apiData(
        owner.get<{ items: Array<{ device_id: number }> }>(project + '/execution-environments')
      )
      return list.items.map(item => item.device_id)
    }
    expect(await environments()).toContain(second.recordId)
    expect((await member.get(issue)).status).toBe(200)
    // Reverse the routes for formal delivery. The member now publishes from
    // the other account's device and the original device reads the attachment.
    await bindMember(owner, project, agent.id, second.recordId)
    await exerciseSharedDeliveries({
      page,
      request,
      owner,
      member,
      fixture,
      group,
      agentId: agent.id,
      second,
      primaryId,
      primaryRoute,
      modelName: model.modelName,
      userId: user.id,
    })
    expect((await member.get(issue)).status).toBe(404)
    expect((await member.patch(issue, { ...resume, version: (await read()).version })).status).toBe(
      404
    )
    expect(await environments()).toEqual([primaryId])
    expect(
      (await owner.post(project + '/execution-environments', { device_id: second.recordId })).status
    ).toBe(403)
    expect(await executions()).toHaveLength(3)
  } finally {
    try {
      for (const clear of cleanup.reverse()) await clear()
    } finally {
      try {
        for (const path of [project, workspace]) {
          const { version } = await apiData(owner.get<{ version: number }>(path))
          expect((await owner.delete(path + '?version=' + version)).status).toBe(204)
        }
      } finally {
        expect((await owner.delete('/api/admin/users/' + user.id)).status).toBe(204)
      }
    }
  }
}
