// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, type APIRequestContext, type Page } from '@playwright/test'
import type { ApiClient } from './api-client'
import type { ArtifactDevice } from './artifact-device-fixture'
import {
  configureIssueDispatchModelScenario,
  confirmDispatchRunner,
  createDispatchIssue,
  type IssueDispatchProjectFixture,
} from './issue-dispatch-test-support'
import { visitModelObjects } from './model-tool-discovery'
import { apiData } from './project-mention-test-support'
import {
  configureHeldStreamResponse,
  configureToolScenario,
  getScenarioModelBodies,
  modelRequestText,
  releaseHeldStreamResponse,
  waitForHeldStreamResponse,
  type ToolScenarioStep,
} from './provider-native-test-support'

interface Handoff {
  page: Page
  request: APIRequestContext
  owner: ApiClient
  member: ApiClient
  fixture: IssueDispatchProjectFixture
  group: string
  agentId: string
  second: ArtifactDevice
  primaryId: number
  primaryRoute: string
  modelName: string
  userId: number
}

interface Delivery {
  id: string
  status: string
  source_task_snapshot: { taskId: string; deviceId: string; userId: number }
  assets: Array<{ id: string }>
}

interface Execution {
  loopItemId: string
  runtimeTaskId: string
  runtimeDeviceId: string
  executorType: string
  status: string
}

function call(name: string, args: Record<string, unknown>): ToolScenarioStep {
  return { toolCalls: [{ toolName: 'wework_space__' + name, arguments: args }] }
}

function dispatch(agentId: string, task: string) {
  return call('submit_workflow_plan', {
    plan: {
      round_id: randomUUID(),
      summary: task,
      items: [
        {
          assignment_id: randomUUID(),
          title: task,
          instructions: task,
          assignee_type: 'agent',
          assignee_id: agentId,
        },
      ],
    },
  })
}

// Read the draft ID from the native MCP result, including Code Mode's text
// envelope. A draft is intentionally absent from the published delivery list.
function draftId(body: Record<string, unknown>, title: string): string {
  const ids = new Set<string>()
  visitModelObjects(body, record => {
    if (record.title === title && record.status === 'draft' && typeof record.id === 'string')
      ids.add(record.id)
  })
  expect([...ids], 'Expected one shared delivery draft for ' + title).toHaveLength(1)
  return [...ids][0]
}

// Hold only the model response. All tool calls, credentials, routes and
// object storage are owned by the real executors and the backend.
async function pauseScenario(
  request: APIRequestContext,
  cleanup: Array<() => Promise<void>>,
  match: string,
  steps: ToolScenarioStep[]
) {
  const key = randomUUID()
  cleanup.push(await configureHeldStreamResponse(request, key, 'Model checkpoint'))
  cleanup.push(
    await configureIssueDispatchModelScenario(request, match, [...steps, { waitForRelease: key }])
  )
  return {
    async wait() {
      await waitForHeldStreamResponse(request, key, 30_000, match)
      const body = (await getScenarioModelBodies(request, match)).at(-1)
      if (!body) throw new Error('Missing model request for ' + match)
      return body
    },
    async resume(next: ToolScenarioStep[]) {
      await configureToolScenario(request, match, next)
      await releaseHeldStreamResponse(request, key)
    },
  }
}

