import { openSidebarTools, closeSidebarTools } from './sidebar-tools.mjs'
import {
  runtimeProjectUiId,
  standaloneRuntimeProjectKey,
} from '../../../../packages/chat-core/src/runtime-project.ts'
import { clickDrawerWithNativeMouse } from './project-create-test-utils.mjs'
import { createDesktopScenario as createSubagentInterruption } from '../scenarios/streaming-subagent-interruption.scenario.mjs'
import { waitForRestoredTranscript } from './transcript-restoration.mjs'
import { resumeBrowserTaskHistory } from '../scenarios/browser-history-resume-regression.mjs'
import { waitForCompletedOwnerTaskThread } from './runtime-task-evidence.mjs'
import { createDesktopScenario as createGoalStateSync } from '../scenarios/goal-state-sync.scenario.mjs'
import {
  assertLateGuidanceReceipt,
  createGuidanceStory,
} from '../scenarios/native-guidance.scenario.mjs'
import { createDesktopScenario as createArchivedForkCleanup } from '../scenarios/archived-fork-cleanup.scenario.mjs'
import { createDesktopScenario as createArchivedWorktreeCleanup } from '../scenarios/archived-worktree-cleanup.scenario.mjs'
import { createGoalResumeRouteStory } from '../scenarios/goal-resume-route.scenario.mjs'
import { createGoalStreamOrderStory } from '../scenarios/goal-stream-order.scenario.mjs'
import { createDesktopScenario as createGoalNativeCommand } from '../scenarios/goal-native-command.scenario.mjs'
import { createGoalConcurrencyVerification } from './runtime-goal-concurrency.mjs'
import { createGoalAdmissionRecovery } from './goal-admission-recovery.mjs'
import { createConcurrencyExecutionVerification } from './runtime-concurrency-execution.mjs'
import { createBoardRefreshVerification } from './board-refresh-isolation.mjs'
import { createDesktopScenario as createMcpResumeRecovery } from '../scenarios/mcp-resume-recovery.scenario.mjs'
import { createDesktopScenario as createMcpApps } from '../scenarios/mcp-apps.scenario.mjs'
import { createDesktopScenario as createInputAnswerPersistence } from '../scenarios/runtime-input-answer-persistence.scenario.mjs'
import { createDesktopScenario as createPlatformTaskContinuation } from '../scenarios/platform-task-continuation.scenario.mjs'
import { createLoadedCompactionProfileVerification } from '../scenarios/loaded-compaction-profile.mjs'
import { createInterruptedCompactionScenario } from '../scenarios/interrupted-context-compaction.mjs'
import { createDesktopScenario as createOverloadRecovery } from '../scenarios/model-overload-recovery.scenario.mjs'
import { createDesktopScenario as createSubagentCommandApproval } from '../scenarios/subagent-command-approval.scenario.mjs'
import { createDesktopScenario as createSubagentMcpApproval } from '../scenarios/subagent-mcp-approval.scenario.mjs'
import { createDesktopScenario as createInboxCommandApproval } from '../scenarios/inbox-command-approval.scenario.mjs'
import { createRateLimitStory } from '../scenarios/executor-retry-status.scenario.mjs'
import { createDesktopScenario as createSseScenario } from '../scenarios/model-sse-parsing.scenario.mjs'
import { createDesktopScenario as createInitialGoalImage } from '../scenarios/initial-goal-image.scenario.mjs'
import { createDesktopScenario as createPasteImageSend } from '../scenarios/paste-image-send.scenario.mjs'
import { assertMatrixReports } from './model-matrix-audit.mjs'
import { access, readFile, rename } from 'node:fs/promises'
import { verifyRiskyCommandApproval } from './risky-command-approval-flow.mjs'
import { verifyPluginUpgrade } from './plugin-upgrade-flow.mjs'
import { verifyCreatorAuthenticationToolkit } from './plugin-flows.mjs'
import { assertMovedProject, moveTaskToProject } from './task-project-move.mjs'
import { createTemporaryChatFilePreview } from './temporary-chat-file-preview.mjs'
import { verifyProjectMenuAttachment } from '../scenarios/temporary-chat.scenario.mjs'
import { basename, dirname } from 'node:path'

import { verifyShortConversationLayout } from './conversation-layout.mjs'

import {
  verifyForegroundGuidanceScroll,
  verifyLastUserMessageEdit,
} from './conversation-navigation.mjs'

import {
  setMatrixUpstreamProtocol,
  verifyCloudProjectFlow,
  verifyConnectedModelsOnLocalExecution,
  verifyModelProtocolMatrix,
  verifyRetryFailureRestoration,
} from './desktop-build-flows.mjs'

import { WORKTREE_CHECKPOINTS, verifyCloudWorktreeCheckpoint } from './cloud-worktree-flows.mjs'
import { verifyCloudDeviceLifecycleFlow } from './cloud-device-lifecycle-flow.mjs'
import {
  verifyCloudSidebarGitClone,
  verifyDeletedCloudDeviceProjectPruning,
  verifyGitCloneDeviceRecovery,
} from './cloud-sidebar-project-flow.mjs'
import { verifyGitCloneRecovery } from './git-clone-recovery-flow.mjs'
import { verifyCloudFileAccessOutsideWorkspace } from './workspace-file-access-flow.mjs'
import { verifyCloudFileChunkIntegrity } from './workspace-file-chunks-flow.mjs'
import { verifyCloudGitReview } from './workspace-git-review-flow.mjs'
import { verifyCloudConversationMenu } from './conversation-menu-flow.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { signInDesktopCloud } from './desktop-cloud-login.mjs'
import { handleEmptyReplyPrediction, readRequestBody } from './response-protocol.mjs'
import {
  createCloudAttachmentVerification,
  readCloudProjectTask,
  verifyCloudWorkspacePathMentions,
} from './cloud-attachment-flow.mjs'

import {
  verifyActiveGoalIdleUnreadLifecycle,
  verifyBusyTurnGoalHandoff,
  verifyCloudGoalRestartRecoveryLifecycle,
  verifyGoalRestartRecoveryLifecycle,
  verifyMissingGoalSnapshotReconciliation,
  verifyTaskSupervisorLifecycle,
} from './goal-flows.mjs'

import { verifyPastedZipAttachment } from './path-attachment-flows.mjs'
import {
  cloudCancellationTransport,
  verifyPreDispatchCancellation,
} from './pre-dispatch-cancellation.mjs'

import {
  verifyAnthropicEmptyResponseRecovery,
  verifyConversationSendAndQueue,
  verifyConversationTurnRecovery,
  verifyModelProxyRestartRecovery,
} from './resilience-flows.mjs'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  REMOTE_DOCKER_DEVICE_ID,
  CLOUD_EXECUTION_MODEL_PROTOCOL_MATRIX_CASES,
  LOCAL_MODEL_CASES,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  PLUGIN_CREATOR_COMPLETION_TEXT,
  PLUGIN_CREATOR_PROMPT,
  DEFAULT_STEP_TIMEOUT_MS,
  SELECTED_DESKTOP_SEGMENT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  createSingleRootLocalProject,
  FRESH_CHAT_PROMPT,
  FRESH_CHAT_COMPLETION_TEXT,
  fetchJson,
  join,
  mkdir,
  resultDir,
  runChecked,
  selectE2EModel,
  writeFile,
  withTimeout,
} from './shared.mjs'

import { verifyBackgroundCompletionRestore } from './task-state-flows.mjs'

import {
  openTaskBrowser,
  verifyAttachmentComposerClearsOnSubmit,
  verifyAttachmentOnlySidebarLifecycle,
  verifyBackgroundTaskWindowLifecycle,
} from './window-attachment-flows.mjs'

