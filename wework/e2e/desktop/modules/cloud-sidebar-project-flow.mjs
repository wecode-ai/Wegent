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
import { reloadMainWindow, waitForControlValue } from './workspace-flows.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { observeWithoutCloudWorkLoading } from './cloud-device-lifecycle-flow.mjs'

async function verifyProjectDeviceVisibility(control, projectId, targetPath) {
  const selectDevice = () =>
    control.command('clickWhenEnabled', '[data-testid="cloud-work-select-' + CLOUD_DEVICE_ID + '"]')
  const toggle = `[data-testid="show-device-projects-${CLOUD_DEVICE_ID}"]`
  const row = `project-row-${projectId}`
  const card = `cloud-work-project-${projectId}`
  const shown = snapshot => snapshot.testIds.includes(row) && snapshot.testIds.includes(card)
  const hidden = snapshot =>
    snapshot.text.includes('Same Path Local Workspace') &&
    !snapshot.testIds.includes(row) &&
    !snapshot.testIds.includes(card) &&
    !snapshot.text.includes(targetPath)

  await waitForSnapshot(control, shown, 'Expected the edited cloud project in both lists')
  await selectDevice()
  await control.command('clickWhenEnabled', toggle + '[aria-checked="true"]')
  await control.command('waitFor', toggle + '[aria-checked="false"]')
  await waitForSnapshot(
    control,
    hidden,
    'Hiding cloud projects must preserve the same-path local project'
  )
  await reloadMainWindow(control, 'Could not reload after hiding cloud projects')
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await selectDevice()
  await control.command('waitFor', toggle + '[aria-checked="false"]')
  await waitForSnapshot(control, hidden, 'The cloud device selection did not survive reload')
  await control.command('clickWhenEnabled', toggle)
  await waitForSnapshot(control, shown, 'The edited cloud project did not return to both lists')
  await control.command('waitFor', '[data-testid="cloud-work-projects-section"]', {
    text: targetPath,
  })
}