export async function exerciseSharedDeliveries(input: Handoff) {
  const {
    page,
    request,
    owner,
    member,
    fixture,
    group,
    agentId,
    second,
    primaryId,
    primaryRoute,
    modelName,
    userId,
  } = input
  const suffix = randomUUID().slice(0, 12)
  const title = 'Audit warehouse delivery ' + suffix
  const publish = 'Publish ' + suffix
  const amend = 'Amend ' + suffix
  const notes = 'Signed warehouse report ' + suffix
  const bytes = 'Receipt contents ' + randomUUID() + '\n'
  const filename = 'warehouse-' + suffix + '.txt'
  const destination = '/tmp/downloaded-' + filename
  const source = join(dirname(second.workbenchHome), filename)
  await writeFile(source, bytes, { flag: 'wx' })
  await page.goto(fixture.projectPath)
  const issueId = await createDispatchIssue(page, fixture.projectPath, title)
  const issue = '/api/v1/loop-items/' + issueId
  const project = '/api/v1/cloud-projects/' + fixture.projectId
  const { id: authorId } = await apiData(owner.get<{ id: number }>('/api/users/me'))
  expect(authorId).not.toBe(userId)
  const list = async () =>
    (await apiData(owner.get<{ items: Delivery[] }>(issue + '/deliveries'))).items
  const executions = async () => {
    const { items } = await apiData(
      owner.get<{ items: Execution[] }>(project + '/executions?include_terminal=true')
    )
    return items.filter(row => row.loopItemId === issueId)
  }
  const cleanup: Array<() => Promise<void>> = []
  const pause = (match: string, steps: ToolScenarioStep[]) =>
    pauseScenario(request, cleanup, match, steps)
  try {
    const manager = await pause(title, [
      dispatch(agentId, publish),
      { responseContent: 'Waiting for the report.' },
    ])
    const writer = await pause(publish, [
      call('create_delivery', { title: publish, markdown: notes }),
    ])
    const amendment = await pause(amend, [
      call('create_delivery', { title: amend, markdown: 'Unpublished amendment' }),
    ])
    await page.getByTestId('cloud-todo-detail-assignee').click()
    await page.getByTestId('cloud-todo-detail-assignee-option-group:' + group).click()
    await confirmDispatchRunner(page, String(primaryId), modelName)

    const id = draftId(await writer.wait(), publish)
    const detail = (client: ApiClient, key: string) =>
      apiData(client.get<Delivery>('/api/v1/deliveries/' + key))
    const draft = await detail(owner, id)
    expect(draft).toMatchObject({
      id,
      status: 'draft',
      loop_item_id: issueId,
      created_by_user_id: authorId,
      source_task_snapshot: { userId, deviceId: second.targetId },
    })
    expect(await list()).toEqual([])
    await writer.resume([
      call('upload_delivery_asset', {
        delivery_id: id,
        file_path: source,
        relative_path: filename,
        display_name: filename,
        content_type: 'text/plain',
      }),
      call('finalize_delivery', { delivery_id: id, fulfillments: [] }),
      { responseContent: 'Report published.' },
    ])
    await manager.wait()
    const published = await detail(member, id)
    expect(published).toMatchObject({
      status: 'delivered',
      markdown: notes,
      delivered_at: expect.any(String),
      source_task_snapshot: draft.source_task_snapshot,
      assets: [
        {
          relative_path: filename,
          size_bytes: Buffer.byteLength(bytes),
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    })
    expect(await list()).toMatchObject([{ id, status: 'delivered' }])
    const rows = await executions()
    expect(rows.find(row => row.runtimeTaskId === draft.source_task_snapshot.taskId)).toMatchObject(
      { runtimeDeviceId: second.targetId, status: 'completed' }
    )
    expect(rows.find(row => row.executorType === 'collaboration_group_dispatch')).toMatchObject({
      runtimeDeviceId: primaryRoute,
    })
    // Authorize only the original issue and asset. No content or input file
    // path is supplied to the reader on the other machine.
    await second.setRemoteTaskAccess(false)
    await manager.resume([
      call('read_delivery', { delivery_id: id }),
      call('download_delivery_asset', {
        delivery_id: id,
        asset_id: published.assets[0].id,
        output_path: destination,
      }),
      {
        toolCalls: [
          {
            toolName: 'exec_command',
            arguments: { cmd: 'cat ' + destination + ' && rm ' + destination },
          },
        ],
      },
      dispatch(agentId, amend),
      { responseContent: 'Waiting for the correction.' },
    ])
    const pendingId = draftId(await amendment.wait(), amend)
    const readback = modelRequestText(await getScenarioModelBodies(request, title))
    expect(readback.includes(notes), 'The manager must read the delivery notes').toBe(true)
    expect(
      readback.includes(bytes.trim()),
      'The manager must read the bytes downloaded on the other device'
    ).toBe(true)
    const pending = await detail(owner, pendingId)
    expect(pending).toMatchObject({
      status: 'draft',
      created_by_user_id: authorId,
      source_task_snapshot: { userId, deviceId: second.targetId },
    })
    expect(pendingId).not.toBe(id)
    const current = () =>
      executions().then(items =>
        items.find(row => row.runtimeTaskId === pending.source_task_snapshot.taskId)
      )
    expect(await current()).toMatchObject({
      runtimeDeviceId: second.targetId,
      status: expect.stringMatching(/^(claimed|running)$/),
    })
    // With remote stop disabled the very same live executor can still make
    // its next MCP call. The server must independently refuse publication.
    expect(
      (await owner.delete('/api/v1/workspaces/' + fixture.workspaceId + '/members/' + userId))
        .status
    ).toBe(204)
    expect((await current())?.status).toBe('cancel_requested')
    await amendment.resume([
      call('finalize_delivery', { delivery_id: pendingId, fulfillments: [] }),
      { responseContent: 'Publication denied.' },
    ])
    await expect
      .poll(
        async () => {
          const result = modelRequestText(await getScenarioModelBodies(request, amend))
          return (
            result.includes('Backend request failed (409 Conflict)') &&
            result.includes('Source Task is not linked to this TODO')
          )
        },
        {
          timeout: 15000,
          message:
            'The original execution must receive a backend denial when finalizing after revocation',
        }
      )
      .toBe(true)
    expect((await detail(owner, pendingId)).status).toBe('draft')
    expect(await list()).toMatchObject([{ id, status: 'delivered' }])
    expect((await member.get('/api/v1/deliveries/' + id)).status).toBe(404)
  } finally {
    for (const clear of cleanup.reverse()) await clear()
  }
}
