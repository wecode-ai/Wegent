import {
  newStandInRole,
  type StandInRole,
  type StandInSourceConnection,
} from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'
import { describe, expect, it, vi } from 'vitest'
import { standInProfile } from './personalStandInSettings.testFixtures'
import { PersonalAssistantSavePreflightError } from './personalAssistantDeviceSettings'
import { saveStandInRoleDevice } from './saveStandInRoleDevice'
import {
  ASSISTANT_MARKET_VIEW,
  hasConnectionDraft,
  planRoleSave,
  rebaseConnectionDraft,
} from './standInConnectionSettingsModel'

const connection: StandInSourceConnection = {
  providerId: '@wegent/dsh-connection-git/github',
  profile: 'account',
  kind: 'repository',
  id: 'repo',
  name: 'owner/repo',
  subscriptionId: 'subscription',
  generation: 'generation',
  boundary: { partition: 'source', sequence: 20 },
  policy: { automatic: true, askBeforeAct: true },
}

function fixture(status: string, options: { staleSource?: boolean; editedName?: string } = {}) {
  const role = {
    ...newStandInRole('source', 'role'),
    enabled: true,
    connections: [connection],
    taskPermissions: { permissionMode: 'workspace-write', commandApproval: 'ai' } as const,
  }
  const source = standInProfile('source', [role])
  const target = standInProfile('target', [])
  const save = vi.fn<StandInExecutorApi['personalSave']>(async (_user, profile) => profile)
  const api = {
    personalGet: async (_user: number, device: string) =>
      device === 'target'
        ? target
        : {
            ...source,
            version: options.staleSource ? source.version + 1 : source.version,
          },
    personalSave: save,
    connectionProviders: async () => ({
      items: [{ id: connection.providerId, availability: { status } }],
    }),
  } as unknown as StandInExecutorApi
  const move = () =>
    saveStandInRoleDevice(api, {
      userId: 7,
      sourceDevice: 'source',
      source,
      draft: source,
      definitionChange: { kind: 'update', roleId: role.id },
      role: {
        ...role,
        ...(options.editedName !== undefined && { name: options.editedName }),
        executionDeviceId: 'target',
        taskPermissions: { permissionMode: 'full-access' },
      },
    })
  return { move, save }
}

it('saves watches on the current assistant and keeps the pending move and unrelated edits', () => {
  const saved: StandInRole = {
    ...newStandInRole('source', 'role'),
    name: 'Saved',
    connections: [connection],
  }
  const watch = {
    providerId: ASSISTANT_MARKET_VIEW,
    profile: 'fixture',
    kind: 'watch',
    id: 'watch-1',
    name: 'Watch',
    policy: { automatic: true, askBeforeAct: true },
  }
  const paused = { ...connection, paused: true }
  const draft: StandInRole = {
    ...saved,
    name: 'Draft',
    executionDeviceId: 'target',
    connections: [paused, watch],
  }
  const submission = planRoleSave(saved, draft, ASSISTANT_MARKET_VIEW, true)
  expect(submission.kind).toBe('scope')
  expect(submission.role).toEqual({ ...saved, enabled: true, connections: [connection, watch] })
  const accepted = { ...submission.role, version: 2 }
  const remaining = rebaseConnectionDraft(draft, saved, accepted, ASSISTANT_MARKET_VIEW)
  expect(remaining).toEqual({ ...draft, enabled: true, version: 2, connections: [watch, paused] })
  expect(hasConnectionDraft(remaining, accepted, ASSISTANT_MARKET_VIEW)).toBe(false)
  expect(planRoleSave(accepted, remaining, null, true)).toEqual({ kind: 'move', role: remaining })
  expect(planRoleSave(accepted, remaining, connection.providerId, true).kind).toBe('move')
})

describe('moving a role with a bound webhook', () => {
  it('rejects a stale source before staging any destination settings', async () => {
    const { move, save } = fixture('ready', { staleSource: true })
    await expect(move()).rejects.toMatchObject({ code: 'version_conflict' })
    expect(save).not.toHaveBeenCalled()
  })

  it('preserves explicit definition edits during activation on the destination', async () => {
    const { move, save } = fixture('ready', { editedName: 'Edited role' })
    await expect(move()).resolves.toMatchObject({ name: 'Edited role' })
    expect(save.mock.calls.at(-1)?.[4]).toEqual({ kind: 'update', roleId: 'role' })
  })

  it('claims the subscription generation after redirecting intake and drops the source cursor', async () => {
    const { move, save } = fixture('ready')
    const moved = await move()
    expect(save.mock.calls.map(call => call[2])).toEqual(['target', 'source', 'target'])
    expect(save.mock.calls[0][1].roles[0].connections?.[0].pendingTakeover).toBeUndefined()
    expect(moved.connections?.[0]).toMatchObject({
      subscriptionId: 'subscription',
      generation: 'generation',
      pendingTakeover: true,
      resumePending: true,
      policy: connection.policy,
    })
    expect(moved.connections?.[0].boundary).toBeUndefined()
    expect(save.mock.calls[0][1].roles[0].taskPermissions).toBeUndefined()
    expect(save.mock.calls[2][3]).toBeUndefined()
    expect(save.mock.calls[2][1].roles[0].taskPermissions).toBeUndefined()
    expect(save.mock.calls[2][4]).toEqual({
      kind: 'update',
      roleId: 'role',
      executionDeviceOnly: true,
    })
  })

  it('restores source intake after a webhook activation fails before writing', async () => {
    const { move, save } = fixture('ready')
    save.mockImplementationOnce(async (_user, profile) => profile)
    save.mockImplementationOnce(async (_user, profile) => profile)
    save.mockRejectedValueOnce(new PersonalAssistantSavePreflightError('Target read failed'))
    await expect(move()).rejects.toThrow('Target read failed')
    expect(save.mock.calls.map(call => call[2])).toEqual(['target', 'source', 'target', 'source'])
    expect(save.mock.calls.at(-1)?.[1].roles[0]).toMatchObject({
      enabled: true,
      executionDeviceId: 'source',
      connections: [connection],
    })
  })

  it('keeps the source receiver when the destination requires authorization', async () => {
    const { move, save } = fixture('auth_required')
    await expect(move()).rejects.toMatchObject({ code: 'stand_in_target_connection_unavailable' })
    expect(save).not.toHaveBeenCalled()
  })
})
