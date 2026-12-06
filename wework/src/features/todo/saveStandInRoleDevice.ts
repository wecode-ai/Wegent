import { PersonalAssistantSavePreflightError } from './personalAssistantDeviceSettings'
import type { PersonalStandInSettings, StandInRole } from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'

import { checkTargetConnectionProviders, transferredConnection } from './standInConnectionTransfer'

/** Stage the target before redirecting new intake; old tasks retain their source configuration. */
export async function saveStandInRoleDevice(
  api: StandInExecutorApi,
  input: {
    userId: number
    sourceDevice: string
    source: PersonalStandInSettings
    draft: PersonalStandInSettings
    role: StandInRole
    definitionChange?: Parameters<StandInExecutorApi['personalSave']>[4]
  }
): Promise<StandInRole> {
  const { userId, sourceDevice, source, draft, role } = input
  const targetDevice = role.executionDeviceId
  const previous = source.roles.find(row => row.id === role.id)
  const copying = input.definitionChange?.copyTeam
  const hasDefinitionEdits =
    copying ||
    input.definitionChange?.permissionEdit ||
    input.definitionChange?.settingsChanged ||
    previous?.name !== role.name ||
    previous?.prompt !== role.prompt
  const change =
    previous && input.definitionChange && !hasDefinitionEdits
      ? { ...input.definitionChange, executionDeviceOnly: true }
      : input.definitionChange
  const target = await api.personalGet(userId, targetDevice, { deviceSettingsOnly: true })
  if (target.executionDeviceId === source.executionDeviceId) {
    const [sourceIdentity, targetIdentity] = await Promise.all([
      api.deviceIdentity(sourceDevice),
      api.deviceIdentity(targetDevice),
    ])
    if (sourceIdentity.backendDeviceId === targetIdentity.backendDeviceId) {
      const result = await api.personalSave(
        userId,
        {
          ...draft,
          roles: draft.roles.map(row =>
            row.id === role.id
              ? {
                  ...row,
                  previousExecutionDevices: [
                    ...new Set([...(row.previousExecutionDevices ?? []), sourceDevice]),
                  ],
                }
              : row
          ),
        },
        sourceDevice,
        undefined,
        change
      )
      return result.roles.find(row => row.id === role.id)!
    }
  }
  const migrationSource = role.migrationSource ?? JSON.stringify([sourceDevice, userId, role.id])
  const existing = target.roles.find(row => row.id === role.id)
  const empty =
    existing &&
    !existing.enabled &&
    !existing.name &&
    !existing.prompt &&
    !existing.connections?.length &&
    existing.version === 0
  if (existing && !empty && existing.migrationSource !== migrationSource) {
    throw Object.assign(
      new Error('The target already contains a different role with this identity'),
      {
        code: 'stand_in_role_device_conflict',
      }
    )
  }
  const latestSource = await api.personalGet(
    userId,
    sourceDevice,
    previous?.teamRef && previous.teamRef === role.teamRef
      ? { exportTeamRoleId: role.id }
      : { deviceSettingsOnly: true }
  )
  if (
    latestSource.version !== source.version ||
    latestSource.cloudDefinitionRevision !== source.cloudDefinitionRevision
  ) {
    throw Object.assign(new Error('The source assistant changed before the move'), {
      code: 'version_conflict',
    })
  }
  const carriedTeam = latestSource.portableTeam
  const transferred: StandInRole = {
    ...role,
    migrationSource,
    previousExecutionDevices: [
      ...new Set(previous ? [...(previous.previousExecutionDevices ?? []), sourceDevice] : []),
    ].filter(device => device !== targetDevice),
  }
  delete transferred.taskPermissions
  delete transferred.protectedOpenCodeModel
  if (copying && !carriedTeam) {
    throw Object.assign(new Error('The source Executor cannot export the referenced Team'), {
      code: 'stand_in_team_import_unsupported',
    })
  }
  // Import already creates this assistant's own Team on the destination.
  const portableTeam =
    copying && carriedTeam
      ? {
          ...carriedTeam,
          name: role.name,
          ...((input.definitionChange?.copyTeamPrompt ?? previous?.prompt !== role.prompt)
            ? { system_prompt: role.prompt }
            : {}),
        }
      : carriedTeam
  if (portableTeam) {
    if (previous?.teamRef?.startsWith('LA-') && typeof portableTeam.system_prompt === 'string')
      transferred.prompt = portableTeam.system_prompt
    transferred.teamRef = null
  }
  await checkTargetConnectionProviders(api, targetDevice, role.connections)
  const staged = await api.personalSave(
    userId,
    {
      ...target,
      roles: [
        ...target.roles.filter(row => row.id !== role.id),
        { ...transferred, enabled: false },
      ],
    },
    targetDevice,
    role.id,
    undefined,
    portableTeam
  )
  // Webhook subscriptions are addressed to one Executor. Transfer ownership only
  // after redirecting the source, using the generation checked by the cloud.
  const connections = staged.roles
    .find(row => row.id === role.id)
    ?.connections?.map(transferredConnection)
  let redirected: PersonalStandInSettings | undefined
  try {
    redirected = previous
      ? await api.personalSave(
          userId,
          {
            ...source,
            roles: source.roles.map(row =>
              row.id === role.id
                ? { ...previous, executionDeviceId: targetDevice, migrationSource }
                : row
            ),
          },
          sourceDevice
        )
      : await api.saveDelegationRoute(userId, sourceDevice, source.version, role.id, {
          id: role.id,
          name: role.name,
          prompt: role.prompt,
          enabled: role.enabled,
          executionDeviceId: targetDevice,
        })
    // Activate through the owner settings save after the source redirect has committed.
    const result = await api.personalSave(
      userId,
      {
        ...staged,
        cloudDefinitionRevision: source.cloudDefinitionRevision,
        roles: staged.roles.map(row =>
          row.id === role.id
            ? {
                ...row,
                enabled: role.enabled,
                connections,
                ...(!previous || change?.permissionEdit
                  ? { taskPermissions: role.taskPermissions }
                  : {}),
              }
            : row
        ),
      },
      targetDevice,
      undefined,
      copying && change ? { ...change, copyTeam: undefined, copyTeamPrompt: undefined } : change
    )
    return result.roles.find(row => row.id === role.id)!
  } catch (cause) {
    if (redirected) {
      try {
        if (!(cause instanceof PersonalAssistantSavePreflightError)) {
          const observed = await api.personalGet(userId, targetDevice, { deviceSettingsOnly: true })
          if (
            connections?.some(connection => connection.pendingTakeover) ||
            observed.roles.some(row => row.id === role.id && row.enabled)
          ) {
            // An activation can commit before its response is lost. Never restore two receivers.
            throw new Error('Target activation is not known to have failed', { cause })
          }
        }
        // Use the committed version so compensation cannot overwrite another edit.
        if (previous) {
          const latest = await api.personalGet(userId, sourceDevice)
          await api.personalSave(
            userId,
            {
              ...latest,
              version: redirected.version,
              roles: latest.roles.map(row => (row.id === role.id ? previous : row)),
            },
            sourceDevice
          )
        } else {
          const priorRoute = source.delegationRoutes?.find(row => row.id === role.id)
          await api.saveDelegationRoute(
            userId,
            sourceDevice,
            redirected.version,
            role.id,
            priorRoute ?? null
          )
        }
      } catch (recoveryError) {
        throw Object.assign(
          new Error('Refresh the target role to reconcile the device change', {
            cause: new AggregateError([cause, recoveryError], 'Role device change recovery failed'),
          }),
          { code: 'stand_in_role_device_incomplete' }
        )
      }
    }
    throw cause
  }
}
