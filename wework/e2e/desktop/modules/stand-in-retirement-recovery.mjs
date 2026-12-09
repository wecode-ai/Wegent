import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { until } from './plugin-regression-fixture.mjs'
import { fetchJson } from './shared.mjs'
import { openStandInManualCreate, openStandInSettings } from './stand-in-profile-navigation.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`
const RECOVERY_ROLE_NAME = 'Retirement recovery'

async function readRetirementEntry(storagePath, roleId) {
  const raw = await readFile(storagePath, 'utf8')
  const entries = JSON.parse(raw)?.entries ?? {}
  const key = Object.keys(entries).find(
    candidate =>
      candidate.startsWith('wework.assistant-retirement.') && candidate.endsWith(`.${roleId}`)
  )
  return key ? { key, raw: entries[key], value: JSON.parse(entries[key]) } : null
}

/** Verify a cloud retirement failure never bricks the workspace and auto-recovers once transport heals. */
export async function verifyRetirementFailureRecovery({
  control,
  cloud,
  faultProxy,
  electronUserDataDir,
  userId,
  localDevice,
  keptRole,
  createRole,
  rpc,
  readCloudAssistant,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  assert.ok(faultProxy, 'TransportFaultProxy is required for retirement recovery E2E')
  assert.ok(electronUserDataDir, 'Electron userData directory is required for storage assertions')
  const storagePath = join(electronUserDataDir, 'renderer-local-storage.json')
  const cloudRequest = (path, body) =>
    fetchJson(`${cloud.backendUrl}/api/v1/${path}`, {
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(uiTimeoutMs),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  const countFaultedPatches = () =>
    faultProxy.requests.filter(
      entry =>
        entry.method === 'PATCH' &&
        entry.path === '/api/v1/personal-assistant' &&
        entry.fault === 'disconnect'
    ).length

  await control.command('waitFor', testId('stand-in-overview'), { timeoutMs: uiTimeoutMs })
  await createRole(control, RECOVERY_ROLE_NAME, localDevice)
  const localBefore = await rpc(control, 'runtime.stand_in.personal.get', { userId })
  const recoveryRole = localBefore.roles.find(row => row.name === RECOVERY_ROLE_NAME)
  assert.ok(recoveryRole, 'Created assistant must exist on the local Executor')
  assert.equal(
    (await readCloudAssistant()).assistant.definitions.some(
      entry => entry.roleId === recoveryRole.id
    ),
    true,
    'Created assistant must exist in the cloud account definition'
  )

  const workspace = await cloudRequest('workspaces', { name: 'Assistant retirement recovery E2E' })
  const project = await cloudRequest('cloud-projects', {
    name: 'Assistant retirement recovery E2E',
    workspace_id: workspace.id,
    task_provider: 'local',
  })
  const rosterPath = `cloud-projects/${project.id}/assistant-roster`
  const rosterEntry = await cloudRequest(rosterPath, {
    userId,
    roleId: recoveryRole.id,
    endpointRef: `local_wework:${userId}:${recoveryRole.id}`,
    displayName: recoveryRole.name,
    enabled: true,
  })
  assert.equal(rosterEntry.enabled, true)

  const patchesBeforeDelete = countFaultedPatches()
  try {
    faultProxy.rule = entry =>
      entry.method === 'PATCH' && entry.path === '/api/v1/personal-assistant' ? 'disconnect' : null

    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${recoveryRole.id}`), {
      timeoutMs: uiTimeoutMs,
    })
    await openStandInSettings(control)
    await control.command('clickWhenEnabled', testId('stand-in-role-delete'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', testId('stand-in-role-delete-confirm'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', '[role="alertdialog"]', {
      text: '未确认保存',
      timeoutMs: uiTimeoutMs,
    })
    assert.ok(
      countFaultedPatches() > patchesBeforeDelete,
      'Deleting the role must hit the real cloud PATCH transport'
    )

    const localAfterDelete = await rpc(control, 'runtime.stand_in.personal.get', { userId })
    assert.equal(
      localAfterDelete.roles.some(row => row.id === recoveryRole.id),
      false,
      'Local Executor must commit role deletion before cloud retirement fails'
    )
    assert.ok(localAfterDelete.version > localBefore.version)

    const persisted = await until(
      () => readRetirementEntry(storagePath, recoveryRole.id),
      Boolean,
      'Pending retirement intent must persist in renderer-local-storage.json',
      uiTimeoutMs
    )
    assert.equal(persisted.value.version, localBefore.version)
    assert.equal(persisted.value.hadCloudDefinition, true)

    const duringOutage = (await readCloudAssistant()).assistant
    assert.equal(
      duringOutage.definitions.some(entry => entry.roleId === recoveryRole.id),
      true,
      'Cloud definition must remain unretired while PATCH is faulted'
    )

    // Keep PATCH faulted across a full renderer reload to verify isolation and usability.
    const patchesBeforeDegradedReload = countFaultedPatches()
    await control.command('clickWhenEnabled', testId('stand-in-role-delete-cancel'), {
      timeoutMs: uiTimeoutMs,
    })
    await reloadMainWindow(control)
    await until(
      () => countFaultedPatches() > patchesBeforeDegradedReload,
      Boolean,
      'Reloading must replay pending retirement recovery through the real transport',
      workbenchReadyTimeoutMs
    )
    await control.command('waitFor', testId('stand-in-overview'), {
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('clickWhenEnabled', testId(`stand-in-overview-role-${keptRole.id}`), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-conversation'), { timeoutMs: uiTimeoutMs })
    await control.command(
      'waitFor',
      `${testId('stand-in-conversation')} [data-testid="chat-message-input"]`,
      { visible: true, timeoutMs: uiTimeoutMs }
    )

    await openStandInManualCreate(control)
    await control.command('clickWhenEnabled', testId('stand-in-close'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('stand-in-profile-panel'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    assert.ok(
      await readRetirementEntry(storagePath, recoveryRole.id),
      'Failed recovery must preserve the persisted retirement intent for retry'
    )
  } finally {
    faultProxy.rule = () => null
  }

  // After transport heals, reloading must automatically retire the role, disable its roster, and clear disk state.
  await reloadMainWindow(control)
  await control.command('waitFor', testId('stand-in-overview'), {
    timeoutMs: workbenchReadyTimeoutMs,
  })
  await until(
    async () => (await readCloudAssistant()).assistant,
    assistant =>
      assistant.retiredRoleIds.includes(recoveryRole.id) &&
      !assistant.definitions.some(entry => entry.roleId === recoveryRole.id),
    'Lifting the transport fault must complete cloud retirement automatically',
    workbenchReadyTimeoutMs
  )
  await control.command('waitFor', testId(`stand-in-overview-role-${recoveryRole.id}`), {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId(`stand-in-overview-role-${keptRole.id}`), {
    timeoutMs: uiTimeoutMs,
  })

  const retiredEntry = (await cloudRequest(rosterPath)).find(row => row.id === rosterEntry.id)
  assert.equal(
    retiredEntry?.enabled,
    false,
    'Recovered retirement must disable the local_wework project roster entry in MySQL'
  )
  await assert.rejects(
    cloudRequest(`cloud-projects/${project.id}/assistant-dispatches`, {
      intentId: randomUUID(),
      goal: 'Verify recovered retirement revokes local_wework project dispatch',
      confirmationState: 'confirmed',
      assignments: [
        { userId, rosterEntryId: rosterEntry.id, brief: 'Verify recovered retirement' },
      ],
    }),
    /Assistant assignment is not in the authorized roster/
  )
  await until(
    async () => (await readRetirementEntry(storagePath, recoveryRole.id)) === null,
    Boolean,
    'Confirmed cloud retirement must clear its persisted key from renderer-local-storage.json',
    uiTimeoutMs
  )
  return { roleId: recoveryRole.id, rosterEntryId: rosterEntry.id }
}
