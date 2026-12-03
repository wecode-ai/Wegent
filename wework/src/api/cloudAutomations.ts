// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { HttpClient } from '@/api/http'
import { parseRuntimeRemoteProjectStateId } from '@/lib/runtime-project-identity'
import type { RuntimeTaskAddress, RuntimeTaskCreateRequest } from '@/types/api'
import type { Automation, AutomationMutation, AutomationRun } from '@/types/automation'

const path = '/v1/wework-automations'

interface CloudDefinition {
  name: string
  description: string
  prompt: string
  schedule: Automation['schedule']
  timezone: string
  enabled: boolean
  notificationPolicy: Automation['notificationPolicy']
  execution: {
    mode: Automation['conversationMode']
    taskId?: string
    target: {
      deviceId: string
      workspacePath?: string | null
      projectId?: number | null
      deviceWorkspaceId?: number | null
      runtimeProjectKey?: string | null
      initialGoal?: boolean
      model?: {
        name: string
        modelType: NonNullable<RuntimeTaskCreateRequest['modelType']>
        namespace?: string | null
        resourceUserId?: number | null
        provider?: string | null
        reasoningEffort?: string | null
        speed?: string | null
      } | null
    }
  }
}

interface CloudArrangement {
  id: string
  version: number
  definition: CloudDefinition
  bindingStatus: NonNullable<Automation['bindingStatus']>
  createdAt: string
  updatedAt: string
  nextRunAt: string | null
  lastRunAt: string | null
  legacyId: string | null
  legacyDeviceId: string | null
}

interface CloudPage<T> {
  items: T[]
  nextCursor: number | null
}

function definition(data: AutomationMutation): CloudDefinition {
  const request = data.taskRequest
  const deviceId = request.deviceId?.trim()
  if (!deviceId) throw new Error('Automation target device is required')
  const targetAddress = data.continuationPayload?.address as RuntimeTaskAddress | undefined
  const runtimeProject = request.runtimeProjectKey
    ? parseRuntimeRemoteProjectStateId(request.runtimeProjectKey)
    : null
  const options = request.modelOptions
  const owner = Number(options?.weworkCloudModelResourceUserId)
  return {
    name: data.name,
    description: data.description ?? '',
    prompt: data.prompt,
    enabled: data.enabled,
    schedule: data.schedule,
    timezone: data.timezone,
    notificationPolicy: data.notificationPolicy,
    execution: {
      mode: data.conversationMode,
      ...(targetAddress && data.conversationMode === 'continue_thread'
        ? { taskId: targetAddress.taskId }
        : {}),
      target: {
        deviceId,
        workspacePath: request.workspacePath,
        projectId: request.projectId,
        deviceWorkspaceId: request.projectId == null ? undefined : request.deviceWorkspaceId,
        runtimeProjectKey:
          runtimeProject?.hostId === deviceId
            ? runtimeProject.projectKey
            : request.runtimeProjectKey,
        initialGoal: Boolean(request.initialGoal || data.continuationPayload?.initialGoal),
        model: request.modelId
          ? {
              name: request.modelId,
              modelType: request.modelType ?? 'runtime',
              namespace: options?.weworkCloudModelNamespace,
              resourceUserId: Number.isSafeInteger(owner) ? owner : undefined,
              provider: options?.runnerModelProvider,
              reasoningEffort: options?.reasoning_effort ?? options?.reasoning,
              speed: options?.speed ?? options?.service_tier,
            }
          : null,
      },
    },
  }
}

function toAutomation(row: CloudArrangement): Automation {
  const { execution, ...fields } = row.definition
  const { target } = execution
  const { model } = target
  const taskRequest: RuntimeTaskCreateRequest = {
    schemaVersion: 2,
    deviceId: target.deviceId,
    runtime: 'codex',
    title: fields.name,
    message: fields.prompt,
    workspacePath: target.workspacePath ?? undefined,
    projectId: target.projectId ?? undefined,
    deviceWorkspaceId: target.deviceWorkspaceId ?? undefined,
    runtimeProjectKey: target.runtimeProjectKey ?? undefined,
    ...(target.initialGoal ? { initialGoal: { objective: fields.prompt } } : {}),
    ...(model
      ? {
          modelId: model.name,
          modelType: model.modelType,
          modelOptions: {
            ...(model.namespace ? { weworkCloudModelNamespace: model.namespace } : {}),
            ...(model.resourceUserId != null
              ? { weworkCloudModelResourceUserId: String(model.resourceUserId) }
              : {}),
            ...(model.provider ? { runnerModelProvider: model.provider } : {}),
            ...(model.reasoningEffort ? { reasoning_effort: model.reasoningEffort } : {}),
            ...(model.speed ? { speed: model.speed } : {}),
          },
        }
      : {}),
  }
  return {
    ...fields,
    id: row.id,
    version: row.version,
    source: 'cloud',
    bindingStatus: row.bindingStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    legacyId: row.legacyId ?? undefined,
    legacyDeviceId: row.legacyDeviceId ?? undefined,
    conversationMode: execution.mode,
    taskRequest,
    continuationPayload: execution.taskId
      ? { address: { taskId: execution.taskId, deviceId: target.deviceId } }
      : null,
  }
}

export function createCloudAutomations(client: HttpClient) {
  const itemPath = (id: string) => `${path}/${encodeURIComponent(id)}`
  const adapt = (response: { automation: CloudArrangement }) => ({
    automation: toAutomation(response.automation),
  })

  return {
    async list() {
      const items: Automation[] = []
      let after = 0
      const signal = AbortSignal.timeout(15_000)
      while (true) {
        const page = await client.get<CloudPage<CloudArrangement>>(`${path}?after=${after}`, {
          signal,
        })
        items.push(...page.items.map(toAutomation))
        if (page.nextCursor == null) return items
        after = page.nextCursor
      }
    },
    get: (id: string) => client.get<{ automation: CloudArrangement }>(itemPath(id)).then(adapt),
    create: (data: AutomationMutation) =>
      client.post<{ automation: CloudArrangement }>(path, definition(data)).then(adapt),
    update: (id: string, version: number, data: AutomationMutation, rebind: boolean) => {
      const body = { version, definition: definition(data) }
      const response = rebind
        ? client.post<{ automation: CloudArrangement }>(`${itemPath(id)}/rebind`, body)
        : client.put<{ automation: CloudArrangement }>(itemPath(id), body)
      return response.then(adapt)
    },
    toggle: (id: string, version: number, enabled: boolean) =>
      client
        .post<{ automation: CloudArrangement }>(`${itemPath(id)}/toggle`, { version, enabled })
        .then(adapt),
    delete: (id: string, version: number) =>
      client.delete<{ deleted: boolean }>(`${itemPath(id)}?version=${version}`),
    run: (id: string) =>
      client.post<{ run: AutomationRun }>(`${itemPath(id)}/runs`, {
        requestId: crypto.randomUUID(),
      }),
    runs: (id: string) => client.get<CloudPage<AutomationRun>>(`${itemPath(id)}/runs`),
    migrate: (deviceId: string) =>
      client.post<{ imported: number }>(
        `${path}/devices/${encodeURIComponent(deviceId)}/migrate`,
        {}
      ),
  }
}
