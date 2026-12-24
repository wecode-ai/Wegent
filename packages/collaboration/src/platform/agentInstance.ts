// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { RunnerModelIdentity } from '../agent-form/runnerRouting'
import type { PersonalIssueTransport } from './personalIssuesApi'

export interface AgentInstance {
  instance_id: string | null
  namespace: string
  owner_id: string
  can_manage: boolean
}

export function createAgentInstances(client: PersonalIssueTransport) {
  const path = (team: number) => '/v1/collaboration-agents/' + team + '/instance'
  return {
    get(team: number) {
      return client.get<AgentInstance>(path(team), { cache: 'no-store' })
    },
    set(team: number, instance: AgentInstance, enabled: boolean) {
      return client.patch<AgentInstance>(path(team), {
        instance_id: instance.instance_id,
        enabled,
      })
    },
  }
}

export type AgentInstances = ReturnType<typeof createAgentInstances>

export interface AgentRun {
  run_id: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  output?: string
  instance_id?: string | null
  previous_run_id?: string | null
  previous_receipt_id?: string | null
}

interface RunResources {
  message: string
  device_grant_id?: string
  model_grant_id?: string
  device_id?: string
  model?: NonNullable<RunnerModelIdentity['cloud_model']>
}

export type AgentRunInput = RunResources &
  ({ instance_id: string; request_id: string } | { instance_id?: never; request_id?: never })

function agentRunsPath(issue: string, team: number) {
  return `/v1/personal-issues/${encodeURIComponent(issue)}/agents/${team}/runs`
}

export function createIssueAgentRuns(client: Pick<PersonalIssueTransport, 'get' | 'post'>) {
  return {
    startIssueAgentRun(issue: string, team: number, input: AgentRunInput) {
      return client.post<AgentRun>(agentRunsPath(issue, team), input)
    },
    latestIssueAgentRun(issue: string, team: number, signal: AbortSignal) {
      return client.get<AgentRun | null>(agentRunsPath(issue, team) + '?history=true', {
        cache: 'no-store',
        signal,
      })
    },
    getIssueAgentRun(issue: string, team: number, run: string, signal?: AbortSignal) {
      const path = agentRunsPath(issue, team) + '/' + encodeURIComponent(run)
      return client.get<AgentRun>(path + '?history=true', {
        cache: 'no-store',
        signal,
      })
    },
  }
}

export function terminalAgentRun(run: AgentRun) {
  return ['completed', 'failed', 'cancelled'].includes(run.status)
}

export function observeAgentRun(
  api: ReturnType<typeof createIssueAgentRuns>,
  issue: string,
  team: number
) {
  // Recover the latest receipt once, then follow only that execution until it settles.
  let active: string | undefined
  const receipt = createAsyncResource(
    issue + ':' + team,
    signal =>
      active
        ? api.getIssueAgentRun(issue, team, active, signal)
        : api.latestIssueAgentRun(issue, team, signal),
    {
      refreshOnSubscribe: true,
      refreshIntervalMs: 2000,
      refreshIntervalMode: 'after-settle',
      refreshEnabled: () => Boolean(active),
      failure: () => {
        active = undefined
      },
      success: next => {
        active = next && !terminalAgentRun(next) ? next.run_id : undefined
      },
    }
  )
  return {
    ...receipt,
    follow(run: AgentRun) {
      active = terminalAgentRun(run) ? undefined : run.run_id
      receipt.update(() => run)
    },
  }
}
