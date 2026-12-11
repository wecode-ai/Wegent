import { basename } from 'node:path'
import {
  assert,
  CLOUD_DEVICE_ID,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  REMOTE_DOCKER_DEVICE_ID,
  commandOutput,
  fetchJson,
  join,
  mkdir,
  readFile,
  runChecked,
  WORKBENCH_READY_TIMEOUT_MS,
  writeFile,
} from './shared.mjs'
import { waitForControlValue } from './workspace-flows.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'

export async function verifyCloudSidebarGitClone(control, workspacePath, homePath) {
  const parentPath = join(homePath, 'cloud-sidebar-clones')
  const targetPath = join(parentPath, basename(workspacePath))
  await mkdir(parentPath, { recursive: true })
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('waitFor', '[data-testid="cloud-work-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: CLOUD_DEVICE_ID,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-git"]')
  await waitForControlValue(
    control,
    '[data-testid="remote-project-git-parent-input"]',
    homePath,
    'The cloud work sidebar clone form did not load the executor home'
  )
  await control.command('fill', '[data-testid="remote-project-git-parent-input"]', {
    value: parentPath,
  })
  await control.command('fill', '[data-testid="remote-project-git-url-input"]', {
    value: workspacePath,
  })
  await control.command('click', '[data-testid="remote-project-git-advanced-toggle"]')
  await control.command('fill', '[data-testid="remote-project-git-branch-input"]', {
    value: 'invalid..branch',
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
  await control.command('waitFor', '[data-testid="remote-project-git-error"]', {
    text: '仓库访问检查通过，但克隆失败',
  })
  assert.equal(
    await control.command('getValue', '[data-testid="remote-project-git-url-input"]'),
    workspacePath,
    'A failed sidebar clone discarded the repository URL'
  )

  await control.command('fill', '[data-testid="remote-project-git-branch-input"]', { value: '' })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
  // Opening the cloned workspace navigates away from the cloud work page.
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('desktop-workbench-main') &&
      !snapshot.testIds.includes('standalone-folder-project-dialog'),
    'The cloud work sidebar clone did not open the project in the workbench'
  )
  await runChecked('git', ['rev-parse', '--is-inside-work-tree'], { cwd: targetPath })
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('waitFor', '[data-testid="cloud-work-projects-section"]', {
    text: targetPath,
  })
  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', '[data-testid="projects-create-button"]')
}

export async function verifyGitCloneDeviceRecovery(control, workspacePath, cloud) {
  assert.equal(new URL(cloud.backendUrl).hostname, '127.0.0.1')
  const oldParent = join(cloud.remoteExecutorEnv.HOME, 'removed-device-clone')
  const newParent = join(cloud.remoteDockerExecutorEnv.HOME, 'recovered-device-clone')
  const expectedPath = join(newParent, basename(workspacePath))
  const branch = commandOutput('git', ['branch', '--show-current'], { cwd: workspacePath })
  assert.ok(branch, 'The recovery fixture must have a named Git branch')
  const oldDevice = await cloud.device(CLOUD_DEVICE_ID)
  assert.ok(oldDevice, 'The original clone device must be registered')
  const user = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const identity = [user.id, 'default', CLOUD_DEVICE_ID]
  const rows = await cloud.queryDatabase(
    "SELECT id FROM kinds WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s AND is_active=1",
    identity
  )
  assert.equal(rows.length, 1, 'The fixture must select exactly one owned device')

  await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: CLOUD_DEVICE_ID,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-git"]')
  await control.command('fill', '[data-testid="remote-project-git-parent-input"]', {
    value: oldParent,
  })
  await control.command('fill', '[data-testid="remote-project-git-url-input"]', {
    value: workspacePath,
  })
  await control.command('click', '[data-testid="remote-project-git-advanced-toggle"]')
  await control.command('fill', '[data-testid="remote-project-git-branch-input"]', {
    value: 'invalid..branch',
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
  await control.command('waitFor', '[data-testid="remote-project-git-error"]', {
    text: '仓库访问检查通过，但克隆失败',
  })

  // Remove the real device from discovery without spawning another Executor.
  // The existing second Executor is the explicit recovery destination.
  await cloud.executeDatabase(
    "UPDATE kinds SET is_active=0 WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s",
    identity
  )
  try {
    assert.equal(await cloud.device(CLOUD_DEVICE_ID), null)
    await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
    // The form can show a localized home lookup error for the unavailable device.
    await control.command('waitFor', '[data-testid="remote-project-git-error"]', { visible: true })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="remote-project-git-reselect-device"]',
      {
        visible: true,
      }
    )
    await control.command('setExpanded', '[data-testid="standalone-remote-device-select"]', {
      value: 'true',
      visible: true,
    })
    await control.command(
      'waitFor',
      `[data-testid="standalone-remote-device-option-${REMOTE_DOCKER_DEVICE_ID}"]`,
      { visible: true }
    )
    await control.command('select', '[data-testid="standalone-remote-device-select"]', {
      value: REMOTE_DOCKER_DEVICE_ID,
    })
    await waitForControlValue(
      control,
      '[data-testid="standalone-remote-device-select"]',
      REMOTE_DOCKER_DEVICE_ID,
      'The refreshed device picker retained the removed Executor'
    )
    await control.command('setExpanded', '[data-testid="standalone-remote-device-select"]', {
      value: 'true',
      visible: true,
    })
    await control.command(
      'waitFor',
      `[data-testid="standalone-remote-device-option-${REMOTE_DOCKER_DEVICE_ID}"]`,
      {
        visible: true,
      }
    )
    assert.equal(
      await control.command(
        'getElementCount',
        `[data-testid="standalone-remote-device-option-${CLOUD_DEVICE_ID}"]`
      ),
      '0'
    )
    await control.command('press', '[data-testid="standalone-remote-device-select"]', {
      key: 'Escape',
    })
    await waitForControlValue(
      control,
      '[data-testid="remote-project-git-url-input"]',
      workspacePath,
      'Device recovery lost the original repository URL'
    )
    assert.equal(
      await control.command('getValue', '[data-testid="remote-project-git-parent-input"]'),
      oldParent
    )
    assert.equal(
      await control.command('getValue', '[data-testid="remote-project-git-branch-input"]'),
      'invalid..branch'
    )
    assert.equal(
      await control.command('getElementCount', '[data-testid="standalone-folder-project-dialog"]'),
      '1'
    )
    await control.command('fill', '[data-testid="remote-project-git-parent-input"]', {
      value: newParent,
    })
    await control.command('fill', '[data-testid="remote-project-git-branch-input"]', {
      value: branch,
    })
    await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
    await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
      visible: false,
    })
    await runChecked('git', ['rev-parse', '--is-inside-work-tree'], { cwd: expectedPath })
    const response = await cloud.runtimeWork()
    const workspaces = [
      ...response.projects.flatMap(project => project.deviceWorkspaces),
      ...response.chats,
    ]
    assert.ok(
      workspaces.some(
        workspace =>
          workspace.deviceId === REMOTE_DOCKER_DEVICE_ID && workspace.workspacePath === expectedPath
      ),
      'The cloned project was not registered on the selected replacement device'
    )
  } finally {
    await cloud.executeDatabase(
      "UPDATE kinds SET is_active=1 WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s",
      identity
    )
  }
}

