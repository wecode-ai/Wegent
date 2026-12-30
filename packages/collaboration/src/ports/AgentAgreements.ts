// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export type AgreementPolicy = {
  version: number
  automatic: number
  device: string | null
  model: string | null
  device_name: string | null
  model_name: string | null
}
export type Agreement = {
  id: string
  team: number
  agent: string
  project: string
  project_name: string
  requester: string
  status: 'pending' | 'joined' | 'rejected'
  unread: number
  device: string | null
  model: string | null
}
export type AgreementList = 'inbox' | 'joined' | 'project' | 'team'
export type AgreementAction = { team: number } & (
  | { action: 'accept' | 'reject' | 'withdraw' | 'read'; id: string }
  | { action: 'leave'; binding: string; project: string }
  | { action: 'invite'; project: string; version: number; device: boolean; model: boolean }
  | {
      action: 'policy'
      automatic: boolean
      version: number
      device: string | null
      model: string | null
    }
)
export interface AgentAgreements {
  count(): Promise<{ count: number }>
  policy(team: number, project?: string): Promise<AgreementPolicy>
  list(
    view: AgreementList,
    team?: number,
    project?: string,
    before?: string
  ): Promise<{ items: Agreement[]; next?: string }>
  change(body: AgreementAction): Promise<{ status?: string }>
}