import {
  captureVerificationScreenshot,
  currentRuntimeTaskFromDebugSnapshot,
  waitForControlValue,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const CLOUD_CHECKPOINTS = [
  'cloud-project-creation',
  'cloud-device-lifecycle',
  'plugin-auto-update',
  'plugin-workspace-publication',
  'model-routing',
  'core-task-flow',
  'cloud-git-worktree',
  ...WORKTREE_CHECKPOINTS,
  'window-lifecycle',
  'goal-lifecycle',
  'supervisor-lifecycle',
  'resilience',
  'conversation-state',
  'workspace-attachments',
  'browser-multi-tabs',
  'embedded-browser',
  'connector-oauth',
]

async function verifyCloudLateGuidance(cloudEnvironment, address) {
  await withCloudRuntimeRequest(cloudEnvironment, async (_request, requestAck) => {
    const ack = await requestAck(
      'runtime.tasks.guidance',
      { address, message: 'too late' },
      address.deviceId
    )
    assert.equal(ack.ok, false)
    assert.equal(ack.error?.code, 'no_active_turn')
    assertLateGuidanceReceipt(ack.error?.details?.guidanceReceipt, address.taskId)
  })
}

export async function createCloudProjectFixture(
  control,
  workspacePath,
  modelId = DEFAULT_MODEL_ID,
  modelLabel = DEFAULT_MODEL_LABEL
) {
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const remoteDialogSnapshot = JSON.parse(
    await control.command('snapshot', '[data-testid="standalone-folder-project-dialog"]')
  )
  if (!remoteDialogSnapshot.testIds.includes('standalone-remote-device-select')) {
    await control.command('clickIfPresent', '[data-testid="refresh-remote-devices-button"]')
  }
  await control.command('waitFor', '[data-testid="standalone-remote-device-select"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: CLOUD_DEVICE_ID,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-existing"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    join(resultDir, 'cloud-executor-home'),
    'The cloud checkpoint folder picker did not load the remote executor home'
  )
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    workspacePath,
    'The cloud checkpoint folder picker did not retain the workspace path'
  )
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const selectedWorkspace = project =>
    project?.config?.execution?.deviceId === CLOUD_DEVICE_ID &&
    project.config?.workspace?.localPath?.replace(/\/+$/, '') === workspacePath.replace(/\/+$/, '')
  // The registered workspace can reach the sidebar before pane selection settles.
  const projectUiId = String(
    runtimeProjectUiId({
      stateDeviceId: CLOUD_DEVICE_ID,
      key: standaloneRuntimeProjectKey(workspacePath),
    })
  )
  const projectRowSelector = `[data-testid="project-row-${projectUiId}"]`
  const projectTitle = await control.command(
    'waitFor',
    `${projectRowSelector} [data-testid="project-title-${projectUiId}"]`,
    {
      text: basename(workspacePath),
      stableMs: COMPOSER_READY_STABILITY_MS * 2,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    }
  )
  assert.equal(projectTitle, basename(workspacePath), 'The cloud checkpoint project title changed')
  await openCloudProjectConversation(control, projectRowSelector, modelId, modelLabel)
  await waitForWorkbenchDebugState(
    control,
    ({ workbench }) => {
      const project = workbench?.currentProject
      return (
        String(project?.id) === projectUiId &&
        selectedWorkspace(project) &&
        workbench.currentRuntimeTask === null
      )
    },
    `The cloud checkpoint project was not selected for ${CLOUD_DEVICE_ID}:${workspacePath}`,
    WORKBENCH_READY_TIMEOUT_MS
  )
  return {
    composerSelector: ACTIVE_COMPOSER_SELECTOR,
    projectUiId,
    projectRowSelector,
  }
}

export async function openCloudProjectConversation(
  control,
  projectRowSelector,
  modelId = DEFAULT_MODEL_ID,
  modelLabel = DEFAULT_MODEL_LABEL
) {
  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectE2EModel(
    control,
    modelId,
    modelLabel,
    ACTIVE_WORKBENCH_SELECTOR + '[data-active-workbench-pane="true"]'
  )
}

export async function openRuntimeProjectEditor(control, projectId) {
  await control.command('hover', `[data-testid="project-row-${projectId}"]`)
  await control.command('click', `[data-testid="project-menu-${projectId}"]`)
  await control.command(
    'waitFor',
    `[data-testid="project-menu-${projectId}"][aria-expanded="true"]`,
    { stableMs: COMPOSER_READY_STABILITY_MS }
  )
  await control.command(
    'clickWhenEnabled',
    `[data-testid="edit-project-${projectId}"], [data-testid="rename-project-${projectId}"]`
  )
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]')
}

