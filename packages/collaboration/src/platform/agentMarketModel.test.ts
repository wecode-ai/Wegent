// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, it } from 'vitest'
import { mapCollaborationOwnedAgentDto } from '../dto-mappers/workspaceDtoMappers'
import { agentMarketMessages, buildAgentMarket, marketPermissions } from './agentMarketModel'

const personal = mapCollaborationOwnedAgentDto({
  name: 'Reviewer',
  team_id: 12,
  owner_type: 'user',
  owner_id: 7,
  status: 'unchecked',
  shared: false,
  workspace_ids: [42],
})

it('keeps project invitations scoped to workspace grants when a foreign Agent lacks a shared flag', () => {
  const foreign = { ...personal, owner_id: '8', can_edit: true, workspaceIds: ['granted'] }
  const catalog = buildAgentMarket([foreign], [], agentMarketMessages.en, 7)
  const filter = { query: '', device: false, model: false }
  const [shared] = catalog.filter('shared', filter, '').items

  expect(catalog.filter('mine', filter, '').items).toHaveLength(0)
  expect(shared.agent).toMatchObject({ shared: true, workspaceIds: ['granted'] })
  expect(shared.permissions).not.toHaveProperty('bind')
  expect(shared.permissions).toMatchObject({
    invite: true,
    delegate: false,
    manage: false,
    remove: false,
  })
})

it('keeps use and maintenance separate from owner and project privileges', () => {
  const shared = mapCollaborationOwnedAgentDto({
    owner_id: 8,
    team_id: 12,
    status: 'unchecked',
    shared: true,
    can_delegate: true,
  })
  expect(marketPermissions(shared, 7)).toMatchObject({ delegate: true, manage: false })
  expect(marketPermissions({ ...shared, canMaintain: true }, 7)).not.toHaveProperty('bind')
  expect(marketPermissions({ ...shared, canMaintain: true }, 7)).toMatchObject({
    delegate: true,
    manage: true,
    assistantSource: undefined,
    remove: false,
    invite: false,
  })
})

it('restricts independent delegation to selectable personal cloud Teams without a grant', () => {
  const local = {
    ...personal,
    location: 'local' as const,
    project_binding_input: { team_ref: 'local' },
  }
  expect(personal).toMatchObject({ shared: false, workspaceIds: ['42'] })
  expect(marketPermissions(personal, 7).delegate).toBe(true)
  expect(marketPermissions({ ...personal, team_id: 0 }, 7).delegate).toBe(false)
  expect(marketPermissions({ ...personal, shared: true }, 7).delegate).toBe(false)
  expect(marketPermissions({ ...personal, status: 'unavailable' }, 7).delegate).toBe(false)
  expect(marketPermissions(local, 7)).toMatchObject({ delegate: false, invite: true })
  expect(marketPermissions(local, 7).assistantSource).toEqual({ id: local.id, local: true })
  expect(marketPermissions(personal, 7).assistantSource).toEqual({ id: '12', local: false })
})

it('ranks the full discovery category before previewing, preserving ties and management order', () => {
  const agents = [0, 2, 2, 1, 5].map((count, index) =>
    mapCollaborationOwnedAgentDto({
      team_id: index + 1,
      owner_id: 7,
      owner_type: 'user',
      category: 'other',
      completed_tasks_30d: count,
    })
  )
  const local = {
    ...personal,
    id: 'local',
    location: 'local' as const,
    completedTasks30d: 99,
  }
  const catalog = buildAgentMarket([...agents, local], [], agentMarketMessages.en, 7)
  expect(catalog.sections[0].items.map(item => item.agent.team_id)).toEqual([5, 2, 3, 4, 1])
  const mine = catalog.filter('mine', { query: '', device: false, model: false }, '')
  expect(mine.items.map(item => item.agent.team_id)).toEqual([1, 2, 3, 4, 5, 12])
})
