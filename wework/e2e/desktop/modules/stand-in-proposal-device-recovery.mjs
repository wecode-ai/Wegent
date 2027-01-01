import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { until } from './plugin-regression-fixture.mjs'
import { readProfile } from './stand-in-cloud-storage.mjs'
import {
  configureAssistantModel,
  openStandInDetails,
  openStandInSettings,
} from './stand-in-profile-navigation.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

function stripDeviceSpecificRoleFields(role) {
  const next = { ...role }
  delete next.model
  delete next.modelOptions
  delete next.workspace
  delete next.taskPermissions
  return next
}

function projectPortableFields(target, settings, isPrimary = false) {
  if (!settings) return target
  return {
    ...target,
    enabled: settings.enabled ?? false,
    preferences: settings.preferences ?? (isPrimary ? '' : undefined),
    goalMode: settings.goalMode,
    channelTaskPolicy: settings.channelTaskPolicy,
    ...(target.collaboration
      ? { collaboration: { ...target.collaboration, policy: settings.collaborationPolicy } }
      : {}),
    calendar: settings.calendarPolicy ? { policy: settings.calendarPolicy } : undefined,
  }
}

function projectSnapshotWithCloud(profile, account) {
  const byId = new Map((account?.definitions ?? []).map(entry => [entry.roleId, entry]))
  const primaryDef = byId.get('@primary')
  return {
    ...profile,
    cloudDefinitionRevision: account?.revision,
    ...(profile.primary && primaryDef
      ? {
          primary: projectPortableFields(
            {
              ...profile.primary,
              prompt: primaryDef.ghost?.spec?.systemPrompt ?? profile.primary.prompt,
            },
            primaryDef.settings,
            true
          ),
        }
      : {}),
    roles: profile.roles.map(role => {
      const def = byId.get(role.id)
      if (!def) return role
      return projectPortableFields(
        {
          ...role,
          name: def.team?.metadata?.displayName || def.bot?.metadata?.displayName || role.name,
          prompt: def.ghost?.spec?.systemPrompt ?? role.prompt,
          executionDeviceId:
            def.bot?.spec?.execution_policy?.environment_id || role.executionDeviceId,
        },
        def.settings
      )
    }),
  }
}

async function persistTransferRecovery({ rpc, control, userId, proposalId, recovery }) {
  const leaseId = randomUUID()
  await rpc(control, 'runtime.stand_in.proposal.resolve', {
    userId,
    proposalId,
    accept: true,
    transferAction: 'claim',
    leaseId,
  })
  await rpc(control, 'runtime.stand_in.proposal.resolve', {
    userId,
    proposalId,
    accept: true,
    transferAction: 'checkpoint',
    leaseId,
    recovery,
  })
  await rpc(control, 'runtime.stand_in.proposal.resolve', {
    userId,
    proposalId,
    accept: true,
    transferAction: 'release',
    leaseId,
  })
}

/**
 * Verify durable proposal transfer recovery in the real desktop + cloud Executor environment:
 * 1. Source commit interrupted before target activation (+ unrelated target version bump) ->
 *    window reload -> UI resume -> unique active target, cloud definition, and cloud follow-up.
 * 2. Real Rust writer compensation (bumping both top-level and role.version) -> UI retry succeeds.
 * 3. Partial commit rejects plain dismissal in Rust and requires explicit keep-changes dismissal.
 */