async function readProjectState(executorHome) {
  return JSON.parse(
    await readFile(join(executorHome, 'runtime-work', 'project-state.json'), 'utf8')
  )
}

async function readWorkbenchDebugSnapshot(control) {
  return JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body', { value: 'state-only' })
  )
}

async function waitForE2ECondition(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  let lastDetail = ''
  while (Date.now() < deadline) {
    const result = await check()
    if (result?.ok) return result.value
    if (result?.detail) lastDetail = result.detail
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error(lastDetail ? `${message} (${lastDetail})` : message)
}

function hasText(text, needle) {
  return typeof text === 'string' && text.includes(needle)
}

async function readSidebarProjectsText(control) {
  const [pinnedText, unpinnedText] = await Promise.all([
    control.command('getText', '[data-testid="sidebar-pinned-section"]').catch(() => ''),
    control.command('getText', '[data-testid="runtime-project-sortable-list"]').catch(() => ''),
  ])
  return {
    pinnedText,
    unpinnedText,
    combinedText: `${pinnedText}\n${unpinnedText}`,
  }
}

async function findProjectIdByRowText(control, label) {
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  const rowIds = snapshot.testIds
    .filter(testId => testId.startsWith('project-row-'))
    .map(testId => testId.slice('project-row-'.length))
  for (const projectId of rowIds) {
    const text = await control
      .command('getText', `[data-testid="project-row-${projectId}"]`)
      .catch(() => '')
    if (text.includes(label)) return projectId
  }
  return null
}

async function runTimedStage(stage, fn) {
  const startedAt = Date.now()
  try {
    return await fn()
  } finally {
    console.log(
      `[cloud-deleted-device-project-pruning] stage=${stage} elapsedMs=${Date.now() - startedAt}`
    )
  }
}

export async function verifyDeletedCloudDeviceProjectPruning(
  control,
  cloud,
  executorHome,
  homePath,
  restartDesktopApp
) {
  assert.equal(new URL(cloud.backendUrl).hostname, '127.0.0.1')
  const samePathLocalName = 'Same Path Local Workspace'
  const offlineProjectName = 'offline-kept-remote-project'
  const deletedProjectName = 'Cloud edited project'
  const legacyProjectName = 'Legacy Pre-Upgrade Project'
  const legacyHostId = 'legacy-deleted-cloud-host'
  const legacyMirrorId = `wegent-remote:${legacyHostId}:%2Fsrv%2Flegacy-pre-upgrade`
  const user = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const deletedDeviceIdentity = [user.id, 'default', CLOUD_DEVICE_ID]
  const rows = await cloud.queryDatabase(
    "SELECT id FROM kinds WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s AND is_active=1",
    deletedDeviceIdentity
  )
  assert.equal(rows.length, 1, 'Expected one active cloud device before deletion verification')

  const initialState = await runTimedStage('setup-and-pin', async () => {
    await control.command('navigate', 'body', { value: '/' })
    await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]')
    await control.command('click', '[data-testid="project-create-remote-option"]')
    await control.command('waitFor', '[data-testid="standalone-remote-device-select"]')
    await control.command('select', '[data-testid="standalone-remote-device-select"]', {
      value: REMOTE_DOCKER_DEVICE_ID,
    })
    await control.command('clickWhenEnabled', '[data-testid="remote-project-source-blank"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForControlValue(
      control,
      '[data-testid="device-folder-path-input"]',
      cloud.remoteDockerExecutorEnv.HOME,
      'The blank remote project picker did not load the offline-candidate executor home'
    )
    await control.command('fill', '[data-testid="device-folder-name-input"]', {
      value: offlineProjectName,
    })
    await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
    await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
      text: offlineProjectName,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })

    // Establish real pinned + active + selected state for the cloud project before pruning.
    const deletedProjectId = await waitForE2ECondition(
      async () => {
        const id = await findProjectIdByRowText(control, deletedProjectName)
        return id ? { ok: true, value: id } : { ok: false, detail: 'project row not found' }
      },
      DEFAULT_STEP_TIMEOUT_MS,
      `Could not find sidebar row for ${deletedProjectName}`
    )
    await control.command('hover', `[data-testid="project-row-${deletedProjectId}"]`)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="project-row-${deletedProjectId}"] [data-testid="project-new-conversation-button"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    await control.command('hover', `[data-testid="project-row-${deletedProjectId}"]`)
    await control.command('click', `[data-testid="project-menu-${deletedProjectId}"]`)
    await control.command(
      'waitFor',
      `[data-testid="project-menu-${deletedProjectId}"][aria-expanded="true"]`,
      { stableMs: COMPOSER_READY_STABILITY_MS }
    )
    await control.command('clickWhenEnabled', `[data-testid="pin-project-${deletedProjectId}"]`)

    return waitForE2ECondition(
      async () => {
        const state = await readProjectState(executorHome).catch(() => null)
        const remoteProjects = state?.['remote-projects'] ?? []
        const cloudMirrors = remoteProjects.filter(project => project.hostId === CLOUD_DEVICE_ID)
        const editedCloudMirror = cloudMirrors.find(project => project.label === deletedProjectName)
        const offlineMirrors = remoteProjects.filter(
          project =>
            project.hostId === REMOTE_DOCKER_DEVICE_ID &&
            (project.label === offlineProjectName ||
              project.remotePath?.endsWith(`/${offlineProjectName}`))
        )
        const localProject = Object.values(state?.['local-projects'] ?? {}).find(
          project => project.name === samePathLocalName
        )
        const pinned = state?.['pinned-project-ids'] ?? []
        const isPinned = Boolean(editedCloudMirror && pinned.includes(editedCloudMirror.id))
        const isActive = Boolean(
          editedCloudMirror && state?.['active-remote-project-id'] === editedCloudMirror.id
        )
        const isSelected = state?.['selected-remote-host-id'] === CLOUD_DEVICE_ID
        if (
          cloudMirrors.length > 0 &&
          cloudMirrors.every(project => Boolean(project.accountScope)) &&
          editedCloudMirror &&
          isPinned &&
          isActive &&
          isSelected &&
          offlineMirrors.length > 0 &&
          offlineMirrors.every(project => Boolean(project.accountScope)) &&
          localProject
        ) {
          return {
            ok: true,
            value: {
              cloudMirrors,
              editedCloudMirror,
              offlineMirrors,
              localProject,
            },
          }
        }
        return {
          ok: false,
          detail: `cloudMirrors=${cloudMirrors.length} offlineMirrors=${offlineMirrors.length} isPinned=${isPinned} isActive=${isActive} isSelected=${isSelected} localProject=${Boolean(localProject)}`,
        }
      },
      WORKBENCH_READY_TIMEOUT_MS,
      'Expected scoped cloud mirrors with established pin/active/selected state, offline mirror, and same-path local workspace'
    )
  })
  const deletedMirrorIds = new Set(initialState.cloudMirrors.map(project => project.id))
  const offlineMirrorIds = initialState.offlineMirrors.map(project => project.id)
  const offlineAccountScope = initialState.offlineMirrors[0].accountScope

  // Provision a second user before stopping the gateway so account-switch verification needs no extra waits.
  const otherUserName = `deleted-device-switch-${process.pid}`
  const otherPassword = 'deleted-device-switch-e2e'
  const otherUser = await fetchJson(`${cloud.backendUrl}/api/admin/users`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cloud.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      user_name: otherUserName,
      password: otherPassword,
      role: 'user',
      auth_source: 'password',
    }),
  })
  const otherLogin = await fetchJson(`${cloud.backendUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_name: otherUserName, password: otherPassword }),
  })
  assert.ok(otherLogin.access_token, 'Second user login did not return an access token')

  let remoteDockerStopped = false
  try {
    await runTimedStage('stop-offline-device', () => cloud.stopRemoteDockerExecutorAndWaitOffline())
    remoteDockerStopped = true

    await cloud.restartCloudExecutor({
      beforeSpawn: async () => {
        let gatewayStopped = false
        let cloudDeviceDeactivated = false
        try {
          await runTimedStage('device-discovery-failure', async () => {
            // Stop only the fast Rust HTTP gateway (~2s restart vs ~35s Python/Celery restart).
            await cloud.stopRustGateway()
            gatewayStopped = true

            // Inject a pre-upgrade unscoped legacy mirror (no accountScope, no device cache)
            // while Electron and the local Executor are stopped cleanly.
            await restartDesktopApp({
              afterStop: async () => {
                const statePath = join(executorHome, 'runtime-work', 'project-state.json')
                const state = JSON.parse(await readFile(statePath, 'utf8'))
                state['remote-projects'] = [
                  ...(state['remote-projects'] ?? []),
                  {
                    id: legacyMirrorId,
                    hostId: legacyHostId,
                    remotePath: '/srv/legacy-pre-upgrade',
                    label: legacyProjectName,
                    roots: ['/srv/legacy-pre-upgrade'],
                  },
                ]
                state['project-order'] = [
                  legacyMirrorId,
                  ...(state['project-order'] ?? []).filter(id => id !== legacyMirrorId),
                ]
                state['pinned-project-ids'] = [
                  legacyMirrorId,
                  ...(state['pinned-project-ids'] ?? []).filter(id => id !== legacyMirrorId),
                ]
                await writeFile(statePath, JSON.stringify(state, null, 2))
              },
            })
            await waitForE2ECondition(
              async () => {
                const snapshot = await readWorkbenchDebugSnapshot(control)
                const status = snapshot.workbench?.cloudWorkStatus?.deviceInventory
                return status === 'unavailable'
                  ? { ok: true, value: snapshot }
                  : { ok: false, detail: `deviceInventory=${status ?? 'missing'}` }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Device discovery failure did not transition deviceInventory to unavailable'
            )

            await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })
            const { pinnedText: failedPinnedText, combinedText: failedSidebarText } =
              await readSidebarProjectsText(control)
            assert.equal(
              hasText(failedPinnedText, deletedProjectName),
              true,
              'Device discovery failure hid the pinned cloud device project from the sidebar'
            )
            assert.equal(
              hasText(failedPinnedText, legacyProjectName),
              true,
              'Device discovery failure hid the pinned pre-upgrade legacy mirror from the sidebar'
            )
            assert.equal(
              hasText(failedSidebarText, offlineProjectName),
              true,
              'Device discovery failure hid the registered offline device project from the sidebar'
            )
            assert.equal(
              hasText(failedSidebarText, samePathLocalName),
              true,
              'Device discovery failure hid the same-path local workspace'
            )
            const stateDuringFailure = await readProjectState(executorHome)
            assert.ok(
              (stateDuringFailure['remote-projects'] ?? []).some(
                project => project.hostId === CLOUD_DEVICE_ID
              ),
              'Device discovery failure pruned cloud mirrors from Codex global state'
            )
            assert.ok(
              (stateDuringFailure['remote-projects'] ?? []).some(
                project => project.id === legacyMirrorId
              ),
              'Device discovery failure pruned legacy unscoped mirror from Codex global state'
            )
            assert.ok(
              (stateDuringFailure['remote-projects'] ?? []).some(
                project => project.hostId === REMOTE_DOCKER_DEVICE_ID
              ),
              'Device discovery failure pruned offline device mirrors from Codex global state'
            )
          })

          await runTimedStage('cross-device-and-legacy-prune', async () => {
            // Deactivate the cloud device and open /cloud-work BEFORE restarting the gateway so no
            // background reconnect can observe the pre-deletion row or dismiss the retry button early.
            await cloud.executeDatabase(
              "UPDATE kinds SET is_active=0 WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s",
              deletedDeviceIdentity
            )
            cloudDeviceDeactivated = true
            await control.command('navigate', 'body', { value: '/cloud-work' })
            await control.command('waitFor', '[data-testid="cloud-work-devices-retry"]', {
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })

            await cloud.startRustGateway()
            gatewayStopped = false
            assert.equal(
              await cloud.device(CLOUD_DEVICE_ID),
              null,
              'The cloud device remained visible after cross-device deletion'
            )
            assert.equal(
              (await cloud.device(REMOTE_DOCKER_DEVICE_ID))?.status,
              'offline',
              'The registered offline device must remain offline during pruning'
            )

            await control.command('clickIfPresent', '[data-testid="cloud-work-devices-retry"]')
            await control.command('waitFor', '[data-testid="cloud-work-devices-retry"]', {
              visible: false,
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })
            await control.command('navigate', 'body', { value: '/' })

            await waitForE2ECondition(
              async () => {
                const snapshot = await readWorkbenchDebugSnapshot(control)
                const inventory = snapshot.workbench?.cloudWorkStatus?.deviceInventory
                const devices = snapshot.workbench?.devices ?? []
                const deletedStillInDevices = devices.some(
                  device => device.device_id === CLOUD_DEVICE_ID
                )
                const offlineStillInDevices = devices.some(
                  device => device.device_id === REMOTE_DOCKER_DEVICE_ID
                )
                if (inventory === 'available' && !deletedStillInDevices && offlineStillInDevices) {
                  return { ok: true, value: snapshot }
                }
                return {
                  ok: false,
                  detail: `inventory=${inventory} deletedInDevices=${deletedStillInDevices} offlineInDevices=${offlineStillInDevices}`,
                }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Cloud device retry did not refresh authoritative device inventory after deletion'
            )

            await waitForE2ECondition(
              async () => {
                const state = await readProjectState(executorHome)
                const remoteProjects = state['remote-projects'] ?? []
                const deletedRemains = remoteProjects.some(
                  project => project.hostId === CLOUD_DEVICE_ID || project.id === legacyMirrorId
                )
                const order = state['project-order'] ?? []
                const pinned = state['pinned-project-ids'] ?? []
                const deletedOrderRemains = order.some(
                  id => deletedMirrorIds.has(id) || id === legacyMirrorId
                )
                const deletedPinRemains = pinned.some(
                  id => deletedMirrorIds.has(id) || id === legacyMirrorId
                )
                const activeDeleted = deletedMirrorIds.has(state['active-remote-project-id'])
                const selectedDeleted = state['selected-remote-host-id'] === CLOUD_DEVICE_ID
                const offlineKept = offlineMirrorIds.every(id =>
                  remoteProjects.some(
                    project => project.id === id && project.accountScope === offlineAccountScope
                  )
                )
                const localKept = Boolean(
                  state['local-projects']?.[initialState.localProject.id] &&
                  (state['project-writable-roots']?.[initialState.localProject.id] ?? []).some(
                    root => root.path === homePath
                  )
                )
                if (
                  !deletedRemains &&
                  !deletedOrderRemains &&
                  !deletedPinRemains &&
                  !activeDeleted &&
                  !selectedDeleted &&
                  offlineKept &&
                  localKept
                ) {
                  return { ok: true, value: state }
                }
                return {
                  ok: false,
                  detail: `deletedRemains=${deletedRemains} orderRemains=${deletedOrderRemains} pinRemains=${deletedPinRemains} activeDeleted=${activeDeleted} selectedDeleted=${selectedDeleted} offlineKept=${offlineKept} localKept=${localKept}`,
                }
              },
              DEFAULT_STEP_TIMEOUT_MS,
              'Codex global state did not prune deleted cloud & legacy mirrors while preserving offline device and same-path local workspace'
            )

            await waitForE2ECondition(
              async () => {
                const { combinedText: sidebarText } = await readSidebarProjectsText(control)
                const deletedVisible = hasText(sidebarText, deletedProjectName)
                const legacyVisible = hasText(sidebarText, legacyProjectName)
                const offlineVisible = hasText(sidebarText, offlineProjectName)
                const localVisible = hasText(sidebarText, samePathLocalName)
                if (!deletedVisible && !legacyVisible && offlineVisible && localVisible) {
                  return { ok: true, value: sidebarText }
                }
                return {
                  ok: false,
                  detail: `deletedVisible=${deletedVisible} legacyVisible=${legacyVisible} offlineVisible=${offlineVisible} localVisible=${localVisible}`,
                }
              },
              DEFAULT_STEP_TIMEOUT_MS,
              'Sidebar DOM did not reflect pruned deleted & legacy devices while keeping offline device and same-path local workspace'
            )
          })

          await runTimedStage('account-switch-isolation', async () => {
            await restartDesktopApp({
              appEnvironmentOverrides: { WEWORK_E2E_CLOUD_TOKEN: otherLogin.access_token },
            })
            await waitForE2ECondition(
              async () => {
                const raw = await control
                  .command('getLocalStorageItem', 'body', { value: 'wework.cloudConnection' })
                  .catch(() => '')
                const connection = raw ? JSON.parse(raw) : null
                return connection?.user?.id === otherUser.id
                  ? { ok: true, value: connection }
                  : { ok: false, detail: `cloudConnectionUserId=${connection?.user?.id ?? 'none'}` }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Switched account did not load in wework.cloudConnection'
            )
            await control.command('navigate', 'body', { value: '/' })
            await waitForE2ECondition(
              async () => {
                const snapshot = await readWorkbenchDebugSnapshot(control)
                const inventory = snapshot.workbench?.cloudWorkStatus?.deviceInventory
                if (inventory === 'empty' || inventory === 'available') {
                  return { ok: true, value: snapshot }
                }
                return { ok: false, detail: `otherUser deviceInventory=${inventory ?? 'missing'}` }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Switched account did not finish authoritative cloud device discovery'
            )
            await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })

            const { combinedText: otherSidebarText } = await readSidebarProjectsText(control)
            assert.equal(
              hasText(otherSidebarText, offlineProjectName),
              false,
              'Previous account remote project leaked into the switched account sidebar'
            )
            assert.equal(
              hasText(otherSidebarText, legacyProjectName),
              false,
              'Pruned legacy mirror reappeared after switching accounts'
            )
            assert.equal(
              hasText(otherSidebarText, samePathLocalName),
              true,
              'Local workspace disappeared after switching accounts'
            )

            const stateAfterSwitch = await readProjectState(executorHome)
            const preservedOffline = (stateAfterSwitch['remote-projects'] ?? []).filter(project =>
              offlineMirrorIds.includes(project.id)
            )
            assert.equal(
              preservedOffline.length,
              offlineMirrorIds.length,
              'Switching accounts pruned the previous account registered offline device mirror'
            )
            for (const mirror of preservedOffline) {
              assert.equal(
                mirror.accountScope,
                offlineAccountScope,
                'Switching accounts overwrote the previous account ownership scope'
              )
            }
            assert.equal(
              (stateAfterSwitch['remote-projects'] ?? []).some(
                project => project.id === legacyMirrorId
              ),
              false,
              'Pruned legacy mirror was not durably removed from Codex global state'
            )
          })
        } finally {
          if (gatewayStopped) {
            await cloud.startRustGateway()
          }
          if (cloudDeviceDeactivated) {
            await cloud.executeDatabase(
              "UPDATE kinds SET is_active=1 WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s",
              deletedDeviceIdentity
            )
          }
        }
      },
    })
  } finally {
    if (remoteDockerStopped) {
      await runTimedStage('resume-offline-device', () => cloud.resumeRemoteDockerExecutor())
    }
  }
}