async function verifyCloudProjectCreationSources(
  control,
  workspacePath,
  cloudEnvironment,
  restartDesktopApp,
  executorHome
) {
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  const homePath = cloudEnvironment.remoteExecutorEnv.WEGENT_EXECUTOR_HOME
  const ownerProjectState = join(homePath, 'runtime-work', 'project-state.json')
  const localProjectState = join(executorHome, 'runtime-work', 'project-state.json')
  // Create the same-path local workspace before seeding the ambiguous historical local alias.
  await createSingleRootLocalProject(control, homePath, 'Same Path Local Workspace')
  await cloudEnvironment.createOfflineLocalSidebarAlias()

  const createProjectAndSnapshotRows = async (sourceTestId, deviceId = CLOUD_DEVICE_ID) => {
    const previousRows = new Set(
      JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
        testId.startsWith('project-row-')
      )
    )
    await control.command('click', '[data-testid="projects-create-button"]')
    await control.command('click', '[data-testid="project-create-remote-option"]')
    await control.command('waitFor', '[data-testid="standalone-remote-device-select"]')
    await control.command('select', '[data-testid="standalone-remote-device-select"]', {
      value: deviceId,
    })
    await control.command('clickWhenEnabled', `[data-testid="${sourceTestId}"]`, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    return previousRows
  }

  const blankRows = await createProjectAndSnapshotRows('remote-project-source-blank')
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    homePath,
    'The blank cloud project picker did not load the remote executor home'
  )
  await control.command('fill', '[data-testid="device-folder-name-input"]', {
    value: 'cloud-blank-project',
  })
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  const blankProjectRow = await waitForStableCloudProjectRow(
    control,
    blankRows,
    'Creating a blank cloud project did not add it to the sidebar'
  )
  const projectId = blankProjectRow.slice('project-row-'.length)
  await openRuntimeProjectEditor(control, projectId)
  await control.command('waitFor', '[data-testid="add-local-project-folders"]', { enabled: true })
  assert.equal(
    Number(
      await control.command('getElementCount', '[data-testid="project-folders-upgrade-hint"]')
    ),
    0,
    'A capable owning runtime must retain folder editing without an upgrade hint'
  )
  await control.command('fill', '[data-testid="local-project-name-input"]', {
    value: 'Cloud edited project',
  })
  await control.command('click', '[data-testid="add-local-project-folders"]')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]')
  await control.command('fill', '[data-testid="device-folder-path-input"]', { value: homePath })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  await control.command('click', '[data-testid="make-primary-root-1"]')
  await control.command('click', '[data-testid="local-project-settings-ai-tab"]')
  await control.command('waitFor', '[data-testid="local-project-instructions-input"]', {
    enabled: true,
  })
  assert.equal(
    Number(
      await control.command('getElementCount', '[data-testid="project-ai-settings-upgrade-hint"]')
    ),
    0,
    'A capable owning runtime must retain AI editing without an upgrade hint'
  )
  await control.command('fill', '[data-testid="local-project-instructions-input"]', {
    value: 'Cloud project instructions survive restart.',
  })
  await control.command('click', '[data-testid="local-project-settings-quick-phrases-tab"]')
  await control.command('click', '[data-testid="local-project-add-quick-phrase-button"]')
  await control.command('fill', '[data-testid="local-project-quick-phrase-title-input"]', {
    value: 'Cloud review',
  })
  await control.command('fill', '[data-testid="local-project-quick-phrase-content-input"]', {
    value: 'Review the cloud project changes.',
  })
  await control.command('click', '[data-testid="local-project-quick-phrase-save-button"]')
  await control.command('click', '[data-testid="local-project-settings-plugins-tab"]')
  await control.command('waitFor', '[data-testid="local-project-plugin-search"]', { enabled: true })
  await control.command('waitFor', '[data-testid="local-project-plugins-loading"]', {
    visible: false,
  })
  assert.equal(
    Number(
      await control.command('getElementCount', '[data-testid="project-plugins-upgrade-hint"]')
    ),
    0,
    'A real capable cloud runtime must advertise or confirm project plugin support'
  )
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="local-project-edit-dialog"] [role="alert"]'
      )
    ),
    0,
    'The cloud project plugin tab failed to read inventory from its owning executor'
  )
  await control.command('clickWhenEnabled', '[data-testid="save-local-project-button"]')
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', { visible: false })
  await control.command('waitFor', `[data-testid="project-row-${projectId}"]`, {
    text: 'Cloud edited project',
  })
  const savedStateDeadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  let state
  let saved
  while (Date.now() < savedStateDeadline) {
    state = JSON.parse(await readFile(ownerProjectState, 'utf8'))
    saved = Object.values(state['local-projects'] || {}).find(
      project => project.name === 'Cloud edited project'
    )
    if (saved?.aiSettings?.instructions === 'Cloud project instructions survive restart.') break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(saved, 'Cloud project settings were not saved to the owning executor')
  assert.equal(saved.aiSettings.instructions, 'Cloud project instructions survive restart.')
  assert.equal(saved.aiSettings.quickPhrases[0].title, 'Cloud review')
  assert.deepEqual(
    state['project-writable-roots'][saved.id].map(root => root.path),
    [homePath, join(homePath, 'cloud-blank-project')]
  )
  const mirrorDeadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  let mirror
  while (Date.now() < mirrorDeadline) {
    const localState = JSON.parse(await readFile(localProjectState, 'utf8'))
    mirror = localState['remote-projects']?.find(project => project.projectKey === saved.id)
    if (mirror?.label === saved.name) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(mirror, 'The confirmed owner save did not reach the local IPC sidebar')
  assert.equal(mirror.label, saved.name)
  assert.equal(mirror.hostId, CLOUD_DEVICE_ID)
  assert.deepEqual(mirror.roots, [homePath, join(homePath, 'cloud-blank-project')])
  assert.equal(mirror.aiSettings.instructions, saved.aiSettings.instructions)
  assert.deepEqual(mirror.aiSettings.quickPhrases, saved.aiSettings.quickPhrases)
  await restartDesktopApp()
  await control.command('waitFor', `[data-testid="project-row-${projectId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    text: 'Cloud edited project',
  })
  const restartedLocalState = JSON.parse(await readFile(localProjectState, 'utf8'))
  const restartedMirror = restartedLocalState['remote-projects'].find(
    project => project.id === mirror.id
  )
  assert.deepEqual(restartedMirror, mirror, 'Restart changed the stable sidebar mirror')
  await openRuntimeProjectEditor(control, projectId)
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-name-input"]'),
    'Cloud edited project'
  )
  await control.command('click', '[data-testid="local-project-settings-ai-tab"]')
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-instructions-input"]'),
    'Cloud project instructions survive restart.'
  )
  await control.command('click', '[data-testid="local-project-settings-quick-phrases-tab"]')
  await control.command('waitFor', '[data-testid="local-project-settings-quick-phrases-panel"]', {
    text: 'Cloud review',
  })
  await control.command('click', '[data-testid="close-local-project-edit-dialog"]')

  // The original folder remains the project key and is still a valid secondary root.
  assert.equal(saved.id, join(homePath, 'cloud-blank-project'))
  await openCloudProjectConversation(control, `[data-testid="project-row-${projectId}"]`)
  control.setScenario('fresh_chat')
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: FRESH_CHAT_PROMPT })
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: FRESH_CHAT_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await readCloudProjectTask(control, cloudEnvironment, homePath)

  await runChecked('git', ['rev-parse', '--is-inside-work-tree'], { cwd: workspacePath })
  const gitRows = await createProjectAndSnapshotRows('remote-project-source-git')
  await waitForControlValue(
    control,
    '[data-testid="remote-project-git-parent-input"]',
    homePath,
    'The Git cloud project form did not load the remote executor home'
  )
  await control.command('click', '[data-testid="remote-project-git-parent-browse"]')
  await control.command('waitFor', '[data-testid="device-folder-directory-list"]')
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  await waitForControlValue(
    control,
    '[data-testid="remote-project-git-parent-input"]',
    homePath,
    'The Git cloud project folder picker did not retain the selected parent directory'
  )
  await control.command('fill', '[data-testid="remote-project-git-url-input"]', {
    value: workspacePath,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
  const clonedProjectPath = join(homePath, basename(workspacePath))
  await waitForGitCloneProject(
    control,
    gitRows,
    clonedProjectPath,
    'Cloning a Git cloud project did not add it to the sidebar'
  )
  await runChecked('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: clonedProjectPath,
  })
  await verifyCloudSidebarGitClone(control, workspacePath, homePath, projectId)
  await verifyGitCloneDeviceRecovery(control, workspacePath, cloudEnvironment)

  const dockerRows = await createProjectAndSnapshotRows(
    'remote-project-source-git',
    REMOTE_DOCKER_DEVICE_ID
  )
  const parent = join(
    cloudEnvironment.remoteDockerExecutorEnv.HOME,
    '.wegent',
    'workspace',
    'projects'
  )
  await waitForControlValue(
    control,
    '[data-testid="remote-project-git-parent-input"]',
    parent,
    'Docker clone did not default to the mounted projects directory'
  )
  await control.command('fill', '[data-testid="remote-project-git-url-input"]', {
    value: workspacePath,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-git-submit"]')
  const clonePath = join(parent, basename(workspacePath))
  await waitForGitCloneProject(
    control,
    dockerRows,
    clonePath,
    'Docker clone did not open under the mounted directory'
  )
  await runChecked('git', ['rev-parse', '--verify', 'HEAD'], { cwd: clonePath })
  await verifyMissingTerminalDirectory(control, clonePath)
}

async function verifyMissingTerminalDirectory(control, path) {
  const id = runtimeProjectUiId({
    stateDeviceId: REMOTE_DOCKER_DEVICE_ID,
    key: standaloneRuntimeProjectKey(path),
  })
  await openCloudProjectConversation(control, '[data-testid="project-row-' + id + '"]')
  await waitForWorkbenchDebugState(
    control,
    ({ workbench }) =>
      workbench?.currentProject?.config?.workspace?.localPath === path &&
      workbench.currentProject.config.execution?.deviceId === REMOTE_DOCKER_DEVICE_ID,
    'The new conversation did not select the cloned Docker project',
    WORKBENCH_READY_TIMEOUT_MS
  )
  const saved = path + '-saved'
  await rename(path, saved)
  try {
    await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
    const message = await control.command('waitFor', '[data-testid="workspace-tool-error"]', {
      text: path,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.match(message, /项目目录不存在|project folder is missing/i)
  } finally {
    await rename(saved, path)
  }
  await control.command('clickWhenEnabled', '[data-testid="workspace-terminal-card"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="remote-terminal"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="workspace-tool-error"]', {
    visible: false,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="close-bottom-workspace-tab-button"]')
}

async function waitForStableCloudProjectRow(control, previousProjectRows, message) {
  const startedAt = Date.now()
  let candidate = null
  let candidateSince = 0
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const current = snapshot.testIds.filter(
      testId => testId.startsWith('project-row-') && !previousProjectRows.has(testId)
    )
    const projectRowTestId = current.length === 1 ? current[0] : null
    if (projectRowTestId !== candidate) {
      candidate = projectRowTestId
      candidateSince = Date.now()
    } else if (projectRowTestId && Date.now() - candidateSince >= COMPOSER_READY_STABILITY_MS * 2) {
      return projectRowTestId
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function waitForGitCloneProject(control, previousProjectRows, targetPath, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const projectAdded = snapshot.testIds.some(
      testId => testId.startsWith('project-row-') && !previousProjectRows.has(testId)
    )
    const clonePending = snapshot.testIds.includes('remote-project-git-form')
    const targetExists = await access(targetPath)
      .then(() => true)
      .catch(() => false)
    if (projectAdded && !clonePending && targetExists) {
      return snapshot
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(message)
}

async function verifyPluginWorkspacePublication({ cloudEnvironment, control, workspacePath }) {
  await openSidebarTools(control)
  await control.command('waitFor', '[data-testid="sidebar-cloud-connection-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await closeSidebarTools(control)
  let restoredBackendUrl = ''
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rawConnection = await control.command('getLocalStorageItem', 'body', {
      value: 'wework.cloudConnection',
    })
    restoredBackendUrl = JSON.parse(rawConnection || '{}').backendUrl || ''
    if (restoredBackendUrl === cloudEnvironment.backendUrl) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(
    restoredBackendUrl,
    cloudEnvironment.backendUrl,
    'Desktop cloud preferences did not replace the stale renderer connection'
  )

  const { composerSelector } = await createCloudProjectFixture(control, workspacePath)
  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('clickWhenEnabled', '[data-testid="plugins-create-button"]')
  await control.command('clickWhenEnabled', '[data-testid="plugins-create-plugin-option"]')
  const promptInput =
    '[data-testid="plugin-create-workspace"] [data-testid="plugin-create-prompt-input"]'
  await control.command('waitFor', promptInput, {
    visible: true,
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', promptInput, {
    value: PLUGIN_CREATOR_PROMPT,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-create-submit-button"]')
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: PLUGIN_CREATOR_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const taskAddress = await readCloudProjectTask(control, cloudEnvironment, workspacePath)
  const taskId = taskAddress.taskId
  const taskWorkspace = taskAddress.workspacePath
  await verifyCreatorAuthenticationToolkit(cloudEnvironment.remoteCodexHome, taskWorkspace)
  const pluginRoot = join(taskWorkspace, 'plugins', 'cloud-workspace-e2e')
  await mkdir(join(pluginRoot, '.codex-plugin'), { recursive: true })
  await mkdir(join(pluginRoot, 'skills', 'cloud-draft'), { recursive: true })
  await writeFile(
    join(pluginRoot, '.codex-plugin', 'plugin.json'),
    `${JSON.stringify(
      {
        name: 'cloud-workspace-e2e',
        version: '1.0.0',
        description: 'Cloud Plugin Creator Task workspace E2E',
        author: { name: 'Wework E2E' },
        skills: './skills/',
        interface: {
          displayName: 'Cloud Workspace E2E',
          shortDescription: 'Verifies Task workspace publication',
        },
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  await writeFile(
    join(pluginRoot, 'skills', 'cloud-draft', 'SKILL.md'),
    '---\nname: cloud-draft\ndescription: Verify Task workspace publication.\n---\n',
    'utf8'
  )

  const described = await cloudEnvironment.describePluginWorkspace(
    pluginRoot,
    taskWorkspace,
    taskId
  )
  assert.equal(described.status, 'ready')
  assert.equal(described.relativePath, 'plugins/cloud-workspace-e2e')
  await cloudEnvironment.restartCloudExecutor()

  const readyMarker = `[WEGENT_PLUGIN_RESULT]${JSON.stringify(described)}`
  await control.command('navigate', 'body', { value: '/' })
  const taskRowSelector = `[data-testid="runtime-local-task-row-${taskId}"]`
  await control.command('waitFor', taskRowSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', taskRowSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('fill', composerSelector, { value: readyMarker })
  await control.command('clickWhenEnabled', '[data-testid="send-message-button"]')
  await control.command('waitFor', '[data-testid="plugin-workspace-result"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-creator-publish-plugin"]')
  await control.command('waitFor', '[data-testid="plugin-share-intent-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const intentSnapshot = JSON.parse(
    await control.command('snapshot', '[data-testid="plugin-share-intent-dialog"]')
  )
  assert.ok(intentSnapshot.testIds.includes('plugin-share-intent-restricted'))
  assert.ok(intentSnapshot.testIds.includes('plugin-share-intent-enterprise'))
  assert.equal(
    intentSnapshot.testIds.some(testId => /organization|workspace|public/.test(testId)),
    false,
    'The share intent dialog exposed a third organization/public scope'
  )
  await control.command('click', '[data-testid="plugin-share-intent-continue"]')
  await control.command('waitFor', '[data-testid="plugin-share-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const [shareDialogBeforeSearch] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="plugin-share-dialog"]')
  )
  // User search excludes the signed-in owner, so seed a real eligible recipient.
  const recipient = await fetchJson(`${cloudEnvironment.backendUrl}/api/admin/users`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cloudEnvironment.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      user_name: `plugin-share-recipient-${process.pid}`,
      password: 'plugin-share-e2e-only',
      role: 'user',
      auth_source: 'password',
    }),
  })
  await control.command('fill', '[data-testid="plugin-share-search"]', {
    value: recipient.user_name,
  })
  await control.command(
    'waitFor',
    `[data-testid="plugin-share-search-results"] [data-testid="plugin-share-user-${recipient.id}"]`,
    { text: recipient.user_name, visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  const [shareDialogAfterSearch] = JSON.parse(
    await control.command('getElementMetrics', '[data-testid="plugin-share-dialog"]')
  )
  assert.ok(
    Math.abs(shareDialogAfterSearch.top - shareDialogBeforeSearch.top) <= 1,
    `Member search moved the centered dialog from ${shareDialogBeforeSearch.top}px to ${shareDialogAfterSearch.top}px`
  )
  assert.ok(
    Math.abs(shareDialogAfterSearch.height - shareDialogBeforeSearch.height) <= 1,
    `Member search changed the dialog height from ${shareDialogBeforeSearch.height}px to ${shareDialogAfterSearch.height}px`
  )
  await control.command('click', '[data-testid="plugin-share-back"]')
  await control.command('waitFor', '[data-testid="plugin-share-intent-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-share-intent-enterprise"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-share-intents.png')
  await control.command('click', '[data-testid="plugin-share-intent-continue"]')
  await control.command('waitFor', '[data-testid="plugin-publication-step-version"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-publication-version.png')
  await clickDrawerWithNativeMouse(
    '[data-testid="plugin-publication-overlay"]',
    '[data-testid="plugin-publication-drawer"]'
  )
  await control.command('waitFor', '[data-testid="plugin-publication-drawer"]', { visible: false })
  await control.command('waitFor', '[data-testid="plugin-creator-publish-plugin"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-creator-publish-plugin"]')
  await control.command('waitFor', '[data-testid="plugin-share-intent-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-share-intent-enterprise"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="plugin-share-intent-continue"]')
  await control.command('waitFor', '[data-testid="plugin-publication-step-version"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="plugin-publication-release-notes"]', {
    value: 'Exercise',
  })
  await control.command('fill', '[data-testid="plugin-publication-release-notes"]', {
    value: 'Exercise the immutable enterprise',
  })
  await control.command('fill', '[data-testid="plugin-publication-release-notes"]', {
    value: 'Exercise the immutable enterprise publication workflow.',
  })
  await control.command('clickWhenEnabled', '[data-testid="plugin-publication-next-risk"]')
  await control.command('fill', '[data-testid="plugin-publication-test-notes"]', {
    value: 'Desktop E2E',
  })
  await control.command('fill', '[data-testid="plugin-publication-test-notes"]', {
    value: 'Desktop E2E verified the personal plugin',
  })
  await control.command('fill', '[data-testid="plugin-publication-test-notes"]', {
    value: 'Desktop E2E verified the personal plugin and enterprise request flow.',
  })
  await control.command('fill', '[data-testid="plugin-publication-additional-notes"]', {
    value: 'Automated',
  })
  await control.command('fill', '[data-testid="plugin-publication-additional-notes"]', {
    value: 'Automated risk-step typing regression verified.',
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-publication-risk.png')
  await control.command('clickWhenEnabled', '[data-testid="plugin-publication-next-confirm"]')
  await control.command('waitFor', '[data-testid="plugin-publication-step-confirm"]', {
    text: 'Automated risk-step typing regression verified.',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-publication-confirm.png')
  await control.command('click', '[data-testid="plugin-publication-declaration"]')
  await control.command('clickWhenEnabled', '[data-testid="plugin-publication-submit"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="plugin-workspace-result"]', {
    text: '已提交审核',
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('waitFor', '[data-testid="plugins-workspace"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="plugins-search-input"]', {
    value: 'Cloud Workspace E2E',
  })
  await control.command('click', '[data-testid="plugins-distribution-tab-personal"]')
  await control.command('waitFor', '[data-testid^="plugin-marketplace-row-"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  const publishedRow = snapshot.testIds.find(testId => testId.startsWith('plugin-marketplace-row-'))
  assert.match(
    publishedRow ?? '',
    /^plugin-marketplace-row-\d+$/,
    'The result-card publication did not create a marketplace plugin row'
  )
  assert.ok(snapshot.text.includes('Cloud Workspace E2E'))
  await captureVerificationScreenshot(control, 'cloud-plugin-workspace-published.png')

  await control.command('click', `[data-testid="${publishedRow}"]`)
  await control.command('waitFor', '[data-testid^="plugin-publication-card-"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-personal-detail.png')
  await control.command('clickWhenEnabled', '[data-testid^="plugin-publication-view-progress-"]')
  await control.command('waitFor', '[data-testid="plugin-publication-progress-drawer"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-plugin-publication-submitted.png')

  // A direct CLI edit also only shares the cloud release. A newer workspace
  // remains a draft and must never be reported as the recipient's release.
  const pluginId = Number(publishedRow.split('-').at(-1))
  const sourceUrl = `${cloudEnvironment.backendUrl}/api/plugins/marketplace/${pluginId}`
  const headers = { Authorization: `Bearer ${cloudEnvironment.authToken}` }
  const before = await fetchJson(sourceUrl, { headers })
  const access = await fetchJson(`${sourceUrl}/access`, { headers })
  const manifestPath = join(pluginRoot, '.codex-plugin', 'plugin.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '2.0.0' }), 'utf8')
  const shared = await cloudEnvironment.publishPluginWorkspace(pluginRoot, taskWorkspace, taskId, {
    intent: 'restricted',
    sourcePluginId: pluginId,
    expectedAccessRevision: access.accessRevision,
    targets: [{ entityType: 'user', entityId: String(recipient.id) }],
  })
  assert.equal(shared.status, 'ready')
  assert.equal(shared.version, '2.0.0')
  assert.equal(shared.submissionId, undefined)
  const after = await fetchJson(sourceUrl, { headers })
  assert.equal(after.latestReleaseId, before.latestReleaseId)
  assert.equal(after.version, '1.0.0')
  const audience = await fetchJson(`${sourceUrl}/access`, { headers })
  assert.deepEqual(
    audience.targets.map(target => target.entityId),
    [String(recipient.id)]
  )
}

async function verifyCloudCheckpoint({
  app,
  appBundlePath,
  appIdentifier,
  cloudEnvironment,
  cloudHistorySearch,
  codexHome,
  control,
  desktopScenario,
  executorHome,
  electronUserDataDirectory,
  executorLogPath,
  restartDesktopApp,
  setPhase,
  workspacePath,
}) {
  const checkpoint = SELECTED_DESKTOP_SEGMENT
  assert.ok(checkpoint, 'Cloud checkpoint execution requires --segment')
  assert.ok(
    CLOUD_CHECKPOINTS.includes(checkpoint),
    `Desktop checkpoint "${checkpoint}" is not registered for cloud execution`
  )

  if (checkpoint === 'core-task-flow') {
    await verifyCloudProjectFlow(control, cloudEnvironment, restartDesktopApp, workspacePath)
    return
  }

  if (checkpoint === 'plugin-auto-update') {
    await verifyPluginUpgrade({
      cloudEnvironment,
      control,
      codexHome,
      pluginSyncObservation: desktopScenario.pluginSyncObservation,
      setPhase,
    })
    setPhase('cloud-plugin-auto-update-disable-codex-rpc')
    await cloudEnvironment.restartCloudExecutorWithoutCodexPluginRpc()
    setPhase('cloud-plugin-auto-update-fixtures')
    await cloudEnvironment.seedPluginAutoUpdateFixtures(6)
    setPhase('cloud-plugin-auto-update-release-push')
    console.log(
      '[plugin-auto-update] scheduling',
      JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).idleTasks
    )
    const completionDeadline = Date.now() + WORKBENCH_READY_TIMEOUT_MS
    let completionError = null
    while (Date.now() < completionDeadline) {
      try {
        await cloudEnvironment.assertPluginAutoUpdateComplete(codexHome, 6)
        completionError = null
        break
      } catch (error) {
        completionError = error
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (completionError) {
      console.log(
        '[plugin-auto-update] scheduling at failure',
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).idleTasks
      )
      throw new Error(
        'Published release events did not auto-update plugins outside the plugin page',
        { cause: completionError }
      )
    }
    setPhase('cloud-plugin-auto-update-without-codex-rpc')
    await cloudEnvironment.syncPluginAutoUpdatesToCloudDevice()
    try {
      await cloudEnvironment.assertPluginAutoUpdateComplete(cloudEnvironment.remoteCodexHome, 6)
    } catch (error) {
      console.error(
        '[plugin-auto-update] object storage transport',
        JSON.stringify(cloudEnvironment.pluginObjectStorage.transportEvents)
      )
      throw error
    }
    return
  }

  if (checkpoint === 'plugin-workspace-publication') {
    setPhase('cloud-plugin-workspace-publication')
    await verifyPluginWorkspacePublication({
      cloudEnvironment,
      control,
      workspacePath,
    })
    return
  }

  if (checkpoint === 'cloud-project-creation') {
    setPhase('cloud-project-creation-sources')
    await verifyCloudProjectCreationSources(
      control,
      workspacePath,
      cloudEnvironment,
      restartDesktopApp,
      executorHome
    )
    await verifyGitCloneRecovery(control, cloudEnvironment, setPhase)
    setPhase('cloud-deleted-device-project-pruning')
    await verifyDeletedCloudDeviceProjectPruning(
      control,
      cloudEnvironment,
      executorHome,
      cloudEnvironment.remoteExecutorEnv.WEGENT_EXECUTOR_HOME,
      restartDesktopApp
    )
    return
  }

  if (checkpoint === 'cloud-device-lifecycle') {
    setPhase('cloud-device-lifecycle')
    await verifyCloudDeviceLifecycleFlow(control, cloudEnvironment, () =>
      createCloudProjectFixture(control, workspacePath)
    )
    return
  }

  if (checkpoint === 'model-routing') {
    setPhase('local-connected-model-routing')
    await verifyConnectedModelsOnLocalExecution({
      control,
      cloudEnvironment,
      workspacePath,
      collectFailures: true,
      setCodexUpstreamProtocol: protocol => setMatrixUpstreamProtocol(codexHome, protocol),
    })
  }

  if (checkpoint === 'embedded-browser') {
    assert.ok(desktopScenario, 'embedded-browser requires its desktop scenario module')
    setPhase('cloud-task-browser')
    const { composerSelector } = await createCloudProjectFixture(control, workspacePath)
    control.setScenario('fresh_chat')
    await control.command('fill', composerSelector, { value: FRESH_CHAT_PROMPT })
    await control.command('press', composerSelector, { key: 'Enter' })
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: FRESH_CHAT_COMPLETION_TEXT,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    const address = await readCloudProjectTask(control, cloudEnvironment, workspacePath)
    const { taskId } = address
    await openTaskBrowser(control)
    const label = 'workspace-browser-' + taskId.replace(/[^a-zA-Z0-9_-]/g, '-')
    await control.command(
      'waitFor',
      `[data-testid="workspace-browser-panel"][data-embedded-browser-label=${JSON.stringify(label)}]`,
      {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    setPhase('cloud-task-browser-cold-history')
    const modelRequestCount = () => control.scenarioRequests.get('fresh_chat')?.length ?? 0
    const requestsBefore = modelRequestCount()
    assert.ok(requestsBefore > 0, 'The initial cloud browser task must reach the model')
    await withCloudRuntimeRequest(cloudEnvironment, async request => {
      const rpc = (method, params) => request(method, params, address.deviceId)
      const readTask = async () => (await rpc('runtime.tasks.get', { address })).task
      const threadId = await waitForCompletedOwnerTaskThread(
        readTask,
        taskId,
        DEFAULT_STEP_TIMEOUT_MS
      )
      const transcript = await resumeBrowserTaskHistory({
        rpc,
        address,
        threadId,
        executorLogPath: cloudEnvironment.remoteExecutorLogPath,
        // The Electron browser MCP bridge is owned by the desktop executor.
        servers: ['wework_space'],
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      assert.ok(
        transcript.messages.some(
          message =>
            message.role === 'assistant' && message.content.includes(FRESH_CHAT_COMPLETION_TEXT)
        ),
        'Cold cloud history must contain the original browser task reply'
      )
      const restored = await readTask()
      assert.equal(restored.threadId, threadId)
      assert.equal(restored.workspacePath, address.workspacePath)
      assert.equal(restored.taskId, taskId)
    })
    assert.deepEqual(await readCloudProjectTask(control, cloudEnvironment, workspacePath), address)
    assert.equal(modelRequestCount(), requestsBefore, 'Cold cloud history started a new model turn')
    setPhase('cloud-connected-local-browser')
    await createSingleRootLocalProject(control, workspacePath, 'embedded-browser-local-executor')
    await desktopScenario.verify(control)
    return
  }

  const { composerSelector, projectRowSelector, projectUiId } = await createCloudProjectFixture(
    control,
    workspacePath
  )
  const remoteExecutorLogPath = cloudEnvironment.remoteExecutorLogPath

  const newChatSelector = `${projectRowSelector} [data-testid="project-new-conversation-button"]`
  const verifySubmittedTask = () => readCloudProjectTask(control, cloudEnvironment, workspacePath)
  const verifyTaskOwner = async taskId => {
    const address = await verifySubmittedTask()
    assert.equal(address.taskId, taskId, 'The selected cloud project owns a different task')
  }
  async function withScenario(scenario, verify) {
    control.setDesktopScenario(scenario)
    try {
      return await verify()
    } finally {
      control.setDesktopScenario(desktopScenario)
    }
  }
  async function withOwnedRuntimeScenarios(verify) {
    const owner = await fetchJson(`${cloudEnvironment.backendUrl}/api/users/me`, {
      headers: { Authorization: `Bearer ${cloudEnvironment.authToken}` },
    })
    assert.ok(
      Number.isInteger(owner.id) && owner.id > 0,
      'The Cloud Runtime fixture needs its owner'
    )
    return withCloudRuntimeRequest(cloudEnvironment, (request, requestAck) =>
      verify((name, scenario) =>
        verifyOwnedRuntimeScenario(name, scenario, {
          request: (method, params) => request(method, params, CLOUD_DEVICE_ID),
          async requestRejected(method, params) {
            const ack = await requestAck(method, params, CLOUD_DEVICE_ID)
            assert.equal(ack.ok, false, 'Cloud Runtime must reject the duplicate recovery')
            return { success: ack.ok, code: ack.error?.code, error: ack.error?.message }
          },
          async requestTaskReceipt(method, params) {
            const ack = await requestAck(method, params, CLOUD_DEVICE_ID)
            assert.equal(ack.ok, false, 'Cloud Runtime must preserve the rejection ACK')
            const receipt = ack.error?.details?.taskReceipt
            assert.ok(receipt, 'Cloud Runtime did not preserve the Executor task receipt')
            assert.equal(ack.error.code, receipt.code ?? 'runtime_rpc_failed')
            assert.equal(ack.error.message, receipt.error)
            return receipt
          },
          userId: owner.id,
        })
      )
    )
  }
  async function verifyOwnedRuntimeScenario(name, scenario, runtime) {
    let passed = false
    try {
      await withScenario(
        {
          async handleHttp(request, response, url) {
            if (
              request.method !== 'POST' ||
              !['/responses', '/v1/responses'].includes(url.pathname)
            ) {
              return false
            }
            return scenario.handleBody(await readRequestBody(request), response)
          },
        },
        () => scenario.verify(control, runtime)
      )
      passed = true
    } finally {
      scenario.cleanup()
      await writeFile(
        join(resultDir, `cloud-${name}.json`),
        JSON.stringify(
          { deviceId: CLOUD_DEVICE_ID, userId: runtime.userId, passed, ...scenario.diagnostics() },
          null,
          2
        )
      ).catch(error => {
        if (passed) throw error
        console.error(`Failed to write Cloud ${name} evidence`, error)
      })
    }
  }
  switch (checkpoint) {
    case 'cloud-git-worktree':
    case 'cloud-worktree-capability':
    case 'cloud-worktree-create':
    case 'cloud-worktree-queued-cancel':
    case 'cloud-worktree-tools':
    case 'cloud-worktree-archive-restore':
      await verifyCloudWorktreeCheckpoint({
        checkpoint,
        cloudEnvironment,
        composerSelector,
        control,
        projectRowSelector,
        projectUiId,
        setPhase,
        workspacePath,
      })
      if (checkpoint === 'cloud-worktree-queued-cancel') {
        setPhase('cloud-owner-concurrency')
        await withOwnedRuntimeScenarios(async verify => {
          await verify(
            'owner-concurrency',
            createConcurrencyExecutionVerification({
              workspacePath,
              uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
              submittedModelServerUrl: cloudEnvironment.modelServerUrl,
            })
          )
          setPhase('cloud-board-refresh-isolation')
          await verify(
            'board-refresh-isolation',
            createBoardRefreshVerification({
              workspacePath,
              resultDir,
              uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
              cloud: {
                deviceId: CLOUD_DEVICE_ID,
                executorHome: dirname(cloudEnvironment.remoteCodexHome),
                createProject: name =>
                  fetchJson(`${cloudEnvironment.backendUrl}/api/v1/cloud-projects`, {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${cloudEnvironment.authToken}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ name, project_key: 'BRI' }),
                  }),
              },
            })
          )
        })
      }
      if (checkpoint === 'cloud-worktree-archive-restore') {
        await withCloudRuntimeRequest(cloudEnvironment, async request => {
          const rpc = (method, params) => request(method, params, CLOUD_DEVICE_ID)
          const options = {
            executorHome: dirname(cloudEnvironment.remoteCodexHome),
            codexSqliteHome: cloudEnvironment.remoteCodexHome,
            workspacePath,
            uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
            cloudProject: {
              deviceId: CLOUD_DEVICE_ID,
              rpc,
              readTask: async taskId => (await rpc('runtime.tasks.get', { taskId })).task,
              open: () => control.command('clickWhenEnabled', newChatSelector),
            },
          }
          for (const [phase, createScenario] of [
            ['cloud-archived-fork-cleanup', createArchivedForkCleanup],
            ['cloud-archived-worktree-cleanup', createArchivedWorktreeCleanup],
          ]) {
            setPhase(phase)
            await control.command('navigate', 'body', { value: '/' })
            const scenario = createScenario(options)
            await withScenario(scenario, () => scenario.verify(control))
          }
        })
      }
      return
    case 'model-routing':
      setPhase('cloud-model-routing')
      await verifyModelProtocolMatrix({
        cases: CLOUD_EXECUTION_MODEL_PROTOCOL_MATRIX_CASES,
        composerSelector,
        control,
        newConversationSelector: `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
        readRuntimeTask: taskId => cloudEnvironment.runtimeTask(taskId),
        verifySubmittedTask,
        screenshotPrefix: 'cloud-model-routing',
        startIndex: CLOUD_EXECUTION_MODEL_PROTOCOL_MATRIX_CASES.length,
        collectFailures: true,
        setCodexUpstreamProtocol: protocol => cloudEnvironment.setCodexUpstreamProtocol(protocol),
        workspacePath,
      })
      assertMatrixReports(control)
      setPhase('cloud-subagent-and-history-recovery')
      {
        const stories = createSseScenario({
          cloudModels: LOCAL_MODEL_CASES,
          readPredictionTask: address =>
            withCloudRuntimeRequest(cloudEnvironment, async request => {
              const { task } = await request('runtime.tasks.get', { address }, address.deviceId)
              return task
            }),
          newChatSelector,
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          verifyTask: verifySubmittedTask,
        })
        await withScenario(stories, async () => {
          await stories.verifyConversationStories(control)
        })
      }
      return
    case 'window-lifecycle':
      setPhase('cloud-window-lifecycle')
      await verifyBackgroundTaskWindowLifecycle({
        app,
        appBundlePath,
        appIdentifier,
        composerSelector,
        control,
        executorLogPath,
        restartDesktopApp,
        setPhase,
      })
      return
    case 'goal-lifecycle': {
      setPhase('cloud-goal-busy-handoff')
      await verifyBusyTurnGoalHandoff({
        newChatSelector,
        verifyTaskOwner,
        composerSelector,
        control,
        executorLogPath: remoteExecutorLogPath,
      })
      setPhase('cloud-goal-idle-unread')
      await verifyActiveGoalIdleUnreadLifecycle({
        newChatSelector,
        verifyTaskOwner,
        composerSelector,
        control,
        executorLogPath: remoteExecutorLogPath,
      })
      setPhase('cloud-goal-missing-clear-snapshot')
      await verifyMissingGoalSnapshotReconciliation({
        newChatSelector,
        verifyTaskOwner,
        composerSelector,
        control,
        clearGoal: address =>
          withCloudRuntimeRequest(cloudEnvironment, request =>
            request('runtime.tasks.goal.clear', { address }, CLOUD_DEVICE_ID)
          ),
      })
      setPhase('cloud-goal-restart-recovery')
      await verifyCloudGoalRestartRecoveryLifecycle({
        newChatSelector,
        verifyTaskOwner,
        composerSelector,
        control,
        executorProcessId: cloudEnvironment.remoteExecutor.pid,
        restartDesktopApp,
      })
      setPhase('cloud-goal-executor-restart')
      await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const rpc = (method, params) => request(method, params, CLOUD_DEVICE_ID)
        const { maxConcurrentTasks } = await rpc('runtime.settings.get', {})
        assert.ok(
          Number.isInteger(maxConcurrentTasks) && maxConcurrentTasks > 0,
          'The cloud Executor did not report its concurrency limit'
        )
        await verifyGoalRestartRecoveryLifecycle({
          control,
          composerSelector,
          newChatSelector,
          verifyTaskOwner,
          executorLogPath: remoteExecutorLogPath,
          readExecutorProcessId: () => cloudEnvironment.remoteExecutor.pid,
          readRuntimeWork: () => rpc('runtime.tasks.list', {}),
          setMaxConcurrentTasks: limit =>
            rpc('runtime.settings.update', { maxConcurrentTasks: limit }),
          restartExecutor: () => cloudEnvironment.restartCloudExecutor({ shutdown: 'forced' }),
          restoredConcurrencyLimit: maxConcurrentTasks,
        })
      })
      setPhase('cloud-stopped-goal-resume-route')
      const story = createGoalResumeRouteStory()
      await withScenario(story, () =>
        story.verify(control, {
          async openProject() {
            await control.command('clickWhenEnabled', newChatSelector)
            await selectE2EModel(control)
          },
          async restart() {
            await cloudEnvironment.restartCloudExecutor()
            const readyCount = control.readyCount
            await control.command('reloadMainWindow', 'body')
            await withTimeout(
              control.awaitReadyAfter(readyCount),
              WORKBENCH_READY_TIMEOUT_MS,
              'Wework did not reconnect after reloading the stopped cloud Goal'
            )
          },
          rpc: (method, params) =>
            withCloudRuntimeRequest(cloudEnvironment, request =>
              request(method, params, CLOUD_DEVICE_ID)
            ),
          verifyTask: verifyTaskOwner,
        })
      )
      setPhase('cloud-native-continuation-guidance')
      const guidance = createGuidanceStory({
        resultDir,
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        cloud: {
          codexHome: cloudEnvironment.remoteCodexHome,
          verifyLateGuidance: address => verifyCloudLateGuidance(cloudEnvironment, address),
          async openProject() {
            await control.command('clickWhenEnabled', newChatSelector)
            await selectE2EModel(control)
          },
          rpc: (method, params) =>
            withCloudRuntimeRequest(cloudEnvironment, request =>
              request(method, params, CLOUD_DEVICE_ID)
            ),
          readTask: verifySubmittedTask,
        },
      })
      await withScenario(guidance, () => guidance.verify(control))
      setPhase('cloud-manual-goal-state-sync')
      await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const stateSync = createGoalStateSync({
          workspacePath,
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          cloudProject: {
            async openProject() {
              await control.command('clickWhenEnabled', newChatSelector)
              await selectE2EModel(control)
            },
            rpc: (method, params) => request(method, params, CLOUD_DEVICE_ID),
            readTask: verifySubmittedTask,
          },
        })
        await withScenario(stateSync, () => stateSync.verify(control))
      })
      setPhase('cloud-goal-native-command')
      await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const nativeCommand = createGoalNativeCommand({
          workspacePath,
          newChatSelector,
          verifyTaskOwner,
          goalRpc: (method, params) => request(method, params, CLOUD_DEVICE_ID),
        })
        await withScenario(nativeCommand, () => nativeCommand.verify(control))
      })
      setPhase('cloud-goal-stream-order')
      const streamOrder = createGoalStreamOrderStory({
        workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await withCloudRuntimeRequest(cloudEnvironment, request => {
        const rpc = (method, params) => request(method, params, CLOUD_DEVICE_ID)
        return withScenario(streamOrder, () =>
          streamOrder.verify(control, {
            async openProject() {
              await control.command('clickWhenEnabled', newChatSelector)
              await selectE2EModel(control)
            },
            rpc,
            verifyOwner: verifyTaskOwner,
            waitForCompletedThread: taskId =>
              waitForCompletedOwnerTaskThread(
                async id => (await rpc('runtime.tasks.get', { taskId: id })).task,
                taskId,
                DEFAULT_STEP_TIMEOUT_MS
              ),
          })
        )
      })
      setPhase('cloud-goal-concurrency')
      await withOwnedRuntimeScenarios(async verify => {
        await verify(
          'goal-concurrency',
          createGoalConcurrencyVerification({ workspacePath, uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS })
        )
        setPhase('cloud-goal-admission-recovery')
        await verify(
          'goal-admission-recovery',
          createGoalAdmissionRecovery({ workspacePath, uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS })
        )
      })
      return
    }
    case 'supervisor-lifecycle':
      setPhase('cloud-supervisor-lifecycle')
      await verifyTaskSupervisorLifecycle({
        newChatSelector,
        verifyTaskOwner,
        composerSelector,
        control,
        readRuntimeTask: taskId => cloudEnvironment.runtimeTask(taskId),
      })
      return
    case 'resilience': {
      await verifyConversationSendAndQueue({
        composerSelector,
        control,
        setPhase,
        rejectionPhase: 'cloud-send-rejection',
        queuePhase: 'cloud-queue-management',
        verifySubmittedTask,
        queueOptions: { newChatSelector, verifySubmittedTask },
      })
      setPhase('cloud-early-cancellation')
      const cancellation = await verifyPreDispatchCancellation({
        composerSelector,
        control,
        transport: cloudCancellationTransport(control, CLOUD_DEVICE_ID),
      })
      await writeFile(
        join(resultDir, 'pre-dispatch-cancellation-evidence.json'),
        JSON.stringify(
          {
            ...cancellation.transportEvidence,
            unboundTurnId: cancellation.unboundCancellationTurn.id,
            optimisticPromptVisibleBeforeCancel: cancellation.earlyPromptVisibleBeforeCancel,
            modelRequestsBeforeStop: cancellation.cancellationRequestCountBeforeStop,
            modelRequestsAfterRelease: control.scenarioRequests.get('cancellation')?.length ?? 0,
          },
          null,
          2
        )
      )
      await verifyConversationTurnRecovery({
        composerSelector,
        control,
        setPhase,
        phases: {
          retry: 'cloud-retry',
          rateLimit: 'cloud-rate-limit',
          connectionFailure: 'cloud-model-service-connection-error',
          reconnect: 'cloud-reconnect',
        },
        verifyRetry: verifyRetryFailureRestoration,
        readTask: verifySubmittedTask,
        targetName: 'cloud',
        async prepareReconnectTask() {
          setPhase('cloud-model-proxy-restart-recovery')
          await verifyModelProxyRestartRecovery({
            composerSelector,
            control,
            async openConversation() {
              await control.command('clickWhenEnabled', newChatSelector)
              await selectE2EModel(control)
            },
            readExecutorProcessId: () => cloudEnvironment.remoteExecutor.pid,
            async restartExecutor() {
              await cloudEnvironment.restartCloudExecutor({ shutdown: 'graceful' })
              const readyCount = control.readyCount
              await control.command('reloadMainWindow', 'body')
              await withTimeout(
                control.awaitReadyAfter(readyCount),
                WORKBENCH_READY_TIMEOUT_MS,
                'Wework did not reconnect after the cloud model-proxy restart'
              )
            },
            verifyTask: verifyTaskOwner,
          })
          return verifySubmittedTask()
        },
      })
      setPhase('cloud-anthropic-empty')
      await verifyAnthropicEmptyResponseRecovery({ composerSelector, control, newChatSelector })
      await verifySubmittedTask()
      setPhase('cloud-rate-limit-wait-and-stop')
      const waiting = createRateLimitStory({
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        newChatSelector,
        verifyTaskOwner,
      })
      await withScenario(waiting, async () => {
        await waiting.verify(control)
      })
      setPhase('cloud-model-overload-recovery')
      const overload = createOverloadRecovery({
        workspacePath,
        resultDir,
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await withScenario(overload, async () => {
        await overload.verifyCloud(control, {
          newChatSelector,
          verifyTaskOwner,
          executorLogPath: remoteExecutorLogPath,
        })
      })
      setPhase('cloud-inbox-command-approval')
      const inbox = createInboxCommandApproval({
        workspacePath,
        workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        cloudProject: {
          newChatSelector,
          verifyTaskOwner,
          send: (deviceId, params) =>
            withCloudRuntimeRequest(cloudEnvironment, async (_request, requestAck) => {
              const ack = await requestAck('runtime.tasks.send', params, deviceId)
              return { success: ack.ok, code: ack.error?.code }
            }),
        },
      })
      control.setDesktopScenario(inbox)
      try {
        await inbox.verify(control)
      } finally {
        inbox.cleanup()
        control.setDesktopScenario(desktopScenario)
      }
      setPhase('cloud-command-approval')
      await control.command('clickWhenEnabled', newChatSelector)
      await selectE2EModel(control)
      await verifyRiskyCommandApproval(control, workspacePath, verifyTaskOwner)
      setPhase('cloud-subagent-command-approval')
      const childApproval = createSubagentCommandApproval({
        workspacePath,
        newChatSelector,
        readCloudTask: verifySubmittedTask,
      })
      await withScenario(childApproval, () => childApproval.verify(control))
      setPhase('cloud-subagent-mcp-approval')
      const childMcpApproval = createSubagentMcpApproval({
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        openCloudConversation: () => control.command('clickWhenEnabled', newChatSelector),
        readCloudTask: verifySubmittedTask,
      })
      await withScenario(childMcpApproval, () => childMcpApproval.verify(control))
      setPhase('cloud-subagent-interruption')
      const readCloudTask = async () => {
        const address = await verifySubmittedTask()
        const { task } = await withCloudRuntimeRequest(cloudEnvironment, request =>
          request('runtime.tasks.get', { address }, address.deviceId)
        )
        assert.ok(task?.threadId, 'The owning cloud executor must persist the parent thread')
        return { ...address, threadId: task.threadId }
      }
      const interruption = createSubagentInterruption({
        resultDir,
        workspacePath,
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        cloud: {
          async openProject() {
            await control.command('clickWhenEnabled', newChatSelector)
            await selectE2EModel(control)
          },
          readTask: readCloudTask,
          async interrupt({ taskId }) {
            await cloudEnvironment.restartCloudExecutor()
            const readyCount = control.readyCount
            await control.command('reloadMainWindow', 'body')
            await withTimeout(
              control.awaitReadyAfter(readyCount),
              WORKBENCH_READY_TIMEOUT_MS,
              'Wework did not reconnect after the cloud subagent interruption'
            )
            await control.command(
              'clickWhenEnabled',
              `[data-testid="runtime-local-task-row-${taskId}"]`,
              { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
            )
            await waitForRestoredTranscript(control, taskId, WORKBENCH_READY_TIMEOUT_MS)
          },
          async verifyRestoredTask(address) {
            assert.deepEqual(await readCloudTask(), address)
          },
        },
      })
      try {
        await withScenario(interruption, () => interruption.verify(control))
      } finally {
        interruption.cleanup()
      }
      setPhase('cloud-background-conversation-queues')
      const {
        CONVERSATION_QUEUE_PROMPTS,
        createHeldQueueModel,
        verifyBackgroundConversationQueues,
        waitForRequestCount,
      } = await import('./runtime-queue-controls.mjs')
      const sourcePrompt = 'QUEUE_CLOUD_SOURCE_WEWORK_DESKTOP_E2E'
      const queueModel = createHeldQueueModel({
        sourcePrompt,
        ...CONVERSATION_QUEUE_PROMPTS,
      })
      const queueScenario = {
        async handleHttp(request, response, url) {
          if (
            request.method !== 'POST' ||
            !['/v1/responses', '/responses'].includes(url.pathname)
          ) {
            return false
          }
          const body = await readRequestBody(request)
          if (handleEmptyReplyPrediction(body, response)) return true
          return queueModel.respond(request, response, body)
        },
      }
      try {
        await withScenario(queueScenario, async () => {
          const startQueueSource = async () => {
            await control.command('clickWhenEnabled', newChatSelector)
            await selectE2EModel(control)
            await control.command('fill', composerSelector, { value: sourcePrompt })
            await control.command('press', composerSelector, { key: 'Enter' })
            await waitForRequestCount(queueModel.requests, 1, WORKBENCH_READY_TIMEOUT_MS)
            return verifySubmittedTask()
          }
          const other = await verifySubmittedTask()
          await withCloudRuntimeRequest(cloudEnvironment, async request => {
            const complete = address =>
              waitForCompletedOwnerTaskThread(
                async () =>
                  (await request('runtime.tasks.get', { address }, address.deviceId)).task,
                address.taskId,
                DEFAULT_STEP_TIMEOUT_MS
              )
            await complete(other)
            const source = await startQueueSource()
            assert.notEqual(
              source.taskId,
              other.taskId,
              'Queue navigation requires two cloud tasks'
            )
            await verifyBackgroundConversationQueues({
              control,
              composerSelector,
              source,
              other,
              sourcePrompt,
              expectedRequestsBeforeDrain: 1,
              activateTask: ({ taskId }) =>
                control.command(
                  'clickWhenEnabled',
                  `[data-testid="runtime-local-task-row-${taskId}"]`,
                  { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
                ),
              waitForCompletedTask: () => complete(source),
              captureScreenshot: captureVerificationScreenshot,
              uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
              modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
              ...queueModel,
            })
          })
        })
      } finally {
        for (const release of queueModel.releases.values()) release()
      }
      return
    }
    case 'conversation-state': {
      setPhase('cloud-short-conversation')
      control.setScenario('fresh_chat')
      await control.command('clickWhenEnabled', newChatSelector)
      await selectE2EModel(control)
      const otherTaskRowTestId = await verifyShortConversationLayout({
        newChatSelector,
        verifySubmittedTask,
        composerSelector,
        control,
        restartDesktopApp,
      })
      setPhase('cloud-edit-last-user-message')
      const editedTaskId = await verifyLastUserMessageEdit({
        composerSelector,
        control,
        restartDesktopApp,
        newChatSelector,
      })
      await verifyTaskOwner(editedTaskId)
      setPhase('cloud-background-completion-restore')
      await verifyBackgroundCompletionRestore({
        composerSelector,
        control,
        otherTaskRowTestId,
        newChatSelector,
        resultDir,
        verifyModifierWheel: false,
        verifyCompletedTask: verifyTaskOwner,
      })
      setPhase('cloud-foreground-guidance')
      await verifyForegroundGuidanceScroll({
        composerSelector,
        control,
        newChatSelector,
        verifySubmittedTask,
      })
      setPhase('cloud-settled-turn-guidance')
      const address = await verifySubmittedTask()
      await waitForWorkbenchDebugState(
        control,
        snapshot =>
          currentRuntimeTaskFromDebugSnapshot(snapshot)?.taskId === address.taskId &&
          snapshot.pane?.status?.isBusy === false,
        'The guided cloud task did not settle before the late guidance request'
      )
      await verifyCloudLateGuidance(cloudEnvironment, address)
      setPhase('cloud-compaction-recovery')
      await control.command('clickWhenEnabled', newChatSelector)
      await selectE2EModel(control)
      const interrupted = createInterruptedCompactionScenario({
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      const loaded = createLoadedCompactionProfileVerification({
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        workspacePath,
      })
      control.setDesktopScenario(interrupted)
      try {
        await interrupted.verify(control)
        const { taskId, deviceId } = await verifySubmittedTask()
        control.setDesktopScenario(loaded)
        await withCloudRuntimeRequest(cloudEnvironment, request =>
          loaded.verify(control, (method, params) => {
            assert.equal(params.taskId, taskId)
            return request(method, params, deviceId)
          })
        )
        await verifyTaskOwner(taskId)
      } finally {
        control.setDesktopScenario(desktopScenario)
      }
      setPhase('cloud-follow-up-visibility')
      const { createCloudFollowUpVisibility } =
        await import('../scenarios/follow-up-message-visibility.scenario.mjs')
      const followUpVisibility = createCloudFollowUpVisibility(
        {
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          resultDir,
        },
        {
          cloudEnvironment,
          async openConversation() {
            await control.command('clickWhenEnabled', newChatSelector)
            await selectE2EModel(control)
          },
          readAddress: verifySubmittedTask,
        }
      )
      await withScenario(followUpVisibility, () => followUpVisibility.verify(control))
      setPhase('cloud-project-history-search')
      assert.ok(cloudHistorySearch, 'Cloud history search fixture was not prepared')
      await cloudHistorySearch.verify({
        cloudEnvironment,
        control,
        restartDesktopApp,
        workspacePath,
        lateBound: {
          address,
          readThreadId: () =>
            withCloudRuntimeRequest(cloudEnvironment, async request => {
              const { task } = await request('runtime.tasks.get', { address }, address.deviceId)
              assert.equal(task?.taskId, address.taskId)
              return task.threadId
            }),
        },
      })
      // Reuse the real Cloud Issue fixture for the shared conversation scenario.
      assert.ok(desktopScenario, 'conversation-state requires its desktop scenario module')
      setPhase('cloud-conversation-mention')
      await desktopScenario.verify(control)
      setPhase('cloud-mcp-app-session-and-tool-recovery')
      await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const rpc = (method, params) => request(method, params, CLOUD_DEVICE_ID)
        const mcp = createMcpApps({
          resultDir,
          workspacePath,
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          cloudProject: {
            rpc,
            verifyTaskOwner,
            verifyCurrentTask: verifySubmittedTask,
            open: () => control.command('clickWhenEnabled', newChatSelector),
          },
        })
        const codexHome = cloudEnvironment.remoteCodexHome
        mcp.prepareApp({ codexHome })
        const configPath = join(codexHome, 'config.toml')
        const originalConfig = await readFile(configPath, 'utf8')
        try {
          await writeFile(configPath, originalConfig + mcp.codexConfigToml)
          await rpc('runtime.codex.app_server.restart', {})
          control.setDesktopScenario(mcp)
          await mcp.verify(control)
        } finally {
          control.setDesktopScenario(desktopScenario)
          await writeFile(configPath, originalConfig)
        }
      })
      setPhase('cloud-mcp-resume-recovery')
      await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const rpc = (method, params) => request(method, params, CLOUD_DEVICE_ID)
        const recovery = createMcpResumeRecovery({
          resultDir,
          workspacePath,
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          cloudProject: {
            rpc,
            executorBinary: cloudEnvironment.executorBinary,
            executorLogPath: remoteExecutorLogPath,
            open: () => control.command('clickWhenEnabled', newChatSelector),
            readTaskAddress: verifySubmittedTask,
          },
        })
        await rpc('runtime.codex.app_server.restart', {})
        await withScenario(recovery, () => recovery.verify(control))
      })
      setPhase('cloud-move-task-between-projects')
      const source = await verifySubmittedTask()
      const threadId = await withCloudRuntimeRequest(cloudEnvironment, async request => {
        const { task } = await request('runtime.tasks.get', { address: source }, source.deviceId)
        assert.ok(task?.threadId, 'Cloud move source did not expose its existing session')
        return task.threadId
      })
      const destination = join(resultDir, 'task-move-target')
      await mkdir(destination, { recursive: true })
      const { projectUiId: destinationProjectUiId } = await createCloudProjectFixture(
        control,
        destination
      )
      const sourceRow = `[data-testid="runtime-local-task-row-${source.taskId}"]`
      await control.command('clickWhenEnabled', sourceRow, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
      const moved = await moveTaskToProject(
        control,
        basename(destination),
        { ...source, threadId },
        DEFAULT_STEP_TIMEOUT_MS
      )
      await restartDesktopApp()
      const destinationTaskRow = `[data-testid="project-runtime-task-sortable-${destinationProjectUiId}"] ${sourceRow}`
      await control.command('clickWhenEnabled', destinationTaskRow, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await assertMovedProject(control, moved.projectKey, moved.address, DEFAULT_STEP_TIMEOUT_MS)
      setPhase('cloud-runtime-input-answer-persistence')
      const inputAnswers = createInputAnswerPersistence({
        electronUserDataDirectory,
        resultDir,
        restartDesktopApp,
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        modelResponseTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        workspacePath: destination,
      })
      await withCloudRuntimeRequest(cloudEnvironment, request =>
        withScenario(inputAnswers, () =>
          inputAnswers.verifyRemote(control, {
            deviceId: CLOUD_DEVICE_ID,
            codexHome: cloudEnvironment.remoteCodexHome,
            rpc: (method, params) => request(method, params, CLOUD_DEVICE_ID),
            open: () =>
              control.command(
                'clickWhenEnabled',
                `[data-testid="project-row-${destinationProjectUiId}"] [data-testid="project-new-conversation-button"]`
              ),
          })
        )
      )
      setPhase('cloud-platform-task-continuation')
      // Pending Interactions has its own surface. Open connection settings from the Task tab.
      const taskTab = '[data-testid="workspace-tab-select-fixed-task"]'
      await control.command('clickWhenEnabled', taskTab, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
      await control.command('waitFor', `${taskTab}[aria-selected="true"]`, {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      // History search uses a renderer-only fault proxy. Platform links are
      // bound to the Backend origin shared by the desktop and the Executor.
      await signInDesktopCloud(control, cloudEnvironment)
      const platform = createPlatformTaskContinuation({
        captureScreenshot: captureVerificationScreenshot,
        uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        selectDevice: async environment => {
          const device = await environment.device(CLOUD_DEVICE_ID)
          assert.ok(device && device.device_type === 'cloud' && device.status === 'online')
          return device
        },
      })
      platform.setCloudEnvironment(cloudEnvironment)
      await withScenario(platform, () => platform.verify(control))
      return
    }
    case 'workspace-attachments': {
      const verification = createCloudAttachmentVerification({
        cloudEnvironment,
        composerSelector,
        control,
        projectRowSelector,
        projectUiId,
        workspacePath,
      })
      setPhase('cloud-files-outside-workspace')
      await verifyCloudFileAccessOutsideWorkspace({ cloudEnvironment, workspacePath })
      setPhase('cloud-file-chunk-integrity')
      await verifyCloudFileChunkIntegrity({ cloudEnvironment, workspacePath })
      setPhase('cloud-git-review')
      await verifyCloudGitReview({ cloudEnvironment, workspacePath })
      setPhase('cloud-project-chooser')
      await verification.prepareConversation()
      await verifyProjectMenuAttachment(control, DEFAULT_STEP_TIMEOUT_MS)
      setPhase('cloud-rejected-attachment-recovery')
      await verification.verifyRejectedAttachmentRecovery()
      // The next step sends from the same composer, so it also proves that a retry creates the task.
      setPhase('cloud-attachment-submit-cleanup')
      await verifyAttachmentComposerClearsOnSubmit({ composerSelector, control })
      await verification.verifyRetriedTask()
      setPhase('cloud-attachment-sidebar')
      await verifyAttachmentOnlySidebarLifecycle({
        app,
        appBundlePath,
        appIdentifier,
        composerSelector,
        control,
        ...verification,
        workspacePath,
      })
      setPhase('cloud-pasted-zip')
      await verifyPastedZipAttachment({
        composerSelector,
        control,
        prepareConversation: verification.prepareConversation,
      })
      const menuTask = await verification.verifySubmittedTask()
      setPhase('cloud-side-chat-image')
      const preview = createTemporaryChatFilePreview(workspacePath)
      await verification.verifySideChatImage(menuTask, options => {
        setPhase('cloud-side-chat-file-preview')
        return withScenario(preview, () => preview.verify(control, options))
      })
      setPhase('cloud-workspace-path-mentions')
      await verifyCloudWorkspacePathMentions(
        { composerSelector, control, workspacePath },
        verification.prepareConversation
      )
      for (const [phase, createScenario] of [
        ['cloud-paste-image-send', createPasteImageSend],
        ['cloud-initial-goal-image', createInitialGoalImage],
      ]) {
        setPhase(phase)
        const scenario = createScenario({
          workspacePath,
          uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          openProject: verification.prepareConversation,
        })
        await withScenario(scenario, async () => {
          await scenario.verify(control)
          await verification.verifySubmittedTask()
        })
      }
      setPhase('cloud-conversation-menu')
      await verifyCloudConversationMenu({ cloudEnvironment, address: menuTask, workspacePath })
      return
    }
    case 'browser-multi-tabs':
    case 'embedded-browser':
    case 'connector-oauth':
      assert.ok(desktopScenario, `${checkpoint} requires its desktop scenario module`)
      setPhase(`cloud-${checkpoint}`)
      await desktopScenario.verify(control)
      return
    default:
      throw new Error(`Cloud checkpoint "${checkpoint}" does not have an implementation`)
  }
}

export { CLOUD_CHECKPOINTS, verifyCloudCheckpoint }