export async function verifyProposalDeviceSwitchRecovery({
  control,
  rpc,
  remoteRpc,
  readCloudAssistant,
  readPrimaryDevice,
  createRole,
  chat,
  sendChat,
  captureScreenshot,
  remoteHome,
  userId,
  localDevice,
  cloudDeviceId,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
  chatMoveName,
  chatMovePrompt,
  chatMoveFollowup,
  chatMoveFollowupComplete,
  chatRecoverName,
  chatRecoverPrompt,
  chatPartialDismissPrompt,
  setChatMoveRoleId,
  setChatRecoverRoleId,
  getChatMoveDevices,
}) {
  // 1. Interrupted source commit -> window reload -> UI resume -> cloud follow-up execution.
  await createRole(control, chatMoveName, localDevice)
  const localBeforeChatMove = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  const chatMoveRole = localBeforeChatMove.roles.find(row => row.name === chatMoveName)
  assert.ok(chatMoveRole, 'Role for conversational device switch must exist on local Executor')
  setChatMoveRoleId(chatMoveRole.id)
  const chatMoveConversation = await chat(control, chatMoveRole.id, chatMovePrompt)
  await control.command('waitFor', `${chatMoveConversation} [data-testid="stand-in-proposal"]`, {
    text: '执行设备：',
    timeoutMs: modelResponseTimeoutMs,
  })
  const cloudDeviceEntry = getChatMoveDevices()?.items?.find(
    item => item.deviceId === cloudDeviceId && item.status === 'online'
  )
  assert.ok(cloudDeviceEntry, 'list_devices MCP tool must expose the online cloud Executor')
  await captureScreenshot(control, 'personal-assistant-chat-device-switch-proposal.png')

  const pendingMoveProposal = await rpc(control, 'runtime.stand_in.proposal.get', {
    userId,
    roleId: chatMoveRole.id,
  })
  assert.equal(pendingMoveProposal?.status, 'pending')
  assert.equal(
    pendingMoveProposal.baseSettings?.version,
    localBeforeChatMove.version,
    'Proposal creation must persist its creation baseline settings in SQLite'
  )

  const localDeviceBeforeInterrupt = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  const remoteBeforeInterrupt = await remoteRpc('runtime.stand_in.personal.get', { userId })
  const cloudBeforeInterrupt = (await readCloudAssistant()).assistant
  const sourceRole = localDeviceBeforeInterrupt.roles.find(row => row.id === chatMoveRole.id)
  const migrationSource =
    sourceRole.migrationSource ?? JSON.stringify([localDevice, userId, sourceRole.id])
  const movedRole = stripDeviceSpecificRoleFields({
    ...sourceRole,
    enabled: true,
    executionDeviceId: cloudDeviceId,
  })
  const projectedSource = projectSnapshotWithCloud(localDeviceBeforeInterrupt, cloudBeforeInterrupt)

  await persistTransferRecovery({
    rpc,
    control,
    userId,
    proposalId: pendingMoveProposal.id,
    recovery: {
      originalBefore: pendingMoveProposal.baseSettings ?? projectedSource,
      expectedDeviceVersions: { [localDevice]: localDeviceBeforeInterrupt.version },
      movedRoles: {},
      appliedPrimary: false,
      appliedLocalRoleIds: [],
      removedLocalRoleIds: [],
      primaryBound: false,
      inFlight: {
        kind: 'move_role',
        roleId: sourceRole.id,
        sourceDeviceId: localDevice,
        sourceVersion: localDeviceBeforeInterrupt.version,
        sourceSnapshot: projectedSource,
        sourceDeviceSnapshot: localDeviceBeforeInterrupt,
        targetDeviceId: cloudDeviceId,
        targetVersion: remoteBeforeInterrupt.version,
        migrationSource,
        hadPreviousOnSource: true,
        sameBackendDevice: false,
        role: movedRole,
        definitionChange: { kind: 'update', roleId: sourceRole.id, settingsChanged: true },
      },
    },
  })

  // Stage disabled role on real Cloud Executor, redirect real Local Executor, then bump target
  // profile version to targetVersion + 2 with an unrelated save while the staged role stays disabled.
  const stagedRole = {
    ...movedRole,
    migrationSource,
    previousExecutionDevices: [
      ...new Set([...(sourceRole.previousExecutionDevices ?? []), localDevice]),
    ].filter(id => id !== cloudDeviceId),
    enabled: false,
  }
  const stagedRemote = await remoteRpc('runtime.stand_in.personal.save', {
    userId,
    transferRoleId: sourceRole.id,
    settings: {
      ...remoteBeforeInterrupt,
      roles: [...remoteBeforeInterrupt.roles.filter(row => row.id !== sourceRole.id), stagedRole],
    },
  })
  const redirectedLocal = await rpc(control, 'runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...localDeviceBeforeInterrupt,
      roles: localDeviceBeforeInterrupt.roles.map(row =>
        row.id === sourceRole.id
          ? { ...sourceRole, executionDeviceId: cloudDeviceId, migrationSource }
          : row
      ),
    },
  })
  assert.equal(redirectedLocal.version, localDeviceBeforeInterrupt.version + 1)
  const bumpedRemote = await remoteRpc('runtime.stand_in.personal.save', {
    userId,
    settings: stagedRemote,
  })
  assert.equal(bumpedRemote.version, remoteBeforeInterrupt.version + 2)
  assert.equal(
    bumpedRemote.roles.find(row => row.id === sourceRole.id)?.enabled,
    false,
    'Staged target role must stay disabled before recovery activation'
  )

  // Real Rust store refuses plain rejection while an in-flight transfer exists.
  await assert.rejects(
    () =>
      rpc(control, 'runtime.stand_in.proposal.resolve', {
        userId,
        proposalId: pendingMoveProposal.id,
        accept: false,
      }),
    /partially applied cross-device changes/
  )
  const proposalBeforeReload = await rpc(control, 'runtime.stand_in.proposal.get', {
    userId,
    roleId: chatMoveRole.id,
  })
  assert.equal(proposalBeforeReload?.transferRecovery?.inFlight?.kind, 'move_role')

  // Reload the full Electron renderer so recovery must come solely from durable SQLite state.
  await reloadMainWindow(control)
  await control.command('waitFor', testId('stand-in-overview'), {
    timeoutMs: workbenchReadyTimeoutMs,
  })
  await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${chatMoveRole.id}`), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
  await control.command(
    'waitFor',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-accept"]`,
    { text: '继续并应用', timeoutMs: uiTimeoutMs }
  )
  await control.command(
    'waitFor',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-reject"]`,
    { text: '停止并保留变更', timeoutMs: uiTimeoutMs }
  )
  await control.command(
    'clickWhenEnabled',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-accept"]`
  )

  await until(
    async () => {
      const account = (await readCloudAssistant()).assistant
      return account?.definitions?.find(entry => entry.roleId === chatMoveRole.id)?.bot?.spec
        ?.execution_policy?.environment_id
    },
    deviceId => deviceId === cloudDeviceId,
    'Resuming the interrupted device switch must update the cloud assistant definition',
    uiTimeoutMs
  )
  const activeRemoteRole = await until(
    () => readProfile(remoteHome, userId)?.roles?.find(row => row.id === chatMoveRole.id),
    moved => Boolean(moved && moved.executionDeviceId === cloudDeviceId && moved.enabled === true),
    'Resuming must truly activate the staged role on the cloud Executor despite target version +2',
    uiTimeoutMs
  )
  assert.equal(activeRemoteRole.enabled, true)
  const localAfterResume = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  assert.equal(
    localAfterResume.roles.find(row => row.id === chatMoveRole.id)?.executionDeviceId,
    cloudDeviceId,
    'Local Executor must remain redirected so only the cloud Executor is the active receiver'
  )
  const settledProposal = await until(
    () =>
      rpc(control, 'runtime.stand_in.proposal.get', {
        userId,
        roleId: chatMoveRole.id,
      }),
    value => value === null,
    'The source proposal must be settled after recovery confirmation',
    uiTimeoutMs
  )
  assert.equal(settledProposal, null)
  await openStandInDetails(control)
  await control.command('waitFor', testId('stand-in-details-popover'), {
    text: cloudDeviceEntry.name,
    timeoutMs: uiTimeoutMs,
  })
  await captureScreenshot(control, 'personal-assistant-chat-device-switch-applied.png')
  await control.command('press', 'body', { key: 'Escape' })
  await control.command('waitFor', testId('stand-in-details-popover'), {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })
  // The staged transfer omits the source device's model. Select one on the new owner.
  if (!activeRemoteRole.model) {
    await configureAssistantModel(control, {
      role: true,
      deviceRpc: remoteRpc,
      timeoutMs: uiTimeoutMs,
    })
  }
  await sendChat(control, testId('stand-in-conversation'), chatMoveFollowup)
  await control.command('waitFor', testId('stand-in-conversation'), {
    text: chatMoveFollowupComplete,
    timeoutMs: modelResponseTimeoutMs,
  })
  const movedTaskId = `stand-in-chat-${userId}-role-${chatMoveRole.id}`
  const movedRemoteTurn = await until(
    () => remoteRpc('runtime.tasks.get', { taskId: movedTaskId }),
    result =>
      result.success === true && result.task?.status === 'done' && result.task.running !== true,
    'Follow-up conversation after resumed device switch must execute on the cloud Executor',
    modelResponseTimeoutMs
  )
  assert.ok(movedRemoteTurn.task.threadId)

  // 2. Real compensation (bumping both top-level version and writer role.version) -> UI retry succeeds.
  await createRole(control, chatRecoverName, localDevice)
  const localBeforeComp = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  const compRole = localBeforeComp.roles.find(row => row.name === chatRecoverName)
  assert.ok(compRole, 'Role for compensation retry verification must exist on local Executor')
  setChatRecoverRoleId(compRole.id)
  const compConversation = await chat(control, compRole.id, chatRecoverPrompt)
  await control.command('waitFor', `${compConversation} [data-testid="stand-in-proposal"]`, {
    text: '执行设备：',
    timeoutMs: modelResponseTimeoutMs,
  })
  const compProposal = await rpc(control, 'runtime.stand_in.proposal.get', {
    userId,
    roleId: compRole.id,
  })
  assert.equal(compProposal?.status, 'pending')

  const compLocalBefore = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  const compRemoteBefore = await remoteRpc('runtime.stand_in.personal.get', { userId })
  const compCloudBefore = (await readCloudAssistant()).assistant
  const compSourceRole = compLocalBefore.roles.find(row => row.id === compRole.id)
  const compMigrationSource =
    compSourceRole.migrationSource ?? JSON.stringify([localDevice, userId, compSourceRole.id])
  const compMovedRole = stripDeviceSpecificRoleFields({
    ...compSourceRole,
    enabled: true,
    executionDeviceId: cloudDeviceId,
  })
  const compProjectedSource = projectSnapshotWithCloud(compLocalBefore, compCloudBefore)

  await persistTransferRecovery({
    rpc,
    control,
    userId,
    proposalId: compProposal.id,
    recovery: {
      originalBefore: compProposal.baseSettings ?? compProjectedSource,
      expectedDeviceVersions: { [localDevice]: compLocalBefore.version },
      movedRoles: {},
      appliedPrimary: false,
      appliedLocalRoleIds: [],
      removedLocalRoleIds: [],
      primaryBound: false,
      inFlight: {
        kind: 'move_role',
        roleId: compSourceRole.id,
        sourceDeviceId: localDevice,
        sourceVersion: compLocalBefore.version,
        sourceSnapshot: compProjectedSource,
        sourceDeviceSnapshot: compLocalBefore,
        targetDeviceId: cloudDeviceId,
        targetVersion: compRemoteBefore.version,
        migrationSource: compMigrationSource,
        hadPreviousOnSource: true,
        sameBackendDevice: false,
        role: compMovedRole,
        definitionChange: { kind: 'update', roleId: compSourceRole.id, settingsChanged: true },
      },
    },
  })
  // Perform real redirect + compensation restore on local Executor so real Rust writer increments
  // both top-level version (+2) and per-role version (+2).
  const compRedirected = await rpc(control, 'runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...compLocalBefore,
      roles: compLocalBefore.roles.map(row =>
        row.id === compSourceRole.id
          ? {
              ...compSourceRole,
              executionDeviceId: cloudDeviceId,
              migrationSource: compMigrationSource,
            }
          : row
      ),
    },
  })
  const compRestored = await rpc(control, 'runtime.stand_in.personal.save', {
    userId,
    settings: {
      ...compRedirected,
      roles: compRedirected.roles.map(row => (row.id === compSourceRole.id ? compSourceRole : row)),
    },
  })
  assert.equal(compRestored.version, compLocalBefore.version + 2)
  assert.equal(
    compRestored.roles.find(row => row.id === compSourceRole.id)?.version,
    (compSourceRole.version ?? 0) + 2,
    'Real Rust writer must increment role.version across redirect and compensation'
  )

  await reloadMainWindow(control)
  await control.command('waitFor', testId('stand-in-overview'), {
    timeoutMs: workbenchReadyTimeoutMs,
  })
  await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${compRole.id}`), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
  await control.command(
    'waitFor',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-accept"]`,
    { text: '继续并应用', timeoutMs: uiTimeoutMs }
  )
  await control.command(
    'clickWhenEnabled',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-accept"]`,
    { timeoutMs: uiTimeoutMs }
  )
  // Staging on the target precedes source redirection and cloud publication.
  await until(
    () => readProfile(remoteHome, userId)?.roles?.find(row => row.id === compRole.id),
    role => role?.executionDeviceId === cloudDeviceId,
    'Compensated retry must stage the role on the cloud Executor',
    uiTimeoutMs
  )
  await until(
    async () => {
      const account = (await readCloudAssistant()).assistant
      return account?.definitions?.find(entry => entry.roleId === compRole.id)?.bot?.spec
        ?.execution_policy?.environment_id
    },
    deviceId => deviceId === cloudDeviceId,
    'Retry after real writer-bumped compensation must migrate the role to cloud',
    uiTimeoutMs
  )
  await until(
    () => readProfile(remoteHome, userId)?.roles?.find(row => row.id === compRole.id),
    moved => Boolean(moved && moved.executionDeviceId === cloudDeviceId && moved.enabled === true),
    'Compensated retry must persist and activate the role on the cloud Executor',
    uiTimeoutMs
  )
  await until(
    () => rpc(control, 'runtime.stand_in.proposal.get', { userId, roleId: compRole.id }),
    value => value === null,
    'Compensated retry must settle the proposal',
    uiTimeoutMs
  )

  // 3. Partial commit explicit termination ("停止并保留变更") preserves already-migrated role.
  await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
  await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
  await sendChat(control, testId('stand-in-conversation'), chatPartialDismissPrompt)
  await control.command(
    'waitFor',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal"]`,
    { text: '执行设备：', timeoutMs: modelResponseTimeoutMs }
  )
  const partialProposal = await rpc(control, 'runtime.stand_in.proposal.get', { userId })
  assert.equal(partialProposal?.status, 'pending')
  const localForPartial = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  await persistTransferRecovery({
    rpc,
    control,
    userId,
    proposalId: partialProposal.id,
    recovery: {
      originalBefore: partialProposal.baseSettings ?? localForPartial,
      expectedDeviceVersions: { [localDevice]: localForPartial.version },
      movedRoles: {
        [compRole.id]: { ...compMovedRole, enabled: true, executionDeviceId: cloudDeviceId },
      },
      appliedPrimary: false,
      appliedLocalRoleIds: [],
      removedLocalRoleIds: [],
      primaryBound: false,
    },
  })
  await assert.rejects(
    () =>
      rpc(control, 'runtime.stand_in.proposal.resolve', {
        userId,
        proposalId: partialProposal.id,
        accept: false,
      }),
    /partially applied cross-device changes/
  )
  await reloadMainWindow(control)
  await control.command('waitFor', testId('stand-in-overview'), {
    timeoutMs: workbenchReadyTimeoutMs,
  })
  await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
  await control.command(
    'waitFor',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-reject"]`,
    { text: '停止并保留变更', timeoutMs: uiTimeoutMs }
  )
  await control.command(
    'clickWhenEnabled',
    `${testId('stand-in-conversation')} [data-testid="stand-in-proposal-reject"]`,
    { timeoutMs: uiTimeoutMs }
  )
  await until(
    () => rpc(control, 'runtime.stand_in.proposal.get', { userId }),
    value => value === null,
    'Explicit keep-changes dismissal must settle the partially applied proposal',
    uiTimeoutMs
  )
  assert.equal(
    readProfile(remoteHome, userId)?.roles?.find(row => row.id === compRole.id)?.enabled,
    true,
    'Explicit keep-changes dismissal must preserve already-migrated cloud roles'
  )
  assert.equal(
    await readPrimaryDevice(),
    localDevice,
    'Explicit keep-changes dismissal must not apply the remaining primary device switch'
  )

  // Delete the two temporary verification roles through the real UI so downstream
  // stand-in-cloud-device steps keep the original tab count within the 1280px E2E viewport.
  for (const roleId of [compRole.id, chatMoveRole.id]) {
    const roleTab = testId(`stand-in-overview-role-${roleId}`)
    await control.command('clickWhenEnabled', roleTab, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', `${roleTab}[aria-current="page"]`, { timeoutMs: uiTimeoutMs })
    await openStandInSettings(control)
    await control.command('clickWhenEnabled', testId('stand-in-role-delete'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', testId('stand-in-role-delete-confirm'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-profile-panel'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', roleTab, { visible: false, timeoutMs: uiTimeoutMs })
  }
  await control.command('clickWhenEnabled', testId('stand-in-primary-open'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', `${testId('stand-in-primary-open')}[aria-current="page"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
}