export async function verifyCloudSidebarGitClone(control, workspacePath, homePath, projectId) {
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
  await control.command('clickWhenEnabled', '[data-testid="project-create-location-back"]')
  await control.command('clickWhenEnabled', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="remote-project-git-form"]', { visible: true })
  for (const [field, expected] of [
    ['url', workspacePath],
    ['parent', parentPath],
    ['branch', 'invalid..branch'],
  ]) {
    assert.equal(
      await control.command('getValue', '[data-testid="remote-project-git-' + field + '-input"]'),
      expected,
      'Returning to the cloud project discarded the Git ' + field
    )
  }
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
  await verifyProjectDeviceVisibility(control, projectId, targetPath)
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
  const siblingInitialName = 'cloud-sibling-before-edit'
  const siblingUpdatedName = 'Cloud sibling incremental'
  const legacyProjectName = 'Legacy Pre-Upgrade Project'
  const legacyHostId = 'legacy-deleted-cloud-host'
  const legacyMirrorId = `wegent-remote:${legacyHostId}:%2Fsrv%2Flegacy-pre-upgrade`
  const adminUnscopedLegacyName = 'Admin Unscoped Legacy Project'
  const adminUnscopedLegacyHostId = 'admin-unscoped-legacy-host'
  const adminUnscopedLegacyMirrorId = `wegent-remote:${adminUnscopedLegacyHostId}:%2Fsrv%2Fadmin-unscoped-legacy`
  const user = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
    headers: { Authorization: `Bearer ${cloud.authToken}` },
  })
  const deletedDeviceIdentity = [user.id, 'default', CLOUD_DEVICE_ID]
  const legacyDeletedDeviceIdentity = [user.id, 'default', legacyHostId]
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
      join(cloud.remoteDockerExecutorEnv.HOME, '.wegent', 'workspace', 'projects'),
      'The blank Docker project picker did not default to the data volume'
    )
    await control.command('fill', '[data-testid="device-folder-name-input"]', {
      value: offlineProjectName,
    })
    await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
    await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
      text: offlineProjectName,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })

    // Create a uniquely named sibling project on CLOUD_DEVICE_ID so same-device incremental sync
    // can target its exact sidebar row deterministically.
    await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]')
    await control.command('click', '[data-testid="project-create-remote-option"]')
    await control.command('waitFor', '[data-testid="standalone-remote-device-select"]')
    await control.command('select', '[data-testid="standalone-remote-device-select"]', {
      value: CLOUD_DEVICE_ID,
    })
    await control.command('clickWhenEnabled', '[data-testid="remote-project-source-blank"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForControlValue(
      control,
      '[data-testid="device-folder-path-input"]',
      homePath,
      'The blank cloud sibling project picker did not load the cloud executor home'
    )
    await control.command('fill', '[data-testid="device-folder-name-input"]', {
      value: siblingInitialName,
    })
    await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
    await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
      text: siblingInitialName,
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
        const siblingCloudMirror = cloudMirrors.find(
          project =>
            project.label === siblingInitialName ||
            project.remotePath?.endsWith(`/${siblingInitialName}`)
        )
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
          cloudMirrors.length >= 2 &&
          cloudMirrors.every(project => Boolean(project.accountScope)) &&
          editedCloudMirror &&
          siblingCloudMirror &&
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
              deletedProjectId,
              cloudMirrors,
              editedCloudMirror,
              siblingCloudMirror,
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
  await runTimedStage('same-device-incremental-sync', async () => {
    const siblingId = await waitForE2ECondition(
      async () => {
        const id = await findProjectIdByRowText(control, siblingInitialName)
        return id ? { ok: true, value: id } : { ok: false, detail: 'sibling project row not found' }
      },
      DEFAULT_STEP_TIMEOUT_MS,
      `Could not resolve sibling project ${siblingInitialName} on the same cloud device`
    )
    await control.command('hover', `[data-testid="project-row-${siblingId}"]`)
    await control.command('click', `[data-testid="project-menu-${siblingId}"]`)
    await control.command(
      'waitFor',
      `[data-testid="project-menu-${siblingId}"][aria-expanded="true"]`,
      {
        stableMs: COMPOSER_READY_STABILITY_MS,
      }
    )
    await control.command(
      'clickWhenEnabled',
      `[data-testid="edit-project-${siblingId}"], [data-testid="rename-project-${siblingId}"]`
    )
    await control.command(
      'waitFor',
      '[data-testid="local-project-edit-dialog"], [data-testid="rename-project-input"]',
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    if (snapshot.testIds.includes('local-project-edit-dialog')) {
      await control.command('fill', '[data-testid="local-project-name-input"]', {
        value: siblingUpdatedName,
      })
      await control.command('clickWhenEnabled', '[data-testid="save-local-project-button"]')
      await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', {
        visible: false,
      })
    } else {
      await control.command('waitFor', '[data-testid="rename-project-input"]')
      await control.command('fill', '[data-testid="rename-project-input"]', {
        value: siblingUpdatedName,
      })
      await control.command('clickWhenEnabled', '[data-testid="confirm-rename-project-button"]')
      await control.command('waitFor', '[data-testid="rename-project-input"]', {
        visible: false,
      })
    }

    await waitForE2ECondition(
      async () => {
        const state = await readProjectState(executorHome)
        const remoteProjects = state['remote-projects'] ?? []
        const preservedPrimary = remoteProjects.find(
          project => project.id === initialState.editedCloudMirror.id
        )
        const updatedSibling = remoteProjects.find(
          project =>
            project.hostId === CLOUD_DEVICE_ID &&
            project.id !== initialState.editedCloudMirror.id &&
            project.label === siblingUpdatedName
        )
        const primaryStillPinned = (state['pinned-project-ids'] ?? []).includes(
          initialState.editedCloudMirror.id
        )
        const primaryStillOrdered = (state['project-order'] ?? []).includes(
          initialState.editedCloudMirror.id
        )
        const { pinnedText, combinedText } = await readSidebarProjectsText(control)
        const primaryVisibleInPinned = hasText(pinnedText, deletedProjectName)
        const siblingVisible = hasText(combinedText, siblingUpdatedName)
        if (
          preservedPrimary &&
          updatedSibling &&
          primaryStillPinned &&
          primaryStillOrdered &&
          primaryVisibleInPinned &&
          siblingVisible
        ) {
          return { ok: true, value: state }
        }
        return {
          ok: false,
          detail: `preservedPrimary=${Boolean(preservedPrimary)} updatedSibling=${Boolean(updatedSibling)} primaryStillPinned=${primaryStillPinned} primaryStillOrdered=${primaryStillOrdered} primaryVisibleInPinned=${primaryVisibleInPinned} siblingVisible=${siblingVisible}`,
        }
      },
      DEFAULT_STEP_TIMEOUT_MS,
      'Incremental update of a sibling project on the same cloud device corrupted the pinned sibling mirror'
    )
  })
  const postIncrementalState = await readProjectState(executorHome)
  const deletedMirrorIds = new Set(
    (postIncrementalState['remote-projects'] ?? [])
      .filter(project => project.hostId === CLOUD_DEVICE_ID)
      .map(project => project.id)
  )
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
        let legacyDeletedRowInserted = false
        try {
          await runTimedStage('device-discovery-failure', async () => {
            // Seed a real soft-deleted Device record for the pre-upgrade legacy host owned by user.id.
            await cloud.executeDatabase(
              "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES (%s, 'Device', %s, %s, %s, 0, NOW(), NOW())",
              [
                user.id,
                legacyHostId,
                'default',
                JSON.stringify({
                  spec: {
                    deviceType: 'cloud',
                    displayName: 'Legacy Deleted Cloud',
                    bindShell: 'claudecode',
                  },
                }),
              ]
            )
            legacyDeletedRowInserted = true

            // Stop only the fast Rust HTTP gateway (~2s restart vs ~35s Python/Celery restart).
            await cloud.stopRustGateway()
            gatewayStopped = true

            // Seed both pre-upgrade unscoped legacy mirrors (no accountScope, no device cache)
            // during this single desktop restart: legacyMirrorId has a real soft-deleted Device
            // row for user.id, while adminUnscopedLegacyMirrorId has no deletion record and must
            // survive both user.id's prune and the cache-less switch to otherUser.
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
                  {
                    id: adminUnscopedLegacyMirrorId,
                    hostId: adminUnscopedLegacyHostId,
                    remotePath: '/srv/admin-unscoped-legacy',
                    label: adminUnscopedLegacyName,
                    roots: ['/srv/admin-unscoped-legacy'],
                  },
                ]
                state['project-order'] = [
                  legacyMirrorId,
                  adminUnscopedLegacyMirrorId,
                  ...(state['project-order'] ?? []).filter(
                    id => id !== legacyMirrorId && id !== adminUnscopedLegacyMirrorId
                  ),
                ]
                state['pinned-project-ids'] = [
                  legacyMirrorId,
                  adminUnscopedLegacyMirrorId,
                  ...(state['pinned-project-ids'] ?? []).filter(
                    id => id !== legacyMirrorId && id !== adminUnscopedLegacyMirrorId
                  ),
                ]
                state['thread-project-assignments'] = {
                  ...(state['thread-project-assignments'] ?? {}),
                  'e2e-deleted-cloud-thread': { projectId: initialState.editedCloudMirror.id },
                  'e2e-deleted-legacy-thread': { projectId: legacyMirrorId },
                  'e2e-admin-legacy-thread': { projectId: adminUnscopedLegacyMirrorId },
                }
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
                const assignments = state['thread-project-assignments'] ?? {}
                const deletedThreadRemains = Boolean(
                  assignments['e2e-deleted-cloud-thread'] ||
                  assignments['e2e-deleted-legacy-thread']
                )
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
                  !deletedThreadRemains &&
                  offlineKept &&
                  localKept
                ) {
                  return { ok: true, value: state }
                }
                return {
                  ok: false,
                  detail: `deletedRemains=${deletedRemains} orderRemains=${deletedOrderRemains} pinRemains=${deletedPinRemains} activeDeleted=${activeDeleted} selectedDeleted=${selectedDeleted} deletedThreadRemains=${deletedThreadRemains} offlineKept=${offlineKept} localKept=${localKept}`,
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
            // Switch to the brand-new second account (zero scoped device/work cache), then stop
            // the fast Rust gateway before reloading so device discovery fails on first boot for
            // the switched account: previous-account scoped projects must still stay hidden.
            await control.command('setCloudSessionToken', 'body', {
              value: otherLogin.access_token,
            })
            await cloud.stopRustGateway()
            gatewayStopped = true
            await reloadMainWindow(
              control,
              'The Wework WebView did not reconnect after switching to the second account'
            )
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
                return inventory === 'unavailable'
                  ? { ok: true, value: snapshot }
                  : { ok: false, detail: `otherUser deviceInventory=${inventory ?? 'missing'}` }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Switched account did not report unavailable deviceInventory while gateway was stopped'
            )
            await control.command('waitFor', '[data-testid="runtime-project-sortable-list"]', {
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })
            const { combinedText: offlineOtherSidebarText } = await readSidebarProjectsText(control)
            assert.equal(
              hasText(offlineOtherSidebarText, offlineProjectName),
              false,
              'Previous account scoped remote project leaked into switched account sidebar during device discovery failure'
            )
            assert.equal(
              hasText(offlineOtherSidebarText, samePathLocalName),
              true,
              'Local workspace disappeared after switching accounts during device discovery failure'
            )

            await control.command('navigate', 'body', { value: '/cloud-work' })
            await control.command('waitFor', '[data-testid="cloud-work-devices-retry"]', {
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            })
            await cloud.startRustGateway()
            gatewayStopped = false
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
                if (inventory === 'empty' || inventory === 'available') {
                  return { ok: true, value: snapshot }
                }
                return { ok: false, detail: `otherUser deviceInventory=${inventory ?? 'missing'}` }
              },
              WORKBENCH_READY_TIMEOUT_MS,
              'Switched account did not finish authoritative cloud device discovery'
            )
            await observeWithoutCloudWorkLoading(
              control,
              { selector: 'body', label: 'cloud-work-revisit-empty' },
              async () => {
                await control.command('navigate', 'body', { value: '/cloud-work' })
                await control.command('waitFor', '[data-testid="cloud-work-projects-empty"]', {
                  stableMs: COMPOSER_READY_STABILITY_MS,
                  timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
                })
                const afterSnapshot = await readWorkbenchDebugSnapshot(control)
                const afterInventory = afterSnapshot.workbench?.cloudWorkStatus?.deviceInventory
                assert.ok(
                  afterInventory === 'empty' || afterInventory === 'available',
                  `Cloud Work revisit reverted deviceInventory to ${afterInventory ?? 'missing'}`
                )
              }
            )
            await control.command('navigate', 'body', { value: '/' })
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
              hasText(otherSidebarText, adminUnscopedLegacyName),
              false,
              'Previous account unscoped legacy project leaked into the switched account sidebar'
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
            const preservedUnscopedLegacy = (stateAfterSwitch['remote-projects'] ?? []).find(
              project => project.id === adminUnscopedLegacyMirrorId
            )
            assert.ok(
              preservedUnscopedLegacy,
              'Cache-less cross-account switch pruned an unscoped legacy mirror belonging to another account'
            )
            assert.equal(
              preservedUnscopedLegacy.accountScope,
              undefined,
              'Cache-less cross-account switch adopted another account unscoped legacy mirror'
            )
            assert.equal(
              (stateAfterSwitch['pinned-project-ids'] ?? []).includes(adminUnscopedLegacyMirrorId),
              true,
              'Cache-less cross-account switch removed pin state of another account unscoped legacy mirror'
            )
            assert.equal(
              stateAfterSwitch['thread-project-assignments']?.['e2e-admin-legacy-thread']
                ?.projectId,
              adminUnscopedLegacyMirrorId,
              'Cache-less cross-account switch removed thread assignment of another account unscoped legacy mirror'
            )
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
          if (legacyDeletedRowInserted) {
            await cloud.executeDatabase(
              "DELETE FROM kinds WHERE user_id=%s AND kind='Device' AND namespace=%s AND name=%s",
              legacyDeletedDeviceIdentity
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
