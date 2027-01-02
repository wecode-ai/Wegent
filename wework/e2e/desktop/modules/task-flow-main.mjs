import { waitForValue } from './wait.mjs'
import { RIGHT_TAB_BAR } from './workspace-tab-selectors.mjs'
import {
  openProjectConversation,
  submitProjectConversation,
  verifyCompletedProjectConversation,
} from './project-conversation-flow.mjs'
import { openComposerPluginPicker } from './plugin-regression-fixture.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { chatGptTimeoutUrl } from './chatgpt-timeout.mjs'
import {
  RealCloudEnvironment,
  verifyLocalExecutorUsesCloudSocketUrl,
} from './cloud-environment.mjs'

import { startResourceBudget } from '../resource-budget-report.mjs'
import {
  assertCodexFreeDesktopBuild,
  assertCodexFreeDesktopLaunch,
} from '../../../scripts/lib/codex-free-installation.mjs'

import { tmpdir } from 'node:os'
import { appendFile } from 'node:fs/promises'
import { startAsyncResourceDiagnostics } from '../../../../.github/scripts/node-async-resource-diagnostics.mjs'
import {
  abortProcessOutput,
  closeExitedProcessOutput,
  flushProcessOutput,
} from '../process-output.mjs'
import {
  captureWindowsCrashSnapshot,
  processIsAlive,
  validateOwnedProcessSnapshot,
} from '../process-lifecycle.mjs'
import {
  launchWindowsOwnedApplication,
  waitForWindowsOwnedApplicationReady,
} from '../windows-owned-process.mjs'
import { simulatedDeviceApplicationId } from './simulated-device-identity.mjs'
import { UPGRADE_DIAGNOSTIC_CHECKPOINTS } from '../upgrade-suite.mjs'
import { waitForColdPackageStartup } from './cold-package-startup.mjs'
import { nativeCloudAuthorizationFixture } from './native-cloud-authorization-client.mjs'
import { readInspectorEndpoint } from './inspect-before-start.mjs'

import { submitBlockedPermanentWorktree } from './cloud-permanent-worktree-flow.mjs'
import { createCloudProjectFixture, verifyCloudCheckpoint } from './cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import {
  localPermissionModeRuntime,
  remotePermissionModeRuntime,
} from './permission-mode-runtime.mjs'
import { createCloudHistorySearchVerification } from './cloud-history-search.mjs'
import { verifyLateBoundIssueTools } from './late-bound-issue-flow.mjs'
import { verifyLocalBoardUnread } from './local-board-unread.mjs'
import { verifyRiskyCommandApproval } from './risky-command-approval-flow.mjs'
import { verifyMcpElicitationInFullAccess } from './mcp-elicitation-flow.mjs'
import { MCP_URL_TIMEOUT_MS, MCP_FORM_TIMEOUT_MS } from './mcp-elicitation-evidence.mjs'
import { verifyPendingTaskAcrossTabs } from './pending-task-tab-flow.mjs'
import { verifyProjectMenuPointerInput } from './sidebar-hover.mjs'
import {
  createStandInFixtureSession,
  initializeFixtureAssistant,
  prepareStandInOnboardingFixture,
} from './stand-in-onboarding-fixture.mjs'

import {
  createCheckpointTaskFixture,
  distanceFromBottom,
  getElementMetrics,
  getSingleElementMetrics,
  prepareCompletedTurnScreenshot,
  verifyShortConversationLayout,
  verifyViewImageProcessingBlock,
  verifyWorktreeCreationStatus,
  waitForElementInsideScroller,
  waitForElementTop,
  waitForElementWidth,
  waitForOverflowMetrics,
  waitForSnapshot,
} from './conversation-layout.mjs'

import {
  ensurePlanMode,
  reopenCurrentTurnNavigationTask,
  sendPrompt,
  verifyBackgroundGuidanceNavigation,
  verifyBackgroundTaskPlanRestoration,
  verifyFollowUpMessageRestoration,
  verifyForegroundGuidanceScroll,
  verifyLastUserMessageEdit,
  verifyPausedQueueLifecycle,
  verifyQueuedFollowUpNavigation,
  verifyTurnNavigationTracksVisibleTurnMessages,
  verifyUserMessageNavigation,
  verifyVisionSidecar,
  waitForComposerFocus,
} from './conversation-navigation.mjs'

import {
  buildDesktopApp,
  buildExecutor,
  mcpElicitationConfigToml,
  prepareHarnessRuntimeRoots,
  prepareModelMatrixSkills,
  prepareRemoteDeviceConversationModel,
  resolveDesktopCodexBinary,
  toolDetailsMcpConfigToml,
  setMatrixUpstreamProtocol,
  verifyCloudProjectFlow,
  verifyCloudWorkDeviceRenames,
  verifyConnectedModelsOnLocalExecution,
  verifyDisabledRemoteSessionCapabilities,
  verifyWeworkAppDeviceRegistrationFlow,
  verifyModelProtocolMatrix,
  verifyRemoteDockerCommandFlow,
  verifyRetryFailureRestoration,
  writeCodexConfig,
} from './desktop-build-flows.mjs'

import { verifyCoreDshUiPluginComposition } from './core-dsh-ui-plugin-flows.mjs'

import { DesktopE2EServer } from './desktop-server.mjs'
import { upgradeUserEnvironment } from './upgrade-user-environment.mjs'
import { prepareNativeKeychainPreferences } from './native-keychain-preferences.mjs'
import { desktopApplicationDataDirectory, resolveUpgradeUserHome } from './upgrade-user-home.mjs'

import { resolveElectronLaunchArguments } from './electron-launch-arguments.mjs'

import {
  clearDesktopE2EResultActive,
  compactDesktopE2EResult,
  markDesktopE2EResultActive,
  removeResultPath,
} from '../result-retention.mjs'

import {
  verifyActiveGoalIdleUnreadLifecycle,
  verifyBusyTurnGoalHandoff,
  verifyGoalRestartRecoveryLifecycle,
  verifyMissingGoalSnapshotReconciliation,
  verifyTaskSupervisorLifecycle,
} from './goal-flows.mjs'

import {
  ensureTaskRowVisible,
  verifyConcurrentTaskMemory,
  verifyMemoryGrowth,
} from './memory-tool-flows.mjs'

import {
  verifyDroppedWorkspacePaths,
  verifyPastedWorkspacePaths,
  verifyPastedZipAttachment,
  verifySideChatAttachmentIsolation,
  verifySystemDragPanelLayout,
} from './path-attachment-flows.mjs'

import {
  initializeBlankCodexHome,
  installOfficialPluginFixture,
  uninstallOfficialPlugin,
  verifyCloudWorkPage,
  verifyComposerPluginNetworkIsolation,
  verifyMarketplacePluginLifecycle,
  verifyPluginLifecycle,
  verifyStartupIgnoresBlockedCodexNetwork,
} from './plugin-flows.mjs'

import {
  declineInitialTelemetryConsent,
  ensureExperimentalFeaturesEnabled,
  verifyInitialTelemetryConsent,
} from './preferences-automation-flows.mjs'

import {
  verifyConversationSendAndQueue,
  verifyConversationTurnRecovery,
  verifyFollowUpSendRejectionNotice,
  verifyModelProxyRestartRecovery,
  verifyRateLimitRecovery,
} from './resilience-flows.mjs'

import {
  localCancellationTransport,
  verifyPreDispatchCancellation,
} from './pre-dispatch-cancellation.mjs'

import { matrixCaseId } from './response-protocol.mjs'
import {
  collectWindowsNetworkDiagnostics,
  observeWindowsSocketExhaustion,
} from './windows-network-diagnostics.mjs'
import { collectCodexSqliteDiagnostics } from './codex-sqlite-diagnostics.mjs'
import { collectPluginRuntimeDiagnostics } from './plugin-runtime-diagnostics.mjs'
import { captureCommandDeliveryStacks } from './startup-native-stack.mjs'
import { captureFailureFollowup, failedWaitCondition } from './failure-followup.mjs'
import { startRendererCpuProfile } from './renderer-cpu-profile.mjs'
import { verifyWorkspaceReviewRefresh } from './workspace-review-refresh-flow.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SWITCH_MODEL_RETRY_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  ARTIFACT_CONTENT,
  ARTIFACT_NAME,
  ATTACHMENT_ONLY,
  BLOCKED_CLOUD_MODEL_PATH,
  BlockingNetworkProxy,
  CANCELLATION_COMPLETION_TEXT,
  CANCELLATION_PROMPT,
  CANCELLATION_RUNNING_PROMPT,
  CHECKPOINT_TASK_COMPLETION_TEXT,
  CHECKPOINT_TASK_PROMPT,
  CLOUD_DEVICE_ID,
  CLOUD_FEATURES_ONLY,
  CLOUD_ONLY,
  CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_VISION_ONLY,
  COMPLETED_FORK_ONLY,
  COMPLETION_TEXT,
  COMPOSER_PROJECT_NAME,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  DESKTOP_READY_TIMEOUT_MS,
  DESKTOP_SCENARIO_ONLY,
  DESKTOP_SEGMENT,
  DROPPED_WORKSPACE_PATHS_ONLY,
  E2E_TRANSCRIPT_PAGE_SIZE,
  FILE_PANEL_ANCHOR_MARKER,
  FILE_PANEL_ANCHOR_PROMPT,
  FILE_PANEL_LINK_NAME,
  FILE_PREVIEW_RESTORE_MARKER,
  GIT_SEED_CONTENT,
  GIT_SEED_NAME,
  GOAL_BUSY_ONLY,
  GOAL_IDLE_ONLY,
  GOAL_RESTART_ONLY,
  GUIDANCE_BACKGROUND_ONLY,
  GUIDANCE_SCROLL_ONLY,
  IMAGE_ARTIFACT_BASE64,
  IMAGE_ARTIFACT_NAME,
  LOCAL_CUSTOM_MODEL_PROTOCOL_MATRIX_CASES,
  LOCAL_MODEL_CASES,
  LOCAL_MODEL_SWITCH_ARTIFACT,
  LOCAL_MODEL_SWITCH_ARTIFACT_CONTENT,
  LOCAL_MODEL_SWITCH_CASES,
  LOCAL_MODEL_SWITCH_COMPLETE,
  LOCAL_MODEL_SWITCH_FOLLOW_UP_PROMPT,
  LOCAL_MODEL_SWITCH_INITIAL_COMPLETE,
  LOCAL_MODEL_SWITCH_INITIAL_PROMPT,
  LOCAL_VISION_SIDECAR_CASE,
  MACOS_LAUNCH_SERVICES_REGISTER,
  MEMORY_ONLY,
  MESSAGE_EDIT_ONLY,
  MESSAGE_RESTORATION_ONLY,
  MIXED_TOOL_TURNS_ONLY,
  MIXED_TOOL_TURN_MODEL_PROTOCOL_MATRIX_CASES,
  MODEL_API_KEY,
  MODEL_SWITCH_ONLY,
  PROVIDER_SWITCH_SUBSCRIPTION_ACCOUNT_ID,
  PROVIDER_SWITCH_SUBSCRIPTION_ACCESS_TOKEN,
  PASTED_WORKSPACE_PATHS_ONLY,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_MARKETPLACE_NAME,
  PLUGIN_NAME,
  QUEUE_MANAGEMENT_ONLY,
  QUEUE_NAVIGATION_ONLY,
  RATE_LIMIT_ONLY,
  REQUEST_INPUT_ONLY,
  REQUEST_USER_INPUT_COMPLETION_TEXT,
  REQUEST_USER_INPUT_PROMPT,
  REQUEST_USER_INPUT_QUESTION,
  RETRY_ONLY,
  REVIEW_RESTORE_MARKER,
  RUNNING_FORK_ONLY,
  RUNS_PLUGIN_E2E,
  SELECTED_DESKTOP_SEGMENT,
  SEND_MODE_DRAFT,
  SEND_REJECTION_ONLY,
  SHORT_CONVERSATION_ONLY,
  SIDE_CHAT_ONLY,
  STARTUP_NETWORK_PROBE_MARKETPLACE_NAME,
  STARTUP_NETWORK_PROBE_MARKETPLACE_URL,
  SYSTEM_DRAG_PANEL_ONLY,
  TASK_PLAN_ONLY,
  TASK_PROMPT,
  TELEMETRY_TEST_PROJECT_KEY,
  TURN_NAVIGATION_ONLY,
  TURN_NAVIGATION_ONLY_TURN_COUNT,
  TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX,
  TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX,
  UNANSWERED_MCP_APPROVAL_SERVER,
  UNSENT_BLANK_TASK_DRAFT,
  UNSENT_FIRST_TASK_DRAFT,
  UNSENT_SECOND_TASK_DRAFT,
  VERIFIES_INITIAL_TELEMETRY_CONSENT,
  VIEW_IMAGE_ONLY,
  WINDOW_LIFECYCLE_COMPLETION_TEXT,
  WORKTREE_STATUS_ONLY,
  WORKBENCH_READY_TIMEOUT_MS,
  appendProcessOutput,
  assert,
  commandOutput,
  confirmLocalProjectName,
  createOfficialPluginMarketplaceFixture,
  createPluginMarketplaceFixture,
  createNativeShutdownCapture,
  createSingleRootLocalProject,
  ensureModelOptionVisible,
  join,
  loadDesktopScenario,
  mkdir,
  pathExists,
  readFile,
  resultDir,
  rm,
  runChecked,
  openTaskReasoning,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  shouldConfigureToolDetailsMcp,
  shouldRunModelRouting,
  shouldRunDesktopCheckpoint,
  shouldRunPluginSegment,
  shouldStopAfterDesktopCheckpoint,
  spawn,
  spawnSync,
  stopDesktopAppProcess,
  triggerModelReloadUntilCloudFailure,
  validateDesktopSegmentOptions,
  waitForE2EModelLabel,
  waitForLogPattern,
  weworkDir,
  withTimeout,
  writeFile,
} from './shared.mjs'

import {
  verifyBackgroundCompletionRestore,
  verifyCompletedTurnFork,
  verifyRunningFollowUpFork,
} from './task-state-flows.mjs'
import { verifyRuntimeWorkSilentRefresh } from './runtime-work-silent-refresh.mjs'

import {
  verifyAttachmentComposerClearsOnSubmit,
  verifyAttachmentOnlySidebarLifecycle,
  verifyBackgroundTaskWindowLifecycle,
  verifyCrossProviderSwitchRetry,
} from './window-attachment-flows.mjs'

import {
  captureVerificationScreenshot,
  enrichTrackedDefaultIssueTitle,
  reloadMainWindow,
  verifyDefaultTaskBoardAssociation,
  verifyExistingTaskBoardAssociation,
  verifyExplicitlyTrackedTask,
  verifyTrackedTaskRunningStatus,
  verifyWorkspaceDocumentTabs,
  waitForControlSelectionOffset,
  waitForControlValue,
  waitForFolderPathReady,
  waitForFolderPickerInitialized,
  waitForPersistedComposerInput,
  waitForWorkbenchDebugState,
  waitForWorkbenchTask,
} from './workspace-flows.mjs'

const PROJECT_AI_INITIAL_INSTRUCTIONS =
  'WEWORK_DESKTOP_E2E_PROJECT_AI_INITIAL: preserve this instruction for the existing conversation.'
const PROJECT_AI_UPDATED_INSTRUCTIONS =
  'WEWORK_DESKTOP_E2E_PROJECT_AI_UPDATED: apply this instruction only to new conversations.'
const PROJECT_AI_MODEL_ID = 'local-model:desktop-e2e-vision-main'
const PROJECT_AI_MODEL_LABEL = 'Desktop E2E DeepSeek Pro Vision Main'
const PROJECT_AI_MODEL_VALUE = `runtime:${PROJECT_AI_MODEL_ID}`
const PROJECT_AI_UPSTREAM_MODEL_ID = 'deepseek-v4-pro'
const REMEMBERED_TASK_MODEL_ID = 'gpt-6.1-sol'
const REMEMBERED_TASK_MODEL_LABEL = 'GPT-6.1 Sol'
const REMEMBERED_TASK_REASONING = 'high'
const GPT_6_1_SOL_MODEL_ID = 'gpt-6.1-sol'
const PROJECT_QUICK_PHRASE_TITLE = 'Project constraint review'
const PROJECT_QUICK_PHRASE_CONTENT = 'Review the project constraints before implementation.'
const DEFAULT_ISSUE_ADDITIONAL_CONTEXT =
  'WEWORK_DESKTOP_E2E_DEFAULT_ISSUE_CONTEXT: preserve this acceptance criterion.'

function escapeLogPath(filePath) {
  return filePath
    .split('\\')
    .map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\\\{1,2}')
}

function startupFailurePattern(dataFile) {
  return new RegExp(`\\[startup\\] failure[\\s\\S]{0,4000}?${escapeLogPath(dataFile)}`)
}

function assertDefaultIssueContextAbsent(request) {
  const serializedRequest = JSON.stringify(request.body)
  assert.ok(
    !serializedRequest.includes('cloud://projects/default-work-items'),
    'The first task request included the empty default Issue reference'
  )
  assert.ok(
    !serializedRequest.includes('Current cloud project: 我的任务'),
    'The first task request included the empty default Issue project context'
  )
  assert.ok(
    !serializedRequest.includes(DEFAULT_ISSUE_ADDITIONAL_CONTEXT),
    'The first task request unexpectedly included later Issue content'
  )
}

function assertDefaultIssueReferenceIncluded(request) {
  const serializedRequest = JSON.stringify(request.body)
  assert.ok(
    !serializedRequest.includes(DEFAULT_ISSUE_ADDITIONAL_CONTEXT),
    'The follow-up request eagerly included the default Issue title'
  )
  assert.match(
    serializedRequest,
    /space_id\\?":\\?"default-work-items\\?"/,
    'The follow-up request did not identify the default Issue project'
  )
  assert.match(
    serializedRequest,
    /item_id\\?":\\?"WORK-\d+\\?"/,
    'The follow-up request did not include the bound default Issue reference'
  )
}

async function openProjectAiSettings(control, projectId) {
  await control.command('hover', `[data-testid="project-row-${projectId}"]`)
  await control.command('clickWhenEnabled', `[data-testid="project-menu-${projectId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    visible: true,
  })
  await control.command('clickWhenEnabled', `[data-testid="edit-project-${projectId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    visible: true,
  })
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  await control.command('clickWhenEnabled', '[data-testid="local-project-settings-ai-tab"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  await control.command('waitFor', '[data-testid="local-project-settings-ai-panel"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
}

async function saveProjectAiSettings(control) {
  await control.command('clickWhenEnabled', '[data-testid="save-local-project-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', {
    visible: false,
    stableMs: 100,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

async function registerProjectPluginMarketplace(control, marketplacePath) {
  await control.command('click', '[data-testid="plugins-button"]')
  await control.command('waitFor', '[data-testid="plugins-workspace"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  if (snapshot.testIds.includes('plugins-add-custom-marketplace-empty-button')) {
    await control.command('click', '[data-testid="plugins-add-custom-marketplace-empty-button"]')
  } else if (snapshot.testIds.includes('plugins-add-marketplace-button')) {
    await control.command('click', '[data-testid="plugins-add-marketplace-button"]')
    await control.command('click', '[data-testid="plugins-add-custom-marketplace-button"]')
  } else {
    await control.command('click', '[data-testid="plugins-create-button"]')
    await control.command('click', '[data-testid="plugins-add-market-option"]')
  }
  await control.command('fill', '[data-testid="plugins-marketplace-path-input"]', {
    value: marketplacePath,
  })
  await control.command('clickWhenEnabled', '[data-testid="plugins-marketplace-save-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command(
    'waitFor',
    `[data-testid="plugins-marketplace-tab-${PLUGIN_MARKETPLACE_NAME}"]`,
    { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
  )
  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

function assertProjectAiRequest(request, { instructions, reasoning }) {
  assert.equal(
    request.body.model,
    PROJECT_AI_UPSTREAM_MODEL_ID,
    'The project default model was not forwarded to Codex'
  )
  assert.equal(
    request.body.reasoning?.effort,
    reasoning,
    'The project reasoning effort was not forwarded to Codex'
  )
  const serializedRequest = JSON.stringify(request.body)
  assert.ok(
    serializedRequest.includes(instructions),
    'The project instructions were not appended to the Codex request'
  )
}

async function sendProjectAiCheckpointPrompt(
  control,
  composerSelector,
  { createsConversation = false } = {}
) {
  const activeTaskIdBefore = createsConversation
    ? (JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).pane
        ?.currentRuntimeTask?.taskId ?? null)
    : null
  const assistantCountBefore = createsConversation
    ? 0
    : Number(await control.command('getElementCount', '[data-testid="message-assistant"]'))
  const requestCount = control.scenarioRequests.get('checkpoint_task')?.length ?? 0
  await sendPrompt(control, composerSelector, CHECKPOINT_TASK_PROMPT)
  if (createsConversation) {
    await waitForWorkbenchDebugState(
      control,
      snapshot => {
        const taskId = snapshot.pane?.currentRuntimeTask?.taskId
        return Boolean(taskId) && taskId !== activeTaskIdBefore
      },
      'The project prompt did not open a new task before the model request check'
    )
  }
  const request = await control.awaitScenarioRequestCount('checkpoint_task', requestCount + 1)
  await waitForWorkbenchDebugState(
    control,
    snapshot => {
      const activeTaskId = snapshot.pane?.currentRuntimeTask?.taskId
      const assistantCount = snapshot.pane?.messageSummary?.byRole?.assistant ?? 0
      return (
        (!createsConversation || (Boolean(activeTaskId) && activeTaskId !== activeTaskIdBefore)) &&
        assistantCount > assistantCountBefore &&
        snapshot.pane?.messageSummary?.activeAssistantMessage === null &&
        snapshot.pane?.messageSummary?.lastMessage?.role === 'assistant'
      )
    },
    'The project conversation did not settle on its completed assistant response'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CHECKPOINT_TASK_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  return request
}

async function waitForProjectComposerPlugin(control) {
  const itemTestId = `composer-plugin-picker-item-plugin:${PLUGIN_NAME}`
  const itemSelector = `[data-testid="${itemTestId}"]`
  await openComposerPluginPicker(control)
  await control.command('fill', '[data-testid="composer-plugin-picker-search"]', {
    value: PLUGIN_DISPLAY_NAME,
  })
  await control.command('waitFor', itemSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  return itemTestId
}

async function selectRememberedTaskModel(control) {
  await selectE2EModel(control, REMEMBERED_TASK_MODEL_ID, REMEMBERED_TASK_MODEL_LABEL)
  await openTaskReasoning(control)
  await control.command('waitFor', '[data-testid="model-control-reasoning-high"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  await control.command('click', '[data-testid="model-control-reasoning-high"]')
  assert.match(
    await control.command('getText', '[data-testid="model-control-reasoning-slider"]'),
    /High|高/,
    'The task composer did not select GPT-6.1 Sol with high reasoning'
  )
  assert.match(
    await control.command('getAttribute', '[data-testid="model-control-reasoning-track"]', {
      value: 'aria-valuetext',
    }),
    /High|高/,
    'The task composer slider did not record high reasoning'
  )
  await control.command('press', 'body', { key: 'Escape' })
}

async function verifyProjectAiSettings({
  codexHome,
  composerSelector,
  control,
  projectId,
  setPhase,
}) {
  const newConversationSelector = `[data-testid="project-row-${projectId}"] [data-testid="project-new-conversation-button"]`

  setPhase('project-ai-settings-defaults')
  await openProjectAiSettings(control, projectId)
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-instructions-input"]'),
    '',
    'A new local project unexpectedly inherited project instructions'
  )
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-model-select"]'),
    '',
    'A new local project did not initially follow the global model'
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-01-defaults.png')
  await saveProjectAiSettings(control)

  setPhase('project-ai-settings-follow-global-model-memory')
  control.setScenario('checkpoint_task')
  await selectRememberedTaskModel(control)
  const inheritedConversationRequest = await sendProjectAiCheckpointPrompt(
    control,
    composerSelector,
    { createsConversation: true }
  )
  assert.equal(
    inheritedConversationRequest.body.model,
    REMEMBERED_TASK_MODEL_ID,
    'The follow-global project did not use the selected global model'
  )
  assert.equal(
    inheritedConversationRequest.body.reasoning?.effort,
    REMEMBERED_TASK_REASONING,
    'The follow-global project did not use the selected global reasoning effort'
  )
  await control.command('clickWhenEnabled', newConversationSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForE2EModelLabel(control, [REMEMBERED_TASK_MODEL_LABEL])
  await openTaskReasoning(control)
  assert.match(
    await control.command('getText', '[data-testid="model-control-reasoning-slider"]'),
    /High|高/,
    'The follow-global project did not remember the selected model and reasoning effort'
  )
  assert.match(
    await control.command('getAttribute', '[data-testid="model-control-reasoning-track"]', {
      value: 'aria-valuetext',
    }),
    /High|高/,
    'The follow-global project slider did not remember high reasoning'
  )
  await control.command('press', 'body', { key: 'Escape' })
  await captureVerificationScreenshot(
    control,
    'project-ai-settings-01-follow-global-model-remembered.png'
  )

  setPhase('project-ai-settings-configure')
  await openProjectAiSettings(control, projectId)
  await control.command('fill', '[data-testid="local-project-instructions-input"]', {
    value: PROJECT_AI_INITIAL_INSTRUCTIONS,
  })
  await control.command('select', '[data-testid="local-project-model-select"]', {
    value: PROJECT_AI_MODEL_VALUE,
  })
  await waitForControlValue(
    control,
    '[data-testid="local-project-model-select"]',
    PROJECT_AI_MODEL_VALUE,
    'The project default model selection did not update'
  )
  await control.command('select', '[data-testid="local-project-reasoning-select"]', {
    value: 'low',
  })
  await waitForControlValue(
    control,
    '[data-testid="local-project-reasoning-select"]',
    'low',
    'The project reasoning selection did not update'
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-02-configured.png')
  await control.command('click', '[data-testid="local-project-settings-quick-phrases-tab"]')
  await control.command('click', '[data-testid="local-project-add-quick-phrase-button"]')
  await control.command('fill', '[data-testid="local-project-quick-phrase-title-input"]', {
    value: PROJECT_QUICK_PHRASE_TITLE,
  })
  await control.command('fill', '[data-testid="local-project-quick-phrase-content-input"]', {
    value: PROJECT_QUICK_PHRASE_CONTENT,
  })
  await control.command('click', '[data-testid="local-project-quick-phrase-save-button"]')
  await control.command('waitFor', '[data-testid="local-project-settings-quick-phrases-panel"]', {
    text: PROJECT_QUICK_PHRASE_TITLE,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await saveProjectAiSettings(control)

  setPhase('project-ai-settings-persisted')
  await openProjectAiSettings(control, projectId)
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-instructions-input"]'),
    PROJECT_AI_INITIAL_INSTRUCTIONS,
    'The project instructions were not restored after saving'
  )
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-model-select"]'),
    PROJECT_AI_MODEL_VALUE,
    'The project default model was not restored after saving'
  )
  assert.equal(
    await control.command('getValue', '[data-testid="local-project-reasoning-select"]'),
    'low',
    'The project reasoning effort was not restored after saving'
  )
  await control.command('click', '[data-testid="local-project-settings-quick-phrases-tab"]')
  await control.command('waitFor', '[data-testid="local-project-settings-quick-phrases-panel"]', {
    text: PROJECT_QUICK_PHRASE_TITLE,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'project-ai-settings-03-persisted.png')

  setPhase('project-plugin-install')
  await control.command('click', '[data-testid="local-project-settings-plugins-tab"]')
  await control.command('waitFor', '[data-testid="local-project-plugin-search"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="local-project-plugin-search"]', {
    value: PLUGIN_DISPLAY_NAME,
  })
  await control.command('waitFor', `[data-testid="local-project-plugin-toggle-${PLUGIN_NAME}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'project-ai-settings-04-plugin-marketplace.png')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="local-project-plugin-toggle-${PLUGIN_NAME}"]`,
    { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
  )
  await waitForSnapshot(
    control,
    snapshot => /移出项目|Remove from project/.test(snapshot.text),
    'The project plugin toggle did not switch to its installed state',
    WORKBENCH_READY_TIMEOUT_MS,
    `[data-testid="local-project-plugin-toggle-${PLUGIN_NAME}"]`
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-05-plugin-installed.png')
  await saveProjectAiSettings(control)
  const codexConfig = await readFile(join(codexHome, 'config.toml'), 'utf8')
  assert.ok(
    codexConfig.includes(`[plugins."${PLUGIN_NAME}@${PLUGIN_MARKETPLACE_NAME}"]`) &&
      codexConfig.includes('enabled = false'),
    'The project plugin package was not cached with global enablement disabled'
  )

  setPhase('project-ai-settings-new-conversation')
  await control.command('clickWhenEnabled', newConversationSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForE2EModelLabel(control, [PROJECT_AI_MODEL_LABEL])
  await waitForComposerFocus(
    control,
    DEFAULT_STEP_TIMEOUT_MS,
    'The new project conversation did not focus the composer before opening quick phrases'
  )
  await control.command('clickWhenEnabled', '[data-testid="quick-phrase-button"]', {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="quick-phrase-menu"]', {
    text: PROJECT_QUICK_PHRASE_TITLE,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const quickPhraseSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  const projectQuickPhraseTestId = quickPhraseSnapshot.testIds.find(testId =>
    testId.startsWith('project-quick-phrase-option-')
  )
  assert.ok(projectQuickPhraseTestId, 'The project quick phrase did not appear in the composer')
  await captureVerificationScreenshot(control, 'project-ai-settings-06-project-quick-phrase.png')
  await control.command('click', `[data-testid="${projectQuickPhraseTestId}"]`)
  await waitForControlValue(
    control,
    composerSelector,
    PROJECT_QUICK_PHRASE_CONTENT,
    'Selecting the project quick phrase did not update the composer'
  )
  await control.command('fill', composerSelector, { value: '' })
  const composerPluginItemTestId = await waitForProjectComposerPlugin(control)
  await captureVerificationScreenshot(control, 'project-ai-settings-06-new-conversation.png')
  await control.command('clickWhenEnabled', `[data-testid="${composerPluginItemTestId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="composer-plugin-picker"]', {
    visible: false,
    stableMs: 100,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  control.setScenario('checkpoint_task')
  const initialRequest = await sendProjectAiCheckpointPrompt(control, composerSelector, {
    createsConversation: true,
  })
  assertProjectAiRequest(initialRequest, {
    instructions: PROJECT_AI_INITIAL_INSTRUCTIONS,
    reasoning: 'low',
  })
  await captureVerificationScreenshot(control, 'project-ai-settings-07-initial-response.png')

  setPhase('project-ai-settings-update')
  await openProjectAiSettings(control, projectId)
  await control.command('fill', '[data-testid="local-project-instructions-input"]', {
    value: PROJECT_AI_UPDATED_INSTRUCTIONS,
  })
  await control.command('select', '[data-testid="local-project-reasoning-select"]', {
    value: 'high',
  })
  await waitForControlValue(
    control,
    '[data-testid="local-project-reasoning-select"]',
    'high',
    'The updated project reasoning selection did not settle'
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-08-updated.png')
  await saveProjectAiSettings(control)

  setPhase('project-ai-settings-existing-conversation')
  const existingConversationRequest = await sendProjectAiCheckpointPrompt(control, composerSelector)
  assertProjectAiRequest(existingConversationRequest, {
    instructions: PROJECT_AI_INITIAL_INSTRUCTIONS,
    reasoning: 'low',
  })
  assert.ok(
    !JSON.stringify(existingConversationRequest.body).includes(PROJECT_AI_UPDATED_INSTRUCTIONS),
    'Changing project settings modified the existing conversation instructions'
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-09-existing-conversation.png')

  setPhase('project-ai-settings-next-conversation')
  await control.command('clickWhenEnabled', newConversationSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const updatedConversationRequest = await sendProjectAiCheckpointPrompt(
    control,
    composerSelector,
    { createsConversation: true }
  )
  assertProjectAiRequest(updatedConversationRequest, {
    instructions: PROJECT_AI_UPDATED_INSTRUCTIONS,
    reasoning: 'high',
  })
  assert.ok(
    !JSON.stringify(updatedConversationRequest.body).includes(PROJECT_AI_INITIAL_INSTRUCTIONS),
    'A new conversation retained obsolete project instructions'
  )
  await captureVerificationScreenshot(control, 'project-ai-settings-10-next-conversation.png')

  setPhase('project-ai-settings-remember-task-model')
  await control.command('clickWhenEnabled', newConversationSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await selectRememberedTaskModel(control)
  const overriddenConversationRequest = await sendProjectAiCheckpointPrompt(
    control,
    composerSelector,
    { createsConversation: true }
  )
  assert.equal(
    overriddenConversationRequest.body.model,
    REMEMBERED_TASK_MODEL_ID,
    'The task-specific model override was not forwarded to Codex'
  )
  assert.equal(
    overriddenConversationRequest.body.reasoning?.effort,
    REMEMBERED_TASK_REASONING,
    'The task-specific reasoning effort was not forwarded to Codex'
  )
  assert.ok(
    JSON.stringify(overriddenConversationRequest.body).includes(PROJECT_AI_UPDATED_INSTRUCTIONS),
    'The task-specific model override dropped the project instructions'
  )

  setPhase('project-ai-settings-next-task-restores-project-default')
  await control.command('clickWhenEnabled', newConversationSelector)
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await waitForE2EModelLabel(control, [PROJECT_AI_MODEL_LABEL])
  await openTaskReasoning(control)
  assert.match(
    await control.command('getText', '[data-testid="model-control-reasoning-slider"]'),
    /High|高/,
    'The next task did not restore the project model and reasoning effort'
  )
  assert.match(
    await control.command('getAttribute', '[data-testid="model-control-reasoning-track"]', {
      value: 'aria-valuetext',
    }),
    /High|高/,
    'The next task slider did not restore high reasoning'
  )
  await control.command(
    'waitFor',
    '[data-testid="model-simple-name-viewport"][data-marquee="true"]',
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS, visible: true }
  )
  const layoutMetrics = JSON.parse(
    await control.command(
      'getElementMetrics',
      [
        '[data-testid="model-selector-menu"]',
        '[data-testid="model-advanced-toggle"]',
        '[data-testid="model-selection-mode"]',
        '[data-testid="model-simple-name-viewport"]',
        '[data-testid="model-simple-name"]',
        '[data-testid="model-simple-list-action"]',
        '[data-testid="model-advanced-panel"]',
        '[data-testid="model-slider-description"]',
      ].join(', '),
      { value: 'includeText' }
    )
  )
  const layoutByTestId = new Map(layoutMetrics.map(item => [item.testId, item]))
  const menuMetrics = layoutByTestId.get('model-selector-menu')
  const toggleMetrics = layoutByTestId.get('model-advanced-toggle')
  const modeMetrics = layoutByTestId.get('model-selection-mode')
  const viewportMetrics = layoutByTestId.get('model-simple-name-viewport')
  const nameMetrics = layoutByTestId.get('model-simple-name')
  const listActionMetrics = layoutByTestId.get('model-simple-list-action')
  const sliderPanelMetrics = layoutByTestId.get('model-advanced-panel')
  const descriptionMetrics = layoutByTestId.get('model-slider-description')
  assert.ok(
    menuMetrics &&
      toggleMetrics &&
      modeMetrics &&
      viewportMetrics &&
      nameMetrics &&
      listActionMetrics &&
      sliderPanelMetrics &&
      descriptionMetrics,
    `Missing model selector layout metrics: ${JSON.stringify(layoutMetrics)}`
  )
  assert.ok(
    nameMetrics.height <= 32 && nameMetrics.width > viewportMetrics.width,
    `Long model name must stay single-line and marquee inside its viewport: ${JSON.stringify({ nameMetrics, viewportMetrics })}`
  )
  assert.ok(
    viewportMetrics.right <= listActionMetrics.left + 1,
    `Model name viewport must not overlap the model list action: ${JSON.stringify({ viewportMetrics, listActionMetrics })}`
  )
  assert.ok(
    Math.abs(modeMetrics.left - viewportMetrics.left) <= 1,
    `Selection mode label must align flush with the model name viewport: ${JSON.stringify({ modeMetrics, viewportMetrics })}`
  )
  assert.ok(
    toggleMetrics.bottom <= sliderPanelMetrics.top + 1 &&
      sliderPanelMetrics.bottom <= descriptionMetrics.top + 1 &&
      descriptionMetrics.bottom <= menuMetrics.bottom + 1,
    `Model summary, slider, and description must not overlap or clip: ${JSON.stringify({ menuMetrics, toggleMetrics, sliderPanelMetrics, descriptionMetrics })}`
  )
  await captureVerificationScreenshot(
    control,
    'project-ai-settings-11-next-task-project-default.png'
  )
  await control.command('press', 'body', { key: 'Escape' })
}

async function verifyLocalModelRouting({
  composerSelector,
  control,
  modelSwitchVerification,
  newConversationSelector,
  projectRowSelector,
  setPhase,
  workspacePath,
}) {
  setPhase('model-catalog-refresh-task')
  control.setScenario('checkpoint_task')
  await sendPromptUntilScenarioRequest(
    control,
    composerSelector,
    CHECKPOINT_TASK_PROMPT,
    'checkpoint_task',
    WORKBENCH_READY_TIMEOUT_MS
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CHECKPOINT_TASK_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  setPhase('model-catalog-refresh')
  const modelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="model-selector-button"]`
  await control.command('waitFor', modelSelector, {
    enabled: true,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  // The compact panel requires a model whose catalog declares reasoning levels.
  await selectE2EModel(control, REMEMBERED_TASK_MODEL_ID, REMEMBERED_TASK_MODEL_LABEL)
  await waitForSnapshot(
    control,
    snapshot =>
      snapshot.text.includes(REMEMBERED_TASK_MODEL_LABEL) && !/下一轮|Next/.test(snapshot.text),
    'The selected model did not apply before catalog refresh',
    WORKBENCH_READY_TIMEOUT_MS,
    modelSelector
  )
  const selectedModelLabel = await control.command('getText', modelSelector)
  assert.ok(selectedModelLabel.includes(REMEMBERED_TASK_MODEL_LABEL))
  assert.doesNotMatch(selectedModelLabel, /下一轮|Next/)

  setPhase('model-catalog-chatgpt-picker')
  await openTaskReasoning(control, modelSelector)
  await control.command('waitFor', '[data-testid="model-simple-header"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  await control.command('waitFor', '[data-testid="model-simple-source"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    visible: true,
  })
  assert.ok(
    (await control.command('getText', '[data-testid="model-simple-source"]')).trim(),
    'The compact model picker did not identify the selected model source'
  )
  const compactPicker = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    compactPicker.testIds.includes('model-advanced-panel'),
    'The ChatGPT-style compact model picker did not expose its model power slider'
  )

  const gpt61SolMenu = await ensureModelOptionVisible(control, GPT_6_1_SOL_MODEL_ID, modelSelector)
  assert.ok(
    gpt61SolMenu.testIds.includes(`model-option-${GPT_6_1_SOL_MODEL_ID}`),
    'The Codex model selector did not expose GPT-6.1 Sol'
  )
  assert.ok(
    gpt61SolMenu.testIds.includes('model-source-local-chatgpt'),
    'The advanced model picker did not expose the local ChatGPT account source'
  )
  await control.command('press', 'body', { key: 'Escape' })
  await control.command('waitFor', modelSelector, {
    text: selectedModelLabel,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  setPhase('model-catalog-refresh')
  await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
  const refreshSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.ok(
    refreshSnapshot.testIds.includes('model-selector-button'),
    'The model selector disappeared while refreshing an already loaded model catalog'
  )
  assert.ok(
    !refreshSnapshot.testIds.includes('model-selector-loading'),
    'The model selector was replaced by a blank loading placeholder during catalog refresh'
  )
  await control.command('waitFor', modelSelector, {
    text: selectedModelLabel,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  setPhase('model-catalog-refresh-failure')
  await control.command('failNextLocalCodexModelList', '')
  await control.command('waitFor', modelSelector, {
    text: selectedModelLabel,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const failedRefreshSnapshot = JSON.parse(
    await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
  )
  assert.ok(
    failedRefreshSnapshot.testIds.includes('model-selector-button'),
    'The model selector disappeared after the local Codex catalog refresh failed'
  )
  assert.ok(
    !failedRefreshSnapshot.testIds.includes('model-selector-loading'),
    'The failed local Codex catalog refresh left a blank loading placeholder'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CHECKPOINT_TASK_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'model-catalog-refresh-failure.png')

  const initialResponseTimeoutMs = 30_000
  for (const [switchIndex, switchCase] of LOCAL_MODEL_SWITCH_CASES.entries()) {
    setPhase(`local-model-switch-${switchCase.id}`)
    const sourceModel = LOCAL_MODEL_CASES.find(
      model => model.protocol === switchCase.sourceProtocol
    )
    const targetModel = LOCAL_MODEL_CASES.find(
      model => model.protocol === switchCase.targetProtocol
    )
    assert.ok(sourceModel, `Missing ${switchCase.sourceProtocol} local switch source`)
    assert.ok(targetModel, `Missing ${switchCase.targetProtocol} local switch target`)
    for (const model of LOCAL_MODEL_CASES) {
      control.localProtocolStates.set(model.protocol, { stage: 'initial', requests: [] })
    }
    control.localProtocolStates.set(sourceModel.protocol, {
      stage: 'model_switch_source',
      requests: [],
    })
    control.localProtocolStates.set(targetModel.protocol, {
      stage: 'model_switch_target',
      requests: [],
    })
    await rm(join(workspacePath, LOCAL_MODEL_SWITCH_ARTIFACT), { force: true })
    await control.command('clickWhenEnabled', newConversationSelector)
    await control.command('waitFor', composerSelector, {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await selectE2EModel(control, sourceModel.optionIds, sourceModel.labels)
    await sendPrompt(control, composerSelector, LOCAL_MODEL_SWITCH_INITIAL_PROMPT)
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: LOCAL_MODEL_SWITCH_INITIAL_COMPLETE,
      timeoutMs: initialResponseTimeoutMs,
    })
    await sendPrompt(control, composerSelector, LOCAL_MODEL_SWITCH_FOLLOW_UP_PROMPT)
    await control.command('waitFor', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR, {
      visible: true,
      timeoutMs: initialResponseTimeoutMs,
    })
    const sourceRequestsBeforeSwitch = control.localProtocolStates.get(sourceModel.protocol)
      ?.requests.length
    assert.ok(
      sourceRequestsBeforeSwitch && sourceRequestsBeforeSwitch >= 3,
      `${switchCase.id} did not complete its source tool loop and failed follow-up`
    )
    if (switchIndex === 0) {
      await prepareCompletedTurnScreenshot(control)
      await captureVerificationScreenshot(control, 'model-switch-retry-01-failed.png')
    }
    await control.command('scrollIntoView', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR)
    await control.command('clickWhenEnabled', ACTIVE_SWITCH_MODEL_RETRY_SELECTOR, {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="model-selector-menu"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    if (switchIndex === 0) {
      await captureVerificationScreenshot(
        control,
        'model-switch-retry-02-picker-open.png',
        '[data-testid="model-selector-menu"]'
      )
    }
    await selectE2EModel(control, targetModel.optionIds, targetModel.labels)
    if (switchIndex === 0) {
      await captureVerificationScreenshot(control, 'model-switch-retry-03-target-selected.png')
    }
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: LOCAL_MODEL_SWITCH_COMPLETE,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(
      await readFile(join(workspacePath, LOCAL_MODEL_SWITCH_ARTIFACT), 'utf8'),
      LOCAL_MODEL_SWITCH_ARTIFACT_CONTENT,
      `${switchCase.id} did not execute its source tool call before switching`
    )
    const sourceSwitchState = control.localProtocolStates.get(sourceModel.protocol)
    const targetSwitchState = control.localProtocolStates.get(targetModel.protocol)
    assert.equal(
      sourceSwitchState?.requests.length,
      sourceRequestsBeforeSwitch,
      `${switchCase.id} retried through the old custom model`
    )
    assert.equal(
      targetSwitchState?.stage,
      'model_switch_target_complete',
      `${switchCase.id} did not complete the automatic same-conversation retry`
    )
    await waitForE2EModelLabel(control, targetModel.labels)
    await waitForSnapshot(
      control,
      snapshot => !/下一轮|Next/.test(snapshot.text),
      `${switchCase.id} left the applied model marked as next-turn only`,
      DEFAULT_STEP_TIMEOUT_MS,
      '[data-testid="model-selector-button"]'
    )
    modelSwitchVerification.push({
      direction: switchCase.id,
      sourceProtocol: sourceModel.protocol,
      targetProtocol: targetModel.protocol,
      sourceRequestCount: sourceSwitchState.requests.length,
      targetRequestCount: targetSwitchState.requests.length,
      targetHistoryVerified: targetSwitchState.historyVerified === true,
      toolArtifactVerified: true,
      completed: true,
    })
    if (switchIndex === 0) {
      await prepareCompletedTurnScreenshot(control)
      await captureVerificationScreenshot(control, 'model-switch-retry-04-completed.png')
    }
  }

  setPhase('provider-switch-retry')
  await verifyCrossProviderSwitchRetry(control, composerSelector)
  setPhase('local-vision-sidecar')
  await verifyVisionSidecar({
    composerSelector,
    control,
    modelCase: LOCAL_VISION_SIDECAR_CASE,
    projectRowSelector,
  })
  await writeFile(
    join(resultDir, 'model-switch-protocol-verification.json'),
    `${JSON.stringify(modelSwitchVerification, null, 2)}\n`,
    'utf8'
  )
  assert.deepEqual(
    modelSwitchVerification.map(result => result.direction),
    LOCAL_MODEL_SWITCH_CASES.map(result => result.id),
    'The model-routing E2E did not verify all six protocol directions'
  )
  if (MODEL_SWITCH_ONLY) return

  setPhase('local-model-protocol-matrix')
  await verifyModelProtocolMatrix({
    cases: LOCAL_CUSTOM_MODEL_PROTOCOL_MATRIX_CASES,
    composerSelector,
    control,
    newConversationSelector: `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
    screenshotPrefix: 'local-matrix',
    workspacePath,
  })
}

async function writeLocalHarnessDiagnostics(control, resultDir) {
  await writeFile(
    join(resultDir, 'local-harness-diagnostics.json'),
    `${await control.command('getLocalHarnessDiagnostics', 'body', { timeoutMs: 5000 })}\n`,
    'utf8'
  )
}

async function main() {
  const releaseAssetToken = process.env.WEWORK_E2E_RELEASE_ASSET_TOKEN
  delete process.env.WEWORK_E2E_RELEASE_ASSET_TOKEN
  validateDesktopSegmentOptions()
  const realModel =
    DESKTOP_SEGMENT === 'model-compatibility' ? process.env.WEWORK_E2E_REAL_MODEL : undefined
  const runsProjectPluginE2E = DESKTOP_SEGMENT === 'project-ai-settings'
  const permissionModes = DESKTOP_SEGMENT === 'permission-modes'
  const permissionEnvironment = permissionModes
    ? {
        WEGENT_CODEX_MCP_URL_TIMEOUT_MS: String(MCP_URL_TIMEOUT_MS),
        WEGENT_CODEX_MCP_FORM_TIMEOUT_MS: String(MCP_FORM_TIMEOUT_MS),
        WEWORK_E2E_UNANSWERED_MCP_APPROVAL_SERVER: UNANSWERED_MCP_APPROVAL_SERVER,
        VITE_WEWORK_E2E: 'true',
      }
    : {}
  await mkdir(resultDir, { recursive: true })
  await markDesktopE2EResultActive(resultDir, { ownerProcessId: process.pid })
  console.log(`[desktop-e2e] ${realModel ? 'temporary ' : ''}result directory: ${resultDir}`)
  const workspacePath = join(resultDir, 'workspace')
  const secondaryProjectPath = join(resultDir, 'Codex', 'secondary-project-root')
  const composerProjectPath = join(resultDir, 'composer-project')
  const usesDefaultUserData = UPGRADE_DIAGNOSTIC_CHECKPOINTS.includes(DESKTOP_SEGMENT)
  const nativeApplicationData = usesDefaultUserData ? desktopApplicationDataDirectory() : null
  if (nativeApplicationData) await mkdir(nativeApplicationData, { recursive: true })
  const upgradeHome = nativeApplicationData
    ? await resolveUpgradeUserHome(resultDir, nativeApplicationData)
    : null
  const homePath = upgradeHome?.homePath ?? join(resultDir, 'home')
  const executorHome = usesDefaultUserData
    ? join(homePath, '.wegent/workbench/wework/default')
    : join(resultDir, 'executor-home')
  const codexHome = join(executorHome, 'codex')
  const codexSqliteHome = join(tmpdir(), 'wework-desktop-e2e', String(process.pid), 'codex-sqlite')
  const nativeCodexHome = join(resultDir, 'native-codex')
  const staleBundledMarketplacePath = join(resultDir, 'stale-wework-personal')
  const pluginMarketplacePath = join(resultDir, 'plugin-marketplace')
  const marketplacePluginPath = join(resultDir, 'marketplace-plugin')
  const officialPluginRepositoryPath = join(resultDir, 'openai-plugins')
  // Cover the production path resolver in the existing upgrade flow. Other
  // checkpoints retain explicit userData isolation, including rollback coverage.
  const electronUserDataDirectory = usesDefaultUserData
    ? join(homePath, '.wegent/workbench/wework/default/user-data')
    : join(resultDir, 'electron-user-data')
  const appLogPath = join(resultDir, 'app.log')
  const executorLogPath = join(resultDir, 'executor.log')
  await Promise.all([
    mkdir(workspacePath, { recursive: true }),
    mkdir(secondaryProjectPath, { recursive: true }),
    mkdir(composerProjectPath, { recursive: true }),
    mkdir(homePath, { recursive: true }),
    mkdir(codexSqliteHome, { recursive: true }),
    mkdir(electronUserDataDirectory, { recursive: true, mode: 0o700 }),
  ])
  await prepareNativeKeychainPreferences(homePath)
  // Desktop scenarios own their viewport instead of inheriting first-launch defaults.
  // The host clamps these bounds to each runner's available display, as before.
  // Exercise consent explicitly; the product default already marks it as asked.
  await writeFile(
    join(electronUserDataDirectory, 'app-preferences.json'),
    `${JSON.stringify({
      telemetryConsentAsked: false,
      telemetryEnabled: false,
      mainWindowState: {
        bounds: { x: 0, y: 0, width: 1440, height: 960 },
        maximized: true,
      },
    })}\n`,
    { flag: 'wx', mode: 0o600 }
  )
  // Background update dialogs steal focus from unrelated keyboard scenarios.
  // Update scenarios still exercise explicit checks and downloads.
  await writeFile(
    join(electronUserDataDirectory, 'renderer-local-storage.json'),
    `${JSON.stringify({
      version: 1,
      entries: { 'wework:autoDownloadUpdates': 'false' },
    })}\n`,
    { flag: 'wx', mode: 0o600 }
  )
  await writeFile(join(homePath, '.zshrc'), '# Wework desktop E2E shell\n')
  await Promise.all([
    writeFile(join(workspacePath, GIT_SEED_NAME), GIT_SEED_CONTENT),
    writeFile(
      join(workspacePath, FILE_PANEL_LINK_NAME),
      `${GIT_SEED_CONTENT}${FILE_PREVIEW_RESTORE_MARKER}\n`
    ),
  ])
  await writeFile(join(workspacePath, 'auth.ts'), 'export const authenticated = true\n')
  await writeFile(
    join(workspacePath, IMAGE_ARTIFACT_NAME),
    Buffer.from(IMAGE_ARTIFACT_BASE64, 'base64')
  )
  if (RUNS_PLUGIN_E2E) {
    assert.equal(
      await pathExists(join(codexHome, 'config.toml')),
      false,
      'The isolated Wework Codex home was not blank before application startup'
    )
    if (shouldRunPluginSegment('plugin-lifecycle')) {
      await createOfficialPluginMarketplaceFixture({
        marketplaceRoot: pluginMarketplacePath,
        repositoryRoot: officialPluginRepositoryPath,
      })
    }
    await createPluginMarketplaceFixture(marketplacePluginPath)
    await mkdir(nativeCodexHome, { recursive: true })
    await mkdir(join(staleBundledMarketplacePath, '.agents', 'plugins'), { recursive: true })
    await writeFile(
      join(staleBundledMarketplacePath, '.agents', 'plugins', 'marketplace.json'),
      `${JSON.stringify({ name: 'wework-personal', plugins: [] }, null, 2)}\n`
    )
    await writeFile(
      join(nativeCodexHome, 'config.toml'),
      '# desktop-e2e-native-home-marker\nmodel = "native-model-that-must-not-migrate"\n'
    )
  } else if (runsProjectPluginE2E) {
    await createPluginMarketplaceFixture(marketplacePluginPath)
  }
  await runChecked('git', ['init'], { cwd: workspacePath })
  // Fixture assertions compare exact bytes after Git snapshot restoration.
  await runChecked('git', ['config', 'core.autocrlf', 'false'], { cwd: workspacePath })
  await runChecked('git', ['config', 'user.name', 'Wework Desktop E2E'], { cwd: workspacePath })
  await runChecked('git', ['config', 'user.email', 'desktop-e2e@wework.local'], {
    cwd: workspacePath,
  })
  await runChecked(
    'git',
    ['add', GIT_SEED_NAME, FILE_PANEL_LINK_NAME, 'auth.ts', IMAGE_ARTIFACT_NAME],
    {
      cwd: workspacePath,
    }
  )
  await runChecked('git', ['commit', '-m', 'test: initialize desktop e2e workspace'], {
    cwd: workspacePath,
  })

  // Codex caches skill discovery errors. Finish both files before the first workspace scan.
  if (shouldRunModelRouting() || MIXED_TOOL_TURNS_ONLY) {
    await prepareModelMatrixSkills(workspacePath)
  }

  const appIdentifier = `io.wecode.wework.e2e.run${process.pid}`
  let desktopScenario
  const control = new DesktopE2EServer(workspacePath, workspacePath, null, {
    enableMarketplaceConnectorAppsStub: RUNS_PLUGIN_E2E || runsProjectPluginE2E,
  })
  control.matrixEvidenceDirectory = resultDir
  const modelSwitchVerification = []
  let app
  const applicationProcessHistory = []
  let appBundlePath
  let blockingNetworkProxy
  let cloudEnvironment
  let cloudHistorySearch
  let nativeCloudLogin
  let phase = 'startup'
  let desktopScenarioVerified = false
  let testFailed = false
  let finishResourceBudget
  const stopAsyncDiagnostics = startAsyncResourceDiagnostics(
    join(resultDir, 'node-async-resource-diagnostics.jsonl')
  )
  const interrupt = () =>
    control.fail(
      new Error(
        realModel
          ? 'Real model compatibility test interrupted'
          : 'Desktop E2E checkpoint interrupted'
      )
    )
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    await control.start()
    // Publish bound ports for scenarios without releasing the listening sockets.
    process.env.WEWORK_E2E_MODEL_SERVER_PORT = new URL(control.url).port
    process.env.WEWORK_E2E_CONTROL_SERVER_PORT = new URL(control.controlUrl).port
    desktopScenario = await loadDesktopScenario(process.env.WEWORK_E2E_DESKTOP_SCENARIO_MODULE, {
      appIdentifier,
      checkpoint: SELECTED_DESKTOP_SEGMENT,
      realModel,
      async measureCheckpoint(checkpoint, run) {
        const finish = await startResourceBudget(checkpoint, cloudEnvironment, resultDir)
        try {
          await run()
        } catch (error) {
          await finish({ failed: true }).catch(console.error)
          throw error
        }
        await finish()
      },
      captureScreenshot: (control, name, selector, options) =>
        captureVerificationScreenshot(control, name, selector, options),
      codexSqliteHome,
      codexHome,
      executorHome,
      electronUserDataDirectory,
      usesDefaultUserData,
      homePath,
      upgradeHome,
      resultDir,
      releaseAssetToken,
      standalone: DESKTOP_SCENARIO_ONLY,
      uiTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      modelResponseTimeoutMs: Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000),
      recordScenarioRequest: (scenario, request) =>
        control.recordScenarioRequest(scenario, request),
      restartDesktopApp: options => restartDesktopApp(options),
      workbenchReadyTimeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      workspacePath,
    })
    if (DESKTOP_SCENARIO_ONLY && !desktopScenario) {
      throw new Error('Desktop scenario-only mode requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE')
    }
    control.setDesktopScenario(desktopScenario)
    if (RUNS_PLUGIN_E2E) {
      blockingNetworkProxy = new BlockingNetworkProxy()
      await blockingNetworkProxy.start()
    }
    const withoutCodex = process.env.WEWORK_E2E_WITHOUT_CODEX === '1'
    if (withoutCodex && !desktopScenario?.supportsWithoutCodex) {
      throw new Error('The selected desktop checkpoint does not declare Codex-free support')
    }
    const codexBinary = withoutCodex ? undefined : await resolveDesktopCodexBinary()
    if (codexBinary) {
      const codexVersion = commandOutput(codexBinary, ['--version'])
      assert.ok(codexVersion.length > 0, 'Real Codex did not return a version')
      console.log(`Using real Codex: ${codexVersion}`)
    }
    const executorTraceEnvironment =
      process.platform === 'linux' &&
      ['collaboration-remote-agent-dispatch', 'stand-in-cloud'].includes(SELECTED_DESKTOP_SEGMENT)
        ? {
            WEWORK_PROCESS_TRACE: '1',
            // Enable only the process events carrying the actual sandbox type.
            RUST_LOG: `${process.env.RUST_LOG || 'error'},codex_otel.log_only[{sandbox.type}]=info`,
          }
        : {}
    let executorBinary
    if (withoutCodex) {
      assert.ok(process.env.WEWORK_E2E_APP_BIN, 'Codex-free desktop E2E requires a packaged app')
      executorBinary = await assertCodexFreeDesktopBuild(
        {
          appBinary: process.env.WEWORK_E2E_APP_BIN,
          executorBinary: process.env.WEWORK_E2E_EXECUTOR_BIN,
        },
        process.env
      )
    }
    let configuredElectronCoreRuntimeRoot =
      process.env.WEWORK_E2E_HARNESS_RUNTIME_ROOT?.trim() || null
    const scenarioRequiresCloudEnvironment = desktopScenario?.requiresCloudEnvironment === true
    const assistantCheckpoint =
      DESKTOP_SEGMENT?.startsWith('stand-in-') ||
      ['stand-in', 'coordination-runtime', 'dots-closed-loops'].includes(DESKTOP_SEGMENT)
    const localAssistantStory = assistantCheckpoint && !scenarioRequiresCloudEnvironment
    let assistantFixtureToken
    const needsCloudEnvironment =
      CLOUD_ONLY ||
      CLOUD_FEATURES_ONLY ||
      CLOUD_VISION_ONLY ||
      DESKTOP_SEGMENT === 'remote-device-onboarding' ||
      assistantCheckpoint ||
      scenarioRequiresCloudEnvironment
    const startsRemoteExecutor =
      needsCloudEnvironment &&
      !localAssistantStory &&
      desktopScenario?.requiresRemoteExecutor !== false
    if (needsCloudEnvironment) {
      cloudEnvironment = new RealCloudEnvironment({
        backendEnv: desktopScenario?.backendEnv,
        claudeBinary: desktopScenario?.claudeBinary,
        codexBinary,
        validateExecutorLaunch: withoutCodex
          ? (executorBinary, environment) => {
              assert.equal(
                environment.WEGENT_INHERIT_PROCESS_ENVIRONMENT,
                '1',
                'Codex-free peer Executor must retain the verified launch environment'
              )
              return assertCodexFreeDesktopBuild(
                { appBinary: process.env.WEWORK_E2E_APP_BIN, executorBinary },
                environment
              )
            }
          : undefined,
        executorTraceEnvironment,
        initialExecutorLatestVersion:
          SELECTED_DESKTOP_SEGMENT === 'cloud-device-lifecycle'
            ? CLOUD_DEVICE_LIFECYCLE_LATEST_VERSION
            : undefined,
        managedCloudIdentity: CLOUD_ONLY,
        managedConnectionPackages:
          desktopScenario?.managedConnectionPackages ??
          Boolean(desktopScenario?.prepareRemoteExecutor),
        modelServerUrl: control.url,
        modelCatalogOverrides: desktopScenario?.cloudModelCatalogOverrides ?? [],
        remoteExecutorType: desktopScenario?.remoteExecutorType,
        scenarioConfigToml: [
          desktopScenario?.cloudCodexConfigToml ?? '',
          permissionModes
            ? mcpElicitationConfigToml(join(resultDir, 'mcp-elicitation-result.jsonl'))
            : '',
          SELECTED_DESKTOP_SEGMENT === 'resilience'
            ? toolDetailsMcpConfigToml('prompt')
            : shouldConfigureToolDetailsMcp()
              ? toolDetailsMcpConfigToml()
              : '',
          ['model-routing', 'resilience', 'goal-lifecycle'].includes(SELECTED_DESKTOP_SEGMENT)
            ? '[features.multi_agent_v2]\nenabled = true\n'
            : '',
        ].join('\n'),
        workspacePath: desktopScenario?.remoteWorkspacePath ?? workspacePath,
      })
      const servicesReady = Promise.all([
        executorBinary ?? control.guard(buildExecutor()),
        control.guard(
          cloudEnvironment.startBackend({ seedCloudModels: desktopScenario?.requiresCloudModels })
        ),
      ])
      if (
        desktopScenario?.preparesBundledRuntime &&
        !configuredElectronCoreRuntimeRoot &&
        process.env.WEWORK_E2E_APP_BIN
      ) {
        // A single checkpoint has no shard cache. Install the same verified package
        // while its services start, and finish both operations before teardown.
        const [services, runtime] = await Promise.allSettled([
          servicesReady,
          import('./bundled-runtime-cache.mjs').then(({ prepareSharedHarnessRuntime }) =>
            prepareSharedHarnessRuntime(process.env.WEWORK_E2E_APP_BIN, resultDir)
          ),
        ])
        if (services.status === 'rejected') throw services.reason
        if (runtime.status === 'rejected') throw runtime.reason
        configuredElectronCoreRuntimeRoot = runtime.value
      }
      const [builtExecutor] = await servicesReady
      executorBinary = builtExecutor
      if (localAssistantStory)
        assistantFixtureToken = await createStandInFixtureSession(cloudEnvironment)
      if (CLOUD_ONLY && SELECTED_DESKTOP_SEGMENT === 'conversation-state') {
        cloudHistorySearch = createCloudHistorySearchVerification()
        await cloudHistorySearch.prepareCloud(cloudEnvironment)
      }
      await desktopScenario?.prepareCloud?.({
        modelServerUrl: cloudEnvironment.modelServerUrl,
        authToken: cloudEnvironment.authToken,
        backendUrl: cloudEnvironment.backendUrl,
        executeDatabase: (sql, params) => cloudEnvironment.executeDatabase(sql, params),
        executeDatabaseTransaction: statements =>
          cloudEnvironment.executeDatabaseTransaction(statements),
        queryDatabase: (sql, params) => cloudEnvironment.queryDatabase(sql, params),
        publishPluginRelease: options => cloudEnvironment.publishPluginRelease(options),
        publishOfficialSmartApp: sourcePath => cloudEnvironment.publishOfficialSmartApp(sourcePath),
        setFrontendUrl: frontendUrl => cloudEnvironment.restartBackendWithFrontendUrl(frontendUrl),
      })
    } else {
      executorBinary ??= await control.guard(buildExecutor())
    }
    desktopScenario?.setExecutorBinary?.(executorBinary)
    const desktopAppPromise = buildDesktopApp(appIdentifier, codexBinary, Boolean(realModel))
    const desktopApp = startsRemoteExecutor
      ? (
          await Promise.all([
            desktopAppPromise,
            cloudEnvironment.startRemoteExecutor(
              desktopScenario?.prepareRemoteExecutor
                ? await cloudEnvironment.observePreparation('remote-executor-prepare', () =>
                    desktopScenario.prepareRemoteExecutor(executorBinary)
                  )
                : executorBinary,
              permissionModes
                ? ({ appEnvironment }) => Object.assign(appEnvironment, permissionEnvironment)
                : desktopScenario?.prepareRemoteEnvironment
            ),
          ])
        )[0]
      : await desktopAppPromise
    desktopScenario?.setCloudEnvironment?.(
      cloudEnvironment,
      assistantFixtureToken ?? cloudEnvironment?.authToken
    )
    const appBinary = desktopApp.binaryPath
    appBundlePath = desktopApp.appBundlePath
    const resolvedAppCodexBinary = desktopApp.codexBinaryPath ?? codexBinary
    if (codexBinary && !RUNS_PLUGIN_E2E && !realModel) {
      const codexFixtureHome = desktopScenario?.codexFixtureHome ?? codexHome
      const usesModelRoutingSubscription = DESKTOP_SEGMENT === 'model-routing' || MODEL_SWITCH_ONLY
      const modelRoutingConfigToml = usesModelRoutingSubscription
        ? `openai_base_url = "${control.url}/backend-api/codex"\nchatgpt_base_url = "${control.url}/backend-api/"`
        : ''
      // The proxy isolation checkpoints assert the original CONNECT destination.
      const chatGptBaseUrl =
        DESKTOP_SEGMENT === 'plugin-collaboration-composer-isolation'
          ? 'https://chatgpt.com/backend-api/'
          : chatGptTimeoutUrl(control.url)
      const chatGptConfig = `chatgpt_base_url = ${JSON.stringify(chatGptBaseUrl)}`
      await writeCodexConfig(
        codexFixtureHome,
        desktopScenario?.modelServerUrl ?? control.url,
        `${modelRoutingConfigToml || chatGptConfig}\n${desktopScenario?.codexConfigToml ?? ''}\n${
          shouldConfigureToolDetailsMcp() ? toolDetailsMcpConfigToml() : ''
        }\n${
          DESKTOP_SEGMENT === 'permission-modes'
            ? mcpElicitationConfigToml(join(resultDir, 'mcp-elicitation-result.jsonl'))
            : ''
        }`,
        'openai-responses',
        desktopScenario?.modelProviderConfigToml,
        desktopScenario?.modelProviderAuthToml,
        desktopScenario?.modelProviderId,
        desktopScenario?.modelId
      )
      if (usesModelRoutingSubscription) {
        const claims = Buffer.from(
          JSON.stringify({
            exp: Math.floor(Date.now() / 1000) + 3600,
            'https://api.openai.com/auth': {
              chatgpt_account_id: PROVIDER_SWITCH_SUBSCRIPTION_ACCOUNT_ID,
              chatgpt_plan_type: 'pro',
            },
          })
        ).toString('base64url')
        await writeFile(
          join(codexFixtureHome, 'auth.json'),
          `${JSON.stringify({
            auth_mode: 'chatgpt',
            tokens: {
              account_id: PROVIDER_SWITCH_SUBSCRIPTION_ACCOUNT_ID,
              access_token: PROVIDER_SWITCH_SUBSCRIPTION_ACCESS_TOKEN,
              refresh_token: 'wework-model-switch-e2e-refresh',
              id_token: `header.${claims}.signature`,
            },
            last_refresh: new Date().toISOString(),
          })}\n`,
          'utf8'
        )
      } else {
        await writeFile(
          join(codexFixtureHome, 'auth.json'),
          `${JSON.stringify({ OPENAI_API_KEY: MODEL_API_KEY })}\n`,
          'utf8'
        )
      }
    }

    const needsPackagedHarnessRuntime =
      desktopScenario?.requiresPackagedHarnessRuntime === true ||
      SELECTED_DESKTOP_SEGMENT?.startsWith('harness-app-') ||
      (RUNS_PLUGIN_E2E && shouldRunPluginSegment('core-dsh-ui-plugin-composition'))
    const usesReleasePackageRuntimeAssets =
      desktopScenario?.usesReleasePackageRuntimeAssets === true
    const harnessRuntimes = needsPackagedHarnessRuntime
      ? await prepareHarnessRuntimeRoots(appBinary)
      : null
    const electronCoreRuntimeRoot =
      harnessRuntimes?.harnessRuntimeRoot ||
      (usesReleasePackageRuntimeAssets ? null : configuredElectronCoreRuntimeRoot)
    const electronCorePluginsRoot = harnessRuntimes?.corePluginsRoot || null
    if (electronCoreRuntimeRoot) {
      assert.equal(
        await pathExists(electronCoreRuntimeRoot),
        true,
        `Electron desktop E2E Core DSH runtime is unavailable: ${electronCoreRuntimeRoot}`
      )
    }
    const appEnvironment = {
      ...process.env,
      ...executorTraceEnvironment,
      WEWORK_E2E_REAL_MODEL_PROFILE: realModel
        ? process.env.WEWORK_E2E_REAL_MODEL_PROFILE
        : undefined,
      ...(withoutCodex ? { WEGENT_INHERIT_PROCESS_ENVIRONMENT: '1' } : {}),
      CODEX_BINARY_PATH: withoutCodex ? undefined : resolvedAppCodexBinary,
      CODEX_BIN: withoutCodex ? undefined : resolvedAppCodexBinary,
      CODEX_SQLITE_HOME: codexSqliteHome,
      HOME: homePath,
      WORKSPACE_ROOT: join(homePath, '.wegent', 'workspace'),
      WEGENT_STANDALONE_WORKSPACE_ROOT: join(homePath, 'Documents', 'Codex'),
      WEGENT_CODEX_HOME: codexHome,
      WEGENT_EXECUTOR_HOME: executorHome,
      ...permissionEnvironment,
      WEWORK_EXECUTOR_ISOLATION_OVERRIDE: 'false',
      WEGENT_EXECUTOR_LOG_DIR: resultDir,
      WEGENT_EXECUTOR_LOG_FILE: 'executor.log',
      DEVICE_SESSION_GATEWAY_HOST: '127.0.0.1',
      DEVICE_SESSION_GATEWAY_PORT: '0',
      VITE_WEWORK_E2E: 'true',
      WEWORK_E2E_BACKGROUND_WINDOW: process.env.WEWORK_E2E_BACKGROUND_WINDOW ?? '1',
      WEWORK_E2E_DISABLE_COMPONENT_UPDATES: '1',
      WEWORK_E2E_DISABLE_PYTHON_BOOTSTRAP: '1',
      WEWORK_APP_CONFIG_DIR: join(homePath, 'app-config'),
      WEWORK_E2E_CLOUD_BACKEND_URL: cloudEnvironment?.backendUrl ?? control.url,
      WEWORK_E2E_CLOUD_TOKEN:
        assistantFixtureToken ??
        cloudEnvironment?.authToken ??
        desktopScenario?.authToken ??
        'wework-desktop-e2e-cloud-token',
      WEWORK_LIVE_LOGS: '1',
      WEWORK_E2E_CONTROL_URL: control.controlUrl,
      WEWORK_DESKTOP_CONTROL_REGISTRY_DIR: join(resultDir, 'desktop-control'),
      WEWORK_E2E_MODEL_API_KEY: MODEL_API_KEY,
      WEWORK_E2E_MODEL_SERVER_URL: control.url,
      WEWORK_E2E_CODEX_HOME_INITIALIZATION: RUNS_PLUGIN_E2E ? 'true' : 'false',
      WEWORK_E2E_LOCAL_MODELS_CATALOG_READY: CLOUD_ONLY || CLOUD_FEATURES_ONLY ? 'true' : 'false',
      WEWORK_E2E_POSTHOG_HOST: control.url,
      WEWORK_E2E_POSTHOG_KEY: TELEMETRY_TEST_PROJECT_KEY,
      WEWORK_E2E_SEED_LOCAL_MODELS: RUNS_PLUGIN_E2E || MEMORY_ONLY ? 'false' : 'true',
      WEWORK_E2E_TRANSCRIPT_PAGE_SIZE: String(E2E_TRANSCRIPT_PAGE_SIZE),
      WEWORK_E2E_SAVE_DIALOG_PATH: join(resultDir, 'conversation-export-e2e.zip'),
      WEWORK_E2E_STARTUP_SPLASH_CAPTURE: join(resultDir, 'startup-splash.png'),
      WEWORK_E2E_WORKTREE_CREATION_DELAY_MS: '1500',
      WEWORK_EMBEDDED_BROWSER_BRIDGE_ADDR: '127.0.0.1:0',
      WEWORK_EXECUTOR_SIDECAR: withoutCodex ? undefined : executorBinary,
      WEWORK_DESKTOP_RUNTIME: 'electron',
      WEWORK_EXECUTOR_PATH: withoutCodex ? undefined : executorBinary,
      WEWORK_USER_DATA_DIR: electronUserDataDirectory,
      WEWORK_MAIN_LOG_PATH: join(resultDir, 'wework-startup-bootstrap.log'),
      ...(RUNS_PLUGIN_E2E && shouldRunPluginSegment('core-dsh-ui-plugin-composition')
        ? { WEWORK_E2E_EMPTY_CORE_DSH_UI_PROFILE: '1' }
        : {}),
      ...(RUNS_PLUGIN_E2E
        ? {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.proxy',
            GIT_CONFIG_VALUE_0: blockingNetworkProxy.url,
            WEWORK_E2E_NATIVE_CODEX_HOME: nativeCodexHome,
          }
        : {}),
    }
    for (const key of [
      'DEVICE_ID',
      'ELECTRON_RUN_AS_NODE',
      'WEGENT_APP_IPC_DEVICE_ID',
      'WEGENT_APP_IPC_ENDPOINT',
      'WEGENT_APP_IPC_OWNER_TOKEN',
      'WEGENT_APP_IPC_TOKEN',
      'WEGENT_APP_LIFECYCLE_FD',
      'WEGENT_EXECUTOR_BINARY',
      'WEGENT_RUNTIME_AUTH_TOKEN',
      'WEGENT_TASK_ID',
      'WEGENT_TASK_WORKSPACE',
      'WEGENT_WORKSPACE_ROOT',
      'LOCAL_WORKSPACE_ROOT',
      'WEGENT_EXECUTOR_PROJECTS_DIR',
      'WEGENT_WORKBENCH_HOME',
      'WEGENT_CAPABILITIES_HOME',
      'WEGENT_CLAUDE_HOME',
      'CLAUDE_CONFIG_DIR',
      'WEWORK_CORE_DSH_COMMAND',
      'WEWORK_CORE_DSH_URL',
      'WEWORK_CORE_PLUGIN_ROOT',
      'WEWORK_CORE_PLUGINS_SHA256',
      'WEWORK_HARNESS_RESOURCE_ROOT',
      'WEWORK_HARNESS_RUNTIME_ROOT',
      'WEWORK_RELEASE_SUPERVISED',
      'WEWORK_RELEASE_ROOT',
      'WEWORK_ACTIVE_RELEASE_ID',
      'WEWORK_COMPONENT_DATA_DIRECTORY',
      'WEWORK_E2E_RUNTIME_USERPROFILE',
      'WEWORK_E2E_RELEASE_FAILURE_VERSION',
      'WEWORK_E2E_ROLLBACK_FAILURE',
      'WEWORK_NODE_BIN',
      'WEWORK_NODE_PATH',
      'WEWORK_NODE_RUNTIME_ROOT',
    ]) {
      delete appEnvironment[key]
    }
    if (shouldRunDesktopCheckpoint('cloud-project-creation')) {
      // New Backend clone coverage shares the fixture's existing native root.
      appEnvironment.WEGENT_EXECUTOR_PROJECTS_DIR = appEnvironment.WORKSPACE_ROOT
    }
    if (electronCoreRuntimeRoot) {
      appEnvironment.WEWORK_HARNESS_RUNTIME_ROOT = electronCoreRuntimeRoot
    }
    Object.assign(
      appEnvironment,
      desktopScenario?.appEnvironment ?? {},
      cloudHistorySearch?.appEnvironment ?? {}
    )
    if (DESKTOP_SEGMENT === 'running-conversation-history') {
      appEnvironment.WEWORK_E2E_RUNTIME_TRANSCRIPT_DELAY_MS = '1500'
    } else {
      delete appEnvironment.WEWORK_E2E_RUNTIME_TRANSCRIPT_DELAY_MS
    }
    appEnvironment.WEWORK_APP_IDENTIFIER = appIdentifier
    if (usesDefaultUserData) {
      const cleanEnvironment = upgradeUserEnvironment(appEnvironment, homePath)
      for (const key of Object.keys(appEnvironment)) delete appEnvironment[key]
      Object.assign(appEnvironment, cleanEnvironment)
    }
    if (DESKTOP_SEGMENT === 'remote-device-onboarding') {
      await prepareRemoteDeviceConversationModel(electronUserDataDirectory, control.url)
    }
    await control.guard(
      Promise.resolve(
        desktopScenario?.prepareApp?.({ appBinary, appEnvironment, codexHome, control })
      )
    )
    await desktopScenario?.prepareUserDataLaunch?.()
    const usesNativeCloudInspector =
      cloudEnvironment && (!desktopScenario || desktopScenario.requiresNativeCloudAuthorization)
    const electronLaunchArguments = resolveElectronLaunchArguments({
      extraArguments: [
        ...(usesNativeCloudInspector ? ['--inspect=127.0.0.1:0'] : []),
        ...(process.platform === 'win32'
          ? ['--enable-logging=file', `--log-file=${join(resultDir, 'electron.log')}`]
          : []),
        ...(desktopScenario?.electronLaunchArguments ?? []),
      ],
    })
    const launchWorkingDirectory = desktopScenario?.launchWorkingDirectory ?? weworkDir
    if (desktopScenario?.launchWorkingDirectory) {
      await mkdir(launchWorkingDirectory, { recursive: true })
    }
    let activeAppEnvironment = appEnvironment
    let ownedApplicationStartupDeadline = null
    const waitForApplicationReady = (readiness, timeoutMs, message) =>
      ownedApplicationStartupDeadline === null
        ? withTimeout(readiness, timeoutMs, message)
        : waitForWindowsOwnedApplicationReady(
            app,
            readiness,
            Math.max(0, ownedApplicationStartupDeadline - Date.now()),
            message
          )
    const startDesktopAppProcess = async (timeoutMs = DESKTOP_READY_TIMEOUT_MS) => {
      if (withoutCodex) await assertCodexFreeDesktopLaunch(appBinary, activeAppEnvironment)
      const ownsApplication =
        process.platform === 'win32' && !desktopScenario?.usesReleasePackageRuntimeAssets
      ownedApplicationStartupDeadline = ownsApplication ? Date.now() + timeoutMs : null
      const launchOptions = {
        cwd: launchWorkingDirectory,
        env: activeAppEnvironment,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      }
      // Delivered launchers own their upgrade handoffs; source apps own one test lifetime.
      const owned = ownsApplication
        ? await launchWindowsOwnedApplication(
            appBinary,
            electronLaunchArguments,
            launchOptions,
            resultDir,
            Math.max(0, ownedApplicationStartupDeadline - Date.now())
          )
        : null
      const child = owned?.launcher ?? spawn(appBinary, electronLaunchArguments, launchOptions)
      const nativeInspector = usesNativeCloudInspector ? readInspectorEndpoint(child) : null
      nativeInspector?.catch(() => undefined)
      const processState = { pid: child.pid, launchedAt: new Date().toISOString() }
      applicationProcessHistory.push(processState)
      child.once('error', error => {
        processState.error = error.message
        control.fail(error)
      })
      child.once('exit', (code, signal) => {
        Object.assign(processState, { code, signal, exitedAt: new Date().toISOString() })
      })
      await Promise.all([
        appendProcessOutput(child.stdout, appLogPath, child),
        appendProcessOutput(child.stderr, appLogPath, child),
      ])
      const application = owned ? await owned.application : child
      processState.pid = application.pid
      try {
        const scenarioStartup = desktopScenario?.appProcessStarted?.(application)
        // Install inspector listeners while the owned Windows process is suspended.
        scenarioStartup?.catch(() => undefined)
        await markDesktopE2EResultActive(resultDir, {
          applicationProcessId: application.pid,
          ownerProcessId: process.pid,
        })
        if (process.platform === 'win32') {
          const stopObserving = observeWindowsSocketExhaustion([child.stdout, child.stderr], () => {
            void Promise.resolve()
              .then(() => {
                const snapshot = collectWindowsNetworkDiagnostics()
                return writeFile(
                  join(resultDir, 'windows-network-exhaustion-at-error.json'),
                  JSON.stringify(snapshot, null, 2),
                  { flag: 'wx' }
                )
              })
              .catch(error => {
                if (error.code !== 'EEXIST') {
                  console.error('[desktop-e2e] Immediate network diagnostics failed:', error.code)
                }
              })
          })
          child.once('exit', stopObserving)
        }
        await owned?.resume()
        await scenarioStartup
        if (process.platform !== 'win32' && !desktopScenario?.usesReleasePackageRuntimeAssets) {
          application.captureShutdownSnapshot = createNativeShutdownCapture(application, resultDir)
        }
        if (nativeInspector) {
          control.nativeInspectorPort = Number(new URL(await nativeInspector).port)
        }
      } catch (error) {
        await stopDesktopAppProcess(application)
        throw error
      }
      control.applicationProcessId = application.pid
      return application
    }
    app = await startDesktopAppProcess()
    const restartDesktopApp = async (options = null) => {
      const beforeStart = typeof options === 'function' ? options : options?.afterStop
      const expectedStartupFailure =
        typeof options === 'object' && options ? options.expectStartupFailure : undefined
      const logOffsetBeforeRestart =
        expectedStartupFailure === undefined
          ? 0
          : (await readFile(appLogPath, 'utf8').catch(() => '')).length
      const previousUserDataDirectory =
        activeAppEnvironment.WEWORK_USER_DATA_DIR || electronUserDataDirectory
      const desktopDeviceIdPath = join(previousUserDataDirectory, 'desktop-device-id')
      const desktopDeviceIdBeforeRestart = (await readFile(desktopDeviceIdPath, 'utf8')).trim()
      assert.match(
        desktopDeviceIdBeforeRestart,
        /^electron-/,
        'Wework did not persist a valid Electron device identity before restart'
      )
      const readyCountBeforeRestart = control.readyCount
      let forceSnapshot = null
      if (options?.forceStop) {
        const clientId = control.activeControlClientId
        forceSnapshot =
          process.platform === 'win32'
            ? await captureWindowsCrashSnapshot(app, control)
            : JSON.parse(
                await control.command('getOwnedProcessSnapshot', 'body', {
                  value: JSON.stringify({ fresh: true }),
                })
              )
        await writeFile(
          join(resultDir, 'forced-restart-process-tree.json'),
          JSON.stringify(forceSnapshot, null, 2)
        )
        validateOwnedProcessSnapshot(app, forceSnapshot)
        if (process.platform === 'win32' && control.activeControlClientId !== clientId) {
          throw new Error('Windows crash control client changed before injection')
        }
      }
      await stopDesktopAppProcess(app, { forceSnapshot })
      await beforeStart?.()
      if (typeof options === 'object' && options?.appEnvironmentOverrides) {
        activeAppEnvironment = {
          ...activeAppEnvironment,
          ...options.appEnvironmentOverrides,
        }
      }
      if (
        options?.expectNewDeviceIdentity === true &&
        !options.appEnvironmentOverrides?.WEWORK_APP_IDENTIFIER
      ) {
        // A profile is not hardware identity. Give each simulated device its own
        // application namespace, and reuse it when returning to that device.
        const profile = activeAppEnvironment.WEWORK_USER_DATA_DIR || electronUserDataDirectory
        activeAppEnvironment.WEWORK_APP_IDENTIFIER = simulatedDeviceApplicationId({
          applicationId: appEnvironment.WEWORK_APP_IDENTIFIER,
          originalProfile: appEnvironment.WEWORK_USER_DATA_DIR || electronUserDataDirectory,
          profile,
        })
      }
      app = await startDesktopAppProcess(WORKBENCH_READY_TIMEOUT_MS)
      if (expectedStartupFailure === undefined) {
        await waitForApplicationReady(
          control.awaitReadyAfter(readyCountBeforeRestart),
          WORKBENCH_READY_TIMEOUT_MS,
          'The restarted Wework application did not reconnect to the desktop controller'
        )
      } else {
        await waitForLogPattern(appLogPath, startupFailurePattern(expectedStartupFailure), {
          fromOffset: logOffsetBeforeRestart,
          timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        })
      }
      const nextUserDataDirectory =
        activeAppEnvironment.WEWORK_USER_DATA_DIR || electronUserDataDirectory
      const nextDeviceIdPath = join(nextUserDataDirectory, 'desktop-device-id')
      const desktopDeviceIdAfterRestart = (await readFile(nextDeviceIdPath, 'utf8')).trim()
      assert.match(
        desktopDeviceIdAfterRestart,
        /^electron-/,
        'Wework did not persist a valid Electron device identity after restart'
      )
      if (options?.expectNewDeviceIdentity === true) {
        assert.notEqual(
          nextUserDataDirectory,
          previousUserDataDirectory,
          'Simulated device switch reused the previous Electron user data directory'
        )
        assert.notEqual(
          desktopDeviceIdAfterRestart,
          desktopDeviceIdBeforeRestart,
          'Simulated device switch reused the previous Electron device identity'
        )
      } else {
        assert.equal(
          desktopDeviceIdAfterRestart,
          desktopDeviceIdBeforeRestart,
          'Restarting Wework changed the persisted Electron device identity'
        )
      }
      return app
    }
    desktopScenario?.setRestartDesktopApp?.(restartDesktopApp)

    const readiness = control.awaitReady()
    // Release-pair diagnostics retain their previously certified startup deadline.
    const ready =
      usesReleasePackageRuntimeAssets && !usesDefaultUserData
        ? await waitForColdPackageStartup(readiness, appLogPath, {
            phaseTimeoutMs: DESKTOP_READY_TIMEOUT_MS,
          })
        : await waitForApplicationReady(
            readiness,
            DESKTOP_READY_TIMEOUT_MS,
            'Timed out waiting for the real Electron application to connect to the Desktop E2E controller'
          )
    assert.match(
      String(ready.location ?? ''),
      /^https?:/,
      'The Electron desktop controller did not connect from its local renderer origin'
    )
    const budgetCheckpoint = SELECTED_DESKTOP_SEGMENT ?? (MEMORY_ONLY ? 'macos-memory' : null)
    if (budgetCheckpoint) {
      finishResourceBudget = await startResourceBudget(
        budgetCheckpoint,
        cloudEnvironment,
        resultDir
      )
    }
    if (usesNativeCloudInspector) {
      assert.ok(cloudEnvironment, 'Native desktop login requires the real Backend environment')
      nativeCloudLogin = nativeCloudAuthorizationFixture(
        {
          backendUrl: appEnvironment.WEWORK_E2E_CLOUD_BACKEND_URL,
          authToken: cloudEnvironment.authToken,
        },
        electronUserDataDirectory,
        control
      )
      await nativeCloudLogin.authorize()
    }
    if (VERIFIES_INITIAL_TELEMETRY_CONSENT) {
      await verifyInitialTelemetryConsent(control, [
        workspacePath,
        homePath,
        cloudEnvironment?.authToken,
        desktopScenario?.authToken,
        MODEL_API_KEY,
        'desktop-e2e@wework.local',
      ])
    } else {
      await declineInitialTelemetryConsent(control)
    }
    if (RUNS_PLUGIN_E2E && !shouldRunPluginSegment('core-dsh-ui-plugin-composition')) {
      phase = 'blank-codex-home-initialization'
      await initializeBlankCodexHome({
        codexHome,
        control,
      })
    }
    if (RUNS_PLUGIN_E2E && shouldRunPluginSegment('core-dsh-ui-plugin-composition')) {
      phase = 'core-dsh-ui-plugin-composition'
      await verifyCoreDshUiPluginComposition({
        control,
        initialRendererLocation: ready.location,
        pluginsRoot: electronCorePluginsRoot,
        restartDesktopApp,
        resultDir,
        runtimeRoot: electronCoreRuntimeRoot,
      })
      if (DESKTOP_SEGMENT === 'core-dsh-ui-plugin-composition') {
        console.log(
          `Wework desktop plugin E2E segment ${DESKTOP_SEGMENT} passed. Evidence: ${resultDir}`
        )
        return
      }
    }
    if (RUNS_PLUGIN_E2E) {
      const configureCodex = () =>
        writeCodexConfig(
          codexHome,
          control.url,
          `${shouldRunPluginSegment('plugin-composer-network-isolation') ? 'chatgpt_base_url = "https://chatgpt.com/backend-api/"\n' : ''}
[features]
plugins = true

[marketplaces.${STARTUP_NETWORK_PROBE_MARKETPLACE_NAME}]
source_type = "git"
source = "${STARTUP_NETWORK_PROBE_MARKETPLACE_URL}"
last_updated = "2026-07-30T00:00:00Z"

[marketplaces.wework-personal]
source_type = "local"
source = ${JSON.stringify(staleBundledMarketplacePath)}`
        )
      await verifyStartupIgnoresBlockedCodexNetwork({
        blockingNetworkProxy,
        bundledMarketplacePath: join(
          executorHome,
          'capabilities',
          'bundled-marketplaces',
          'wework-personal'
        ),
        codexHome,
        configureCodex,
        control,
        restartDesktopApp,
      })
    }
    if (SYSTEM_DRAG_PANEL_ONLY) {
      phase = 'system-drag-panel-layout'
      await verifySystemDragPanelLayout(control)
      console.log(`Wework desktop system-drag-panel E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (desktopScenario && DESKTOP_SCENARIO_ONLY) {
      phase = 'desktop-extension-scenario'
      if (
        cloudEnvironment &&
        assistantCheckpoint &&
        !desktopScenario?.verifiesStandInAccountMigration &&
        !['stand-in-cloud-device', 'stand-in-role-delegation-cross-device'].includes(
          DESKTOP_SEGMENT
        )
      ) {
        await initializeFixtureAssistant(
          cloudEnvironment.backendUrl,
          assistantFixtureToken ?? cloudEnvironment.authToken,
          JSON.parse(await control.command('getLocalExecutorStatus', 'body')).deviceId
        )
      }
      if (
        !desktopScenario.verifiesStandInOnboarding &&
        (DESKTOP_SEGMENT.startsWith('stand-in') ||
          DESKTOP_SEGMENT === 'application-menu' ||
          DESKTOP_SEGMENT.startsWith('coordination-'))
      ) {
        await prepareStandInOnboardingFixture(
          control,
          cloudEnvironment,
          WORKBENCH_READY_TIMEOUT_MS,
          assistantFixtureToken
        )
      }
      await desktopScenario.verify(control)
      if (DESKTOP_SEGMENT === 'local-harness') {
        await writeLocalHarnessDiagnostics(control, resultDir)
      }
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(
        realModel
          ? 'Wework desktop real-model scenario E2E passed.'
          : `Wework desktop extension scenario E2E passed. Evidence: ${resultDir}`
      )
      return
    }

    if (DESKTOP_SEGMENT === 'browser-multi-tabs') {
      phase = 'browser-multi-tabs-scenario'
      assert.ok(
        desktopScenario,
        'The browser-multi-tabs checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      await desktopScenario.verify(control)
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework desktop browser-multi-tabs checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (DESKTOP_SEGMENT === 'browser-toolbar-actions') {
      phase = 'browser-toolbar-actions-scenario'
      assert.ok(
        desktopScenario,
        'The browser-toolbar-actions checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      await desktopScenario.verify(control)
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(
        `Wework desktop browser-toolbar-actions checkpoint passed. Evidence: ${resultDir}`
      )
      return
    }

    if (DESKTOP_SEGMENT === 'project-automation') {
      phase = 'project-automation-scenario'
      assert.ok(
        desktopScenario,
        'The project-automation checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      await desktopScenario.verify(control)
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework desktop project-automation checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (DESKTOP_SEGMENT === 'dsh-owner-capture') {
      phase = 'dsh-owner-capture-scenario'
      assert.ok(
        desktopScenario,
        'The dsh-owner-capture checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      await desktopScenario.verify(control)
      console.log(`Wework desktop dsh-owner-capture checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (DESKTOP_SEGMENT === 'remote-device-onboarding') {
      phase = 'remote-device-onboarding'
      await verifyWeworkAppDeviceRegistrationFlow(control, cloudEnvironment)
      const generatedDevice = await verifyRemoteDockerCommandFlow(control, cloudEnvironment, {
        interactiveSessions: { codeServer: false, terminal: false },
      })
      await verifyDisabledRemoteSessionCapabilities(control, cloudEnvironment, generatedDevice)
      await verifyCloudWorkDeviceRenames(control, cloudEnvironment, generatedDevice.deviceId)
      console.log(
        `Wework desktop remote-device onboarding checkpoint passed. Evidence: ${resultDir}`
      )
      return
    }

    if (CLOUD_ONLY && permissionModes) {
      phase = 'cloud-permission-modes'
      await createCloudProjectFixture(control, workspacePath)
      await withCloudRuntimeRequest(cloudEnvironment, async (request, requestAck) => {
        const runtime = remotePermissionModeRuntime(
          (method, params) => request(method, params, CLOUD_DEVICE_ID),
          (method, params) => requestAck(method, params, CLOUD_DEVICE_ID)
        )
        await verifyPermissionModeCheckpoint(control, workspacePath, runtime)
      })
      console.log(`Wework desktop cloud permission-modes checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (CLOUD_ONLY || CLOUD_FEATURES_ONLY || CLOUD_VISION_ONLY) {
      if (CLOUD_ONLY && SELECTED_DESKTOP_SEGMENT) {
        phase = `cloud-${SELECTED_DESKTOP_SEGMENT}`
        await verifyCloudCheckpoint({
          app,
          appBundlePath,
          appIdentifier,
          cloudEnvironment,
          cloudHistorySearch,
          codexHome,
          control,
          desktopScenario,
          electronUserDataDirectory,
          executorHome,
          executorLogPath,
          restartDesktopApp,
          setPhase: value => {
            phase = value
          },
          workspacePath,
        })
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(
          `Wework desktop cloud checkpoint ${SELECTED_DESKTOP_SEGMENT} passed. Evidence: ${resultDir}`
        )
        return
      }
      if (CLOUD_ONLY) {
        phase = 'server-downlinked-socket-url'
        await verifyLocalExecutorUsesCloudSocketUrl(control, cloudEnvironment)
        phase = 'local-connected-model-protocol-matrix'
        await verifyConnectedModelsOnLocalExecution({
          control,
          cloudEnvironment,
          setCodexUpstreamProtocol: protocol =>
            setMatrixUpstreamProtocol(join(executorHome, 'codex'), protocol),
          workspacePath,
        })
      }
      phase = 'cloud-project-flow'
      await verifyCloudProjectFlow(control, cloudEnvironment, restartDesktopApp, workspacePath, {
        visionOnly: CLOUD_VISION_ONLY,
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(
        `Wework desktop ${CLOUD_VISION_ONLY ? 'cloud-vision' : CLOUD_FEATURES_ONLY ? 'cloud-features' : 'cloud-project'} E2E passed. Diagnostics: ${resultDir}`
      )
      return
    }

    phase = 'cloud-request-non-blocking'
    await withTimeout(
      control.awaitBlockedCloudRequest(BLOCKED_CLOUD_MODEL_PATH),
      WORKBENCH_READY_TIMEOUT_MS,
      'The connected desktop app did not start the intentionally blocked cloud model request'
    )
    await control.command('waitFor', '[data-testid="projects-create-button"]', {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    control.failBlockedCloudModels()
    await triggerModelReloadUntilCloudFailure(control)
    control.restoreCloudModels()
    await control.command('dispatchLocalModelSettingsChanged', '')
    // The composer mounts before native Codex initialization finishes. Establish
    // the configured local catalog prerequisite before inspecting model options.
    await control.command(
      'waitFor',
      '[data-testid="model-selector-button"][data-model-provider-id]:not([data-model-provider-id=""])',
      { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
    )
    const canonicalModelOption = `model-option-${DEFAULT_MODEL_ID}`
    const synthesizedModelOption = `model-option-codex-${DEFAULT_MODEL_ID}`
    const publicModelOption = `model-option-${CLOUD_PUBLIC_MODEL_NAME}`
    const recoveredModelMenu = await ensureModelOptionVisible(control, canonicalModelOption)
    assert.equal(
      recoveredModelMenu.testIds.filter(testId => testId === canonicalModelOption).length,
      1,
      'The canonical Executor model appeared more than once'
    )
    assert.equal(
      recoveredModelMenu.testIds.includes(synthesizedModelOption),
      false,
      'The Backend-synthesized runtime Codex duplicate remained visible'
    )
    assert.equal(
      (await ensureModelOptionVisible(control, publicModelOption)).testIds.includes(
        publicModelOption
      ),
      true,
      'The independent public model was removed while deduplicating runtime Codex'
    )
    await captureVerificationScreenshot(control, '00-canonical-model-catalog.png')
    await control.command('press', 'body', { key: 'Escape' })

    if (RETRY_ONLY) {
      phase = 'retry-failure-restoration'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      await verifyRetryFailureRestoration(control, ACTIVE_COMPOSER_SELECTOR)
      console.log(`Wework desktop retry-restoration E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (GUIDANCE_SCROLL_ONLY) {
      phase = 'guidance-scroll'
      await verifyForegroundGuidanceScroll({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework guidance scroll desktop E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (RATE_LIMIT_ONLY) {
      phase = 'rate-limit-recovery'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      await verifyRateLimitRecovery({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
      })
      console.log(`Wework desktop rate-limit E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (GOAL_IDLE_ONLY) {
      phase = 'goal-idle-state-lifecycle'
      await verifyActiveGoalIdleUnreadLifecycle({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorLogPath,
      })
      console.log(`Wework desktop Goal idle-state E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (GOAL_BUSY_ONLY) {
      phase = 'goal-busy-handoff'
      await verifyBusyTurnGoalHandoff({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorLogPath,
      })
      console.log(`Wework desktop busy Goal handoff E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (GOAL_RESTART_ONLY) {
      phase = 'goal-restart-recovery'
      await verifyGoalRestartRecoveryLifecycle({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorLogPath,
        restartDesktopApp,
      })
      console.log(`Wework desktop Goal restart E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (TURN_NAVIGATION_ONLY) {
      phase = 'turn-navigation-only'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      control.setScenario('turn_navigation')
      for (let index = 0; index < TURN_NAVIGATION_ONLY_TURN_COUNT; index += 1) {
        const turnNumber = index + 1
        await sendPrompt(
          control,
          ACTIVE_COMPOSER_SELECTOR,
          `${TURN_NAVIGATION_REGRESSION_PROMPT_PREFIX}_${turnNumber}`
        )
        await control.awaitScenarioRequestCount(
          'turn_navigation',
          turnNumber,
          Math.max(DEFAULT_STEP_TIMEOUT_MS, 30_000)
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
          {
            text: `${TURN_NAVIGATION_REGRESSION_COMPLETION_PREFIX}_${turnNumber}`,
            timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          }
        )
        await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
          stableMs: COMPOSER_READY_STABILITY_MS,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
      }
      console.log(
        'Turn navigation metrics:',
        await control.command('getElementMetrics', '[data-testid="desktop-workbench-content"]')
      )
      await control.command('waitFor', '[data-testid="message-turn-navigation-marker"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await reopenCurrentTurnNavigationTask(
        control,
        ACTIVE_COMPOSER_SELECTOR,
        restartDesktopApp,
        TURN_NAVIGATION_ONLY_TURN_COUNT
      )
      await verifyTurnNavigationTracksVisibleTurnMessages(control)
      console.log(`Wework desktop turn-navigation E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (ATTACHMENT_ONLY) {
      phase = 'attachment-only-sidebar'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await verifyAttachmentComposerClearsOnSubmit({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
      })
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await verifyAttachmentOnlySidebarLifecycle({
        app,
        appBundlePath,
        appIdentifier,
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorHome,
      })
      console.log(`Wework desktop attachment-only E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (PASTED_WORKSPACE_PATHS_ONLY) {
      phase = 'pasted-workspace-paths'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      await verifyPastedWorkspacePaths({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        workspacePath,
      })
      console.log(`Wework desktop pasted-workspace-paths E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (DROPPED_WORKSPACE_PATHS_ONLY) {
      phase = 'dropped-workspace-paths-project'
      await createSingleRootLocalProject(control, workspacePath, 'workspace')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      phase = 'dropped-workspace-paths'
      await verifyDroppedWorkspacePaths({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        workspacePath,
      })
      console.log(`Wework desktop dropped-workspace-paths E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (SHORT_CONVERSATION_ONLY) {
      phase = 'short-conversation-layout'
      control.setScenario('fresh_chat')
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      await verifyShortConversationLayout({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        restartDesktopApp,
      })
      console.log(`Wework desktop short-conversation E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (MESSAGE_EDIT_ONLY) {
      phase = 'edit-last-user-message'
      await verifyLastUserMessageEdit({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        restartDesktopApp,
      })
      console.log(`Wework desktop message-edit E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (WORKTREE_STATUS_ONLY) {
      phase = 'worktree-creation-status'
      await verifyWorktreeCreationStatus({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorHome,
        workspacePath,
        restartDesktopApp,
      })
      phase = 'pending-task-across-tabs'
      await verifyPendingTaskAcrossTabs({ control, workspacePath })
      console.log(`Wework desktop worktree-status E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (RUNS_PLUGIN_E2E) {
      let officialPluginFixture = null
      const ensureOfficialPluginFixture = async () => {
        officialPluginFixture ??= await installOfficialPluginFixture({
          codexHome,
          control,
          marketplacePath: pluginMarketplacePath,
          modelServerUrl: control.url,
          repositoryPath: officialPluginRepositoryPath,
          workspacePath,
        })
        return officialPluginFixture
      }
      if (shouldRunPluginSegment('plugin-composer-network-isolation')) {
        phase = 'plugin-composer-network-isolation'
        await verifyComposerPluginNetworkIsolation({
          blockingNetworkProxy,
          codexHome,
          control,
          electronUserDataDirectory,
          marketplacePath: marketplacePluginPath,
          restartDesktopApp,
          workspacePath,
        })
      }
      if (shouldRunPluginSegment('plugin-marketplace-lifecycle')) {
        phase = 'plugin-marketplace-lifecycle'
        await verifyMarketplacePluginLifecycle({
          blockingNetworkProxy,
          codexHome,
          control,
          executorHome,
          marketplacePath: marketplacePluginPath,
          workspacePath,
        })
      }
      if (shouldRunPluginSegment('plugin-lifecycle')) {
        phase = 'plugin-lifecycle'
        await verifyPluginLifecycle({
          control,
          fixture: await ensureOfficialPluginFixture(),
        })
      }
      if (officialPluginFixture) {
        phase = 'plugin-uninstall'
        await uninstallOfficialPlugin(control, officialPluginFixture)
      }
      console.log(
        `Wework desktop plugin E2E${SELECTED_DESKTOP_SEGMENT ? ` segment ${SELECTED_DESKTOP_SEGMENT}` : ''} passed. Evidence: ${resultDir}`
      )
      return
    }

    if (desktopScenario && DESKTOP_SCENARIO_ONLY) {
      phase = 'desktop-extension-scenario'
      await desktopScenario.verify(control)
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework desktop extension scenario E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (MEMORY_ONLY) {
      phase = 'memory-project'
      await createSingleRootLocalProject(control, workspacePath, 'workspace')
      const composerSelector = ACTIVE_COMPOSER_SELECTOR
      await control.command('waitFor', composerSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      phase = 'memory-growth'
      await selectE2EModel(control)
      await verifyMemoryGrowth({ composerSelector, control })
      phase = 'concurrent-memory'
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', composerSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
      await verifyConcurrentTaskMemory({ composerSelector, control })
      console.log(`Wework desktop memory E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (SEND_REJECTION_ONLY) {
      phase = 'send-rejection-project'
      await createSingleRootLocalProject(control, workspacePath, 'workspace')
      const composerSelector = ACTIVE_COMPOSER_SELECTOR
      await control.command('waitFor', composerSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      phase = 'send-rejection-notice'
      await verifyFollowUpSendRejectionNotice({ composerSelector, control })
      console.log(`Wework desktop send-rejection E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (DESKTOP_SEGMENT === 'model-routing' || MODEL_SWITCH_ONLY) {
      phase = 'model-routing-project'
      const projectMenusBeforeModelRouting = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('project-menu-')
        )
      )
      await createSingleRootLocalProject(control, workspacePath, 'workspace')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      const projectSnapshot = await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.some(
            testId =>
              testId.startsWith('project-menu-') && !projectMenusBeforeModelRouting.has(testId)
          ),
        'The model-routing project was not shown in the sidebar'
      )
      const projectMenuTestId = projectSnapshot.testIds.find(
        testId => testId.startsWith('project-menu-') && !projectMenusBeforeModelRouting.has(testId)
      )
      assert.ok(projectMenuTestId, 'The model-routing project identity was not found')
      const projectId = projectMenuTestId.slice('project-menu-'.length)
      await verifyLocalModelRouting({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        modelSwitchVerification,
        newConversationSelector: `[data-testid="project-row-${projectId}"] [data-testid="project-new-conversation-button"]`,
        projectRowSelector: `[data-testid="project-row-${projectId}"]`,
        setPhase: value => {
          phase = value
        },
        workspacePath,
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(
        MODEL_SWITCH_ONLY
          ? `Wework desktop six-way model-switch E2E passed. Evidence: ${resultDir}`
          : `Wework desktop model-routing checkpoint passed. Evidence: ${resultDir}`
      )
      return
    }

    if (DESKTOP_SEGMENT === 'project-ai-settings') {
      phase = 'project-ai-settings-project'
      await registerProjectPluginMarketplace(control, marketplacePluginPath)
      const projectMenusBeforeProjectAiSettings = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('project-menu-')
        )
      )
      await createSingleRootLocalProject(control, workspacePath, 'workspace')
      await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      const projectSnapshot = await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.some(
            testId =>
              testId.startsWith('project-menu-') && !projectMenusBeforeProjectAiSettings.has(testId)
          ),
        'The project AI settings fixture was not shown in the sidebar'
      )
      const projectMenuTestId = projectSnapshot.testIds.find(
        testId =>
          testId.startsWith('project-menu-') && !projectMenusBeforeProjectAiSettings.has(testId)
      )
      assert.ok(projectMenuTestId, 'The project AI settings fixture identity was not found')
      const projectId = projectMenuTestId.slice('project-menu-'.length)
      phase = 'project-menu-pointer-input'
      await verifyProjectMenuPointerInput(control, projectId, DEFAULT_STEP_TIMEOUT_MS)
      await verifyProjectAiSettings({
        codexHome,
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        projectId,
        setPhase: value => {
          phase = value
        },
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework desktop project-ai-settings checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (permissionModes) {
      phase = 'permission-modes'
      await verifyPermissionModeCheckpoint(
        control,
        workspacePath,
        localPermissionModeRuntime(control)
      )
      console.log(`Wework desktop permission-modes checkpoint passed. Evidence: ${resultDir}`)
      return
    }

    if (shouldRunDesktopCheckpoint('core-task-flow')) {
      if (!GUIDANCE_SCROLL_ONLY && !GUIDANCE_BACKGROUND_ONLY && !SIDE_CHAT_ONLY) {
        phase = 'workspace-document-tabs'
        await verifyWorkspaceDocumentTabs(control)

        phase = 'cloud-work-page'
        await verifyCloudWorkPage(control)

        phase = 'system-drag-panel-layout'
        await verifySystemDragPanelLayout(control)
      }

      phase = 'remote-project-dialog'
      await control.command('click', '[data-testid="projects-create-button"]')
      await control.command('waitFor', '[data-testid="projects-create-button-menu"]', {
        visible: true,
      })
      assert.equal(
        await control.command('getActiveElementTestId', 'body'),
        'project-create-local-option',
        'Opening project creation did not move focus into the dialog'
      )
      await control.command('nativePress', '[data-testid="project-create-local-option"]', {
        key: 'Escape',
      })
      await waitForSnapshot(
        control,
        snapshot => !snapshot.testIds.includes('projects-create-button-menu'),
        'Escape did not close the project source dialog'
      )
      await control.command('click', '[data-testid="projects-create-button"]')
      await control.command('click', '[data-testid="project-create-remote-option"]')
      await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const remoteProjectDialogText = await control.command(
        'getText',
        '[data-testid="standalone-folder-project-dialog"]'
      )
      assert.match(
        remoteProjectDialogText,
        /Create project\s*Cloud project|创建项目\s*云端项目/,
        'The create project dialog did not identify the cloud project step'
      )
      await control.command('click', '[data-testid="standalone-folder-project-dialog-overlay"]')
      const closedRemoteDialogSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      assert.equal(
        closedRemoteDialogSnapshot.testIds.includes('standalone-folder-project-dialog'),
        false,
        'Clicking the remote project dialog backdrop did not restore the workbench'
      )

      phase = 'project-folder-cancel'
      await control.command('click', '[data-testid="projects-create-button"]')
      await control.command('click', '[data-testid="project-create-remote-option"]')
      await control.command('clickWhenEnabled', '[data-testid="project-create-location-back"]')
      await control.command('waitFor', '[data-testid="projects-create-button-menu"]', {
        visible: true,
      })
      assert.equal(
        await control.command('getActiveElementTestId', 'body'),
        'project-create-remote-option',
        'Back did not restore focus to the cloud option'
      )
      await control.command('click', '[data-testid="project-create-local-option"]')
      await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('waitFor', '[data-testid="cancel-device-folder-picker-button"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('click', '[data-testid="cancel-device-folder-picker-button"]')
      const cancelledFolderPickerSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      assert.equal(
        cancelledFolderPickerSnapshot.testIds.includes('standalone-folder-project-dialog'),
        false,
        'Cancelling folder selection did not restore the workbench'
      )

      phase = 'worktree-creation-status'
      await verifyWorktreeCreationStatus({
        composerSelector: ACTIVE_COMPOSER_SELECTOR,
        control,
        executorHome,
        workspacePath,
        restartDesktopApp,
      })
      phase = 'pending-task-across-tabs'
      await verifyPendingTaskAcrossTabs({ control, workspacePath })
    }

    phase = 'secondary-project-create'
    const projectMenusBeforeSecondaryCreate = new Set(
      JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
        testId.startsWith('project-menu-')
      )
    )
    await createSingleRootLocalProject(control, secondaryProjectPath, 'secondary-project')
    const secondaryProjectSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.some(
          testId =>
            testId.startsWith('project-menu-') && !projectMenusBeforeSecondaryCreate.has(testId)
        ),
      'The standalone secondary project was not shown in the sidebar'
    )
    const secondaryProjectMenuTestId = secondaryProjectSnapshot.testIds.find(
      testId => testId.startsWith('project-menu-') && !projectMenusBeforeSecondaryCreate.has(testId)
    )
    assert.ok(secondaryProjectMenuTestId, 'The standalone secondary project identity was not found')
    const secondaryProjectId = secondaryProjectMenuTestId.slice('project-menu-'.length)
    const secondaryProjectRowSelector = `[data-testid="project-row-${secondaryProjectId}"]`
    await control.command('waitFor', secondaryProjectRowSelector, {
      text: 'secondary-project',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })

    phase = 'codex-directory-project-reload'
    const readyCountBeforeProjectReload = control.readyCount
    await control.command('reloadMainWindow', 'body')
    await withTimeout(
      control.awaitReadyAfter(readyCountBeforeProjectReload),
      WORKBENCH_READY_TIMEOUT_MS,
      'The workbench did not reconnect after reloading the Codex-directory project'
    )
    await control.command('waitFor', secondaryProjectRowSelector, {
      text: 'secondary-project',
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="project-work-button"]', {
      text: 'secondary-project',
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })

    phase = 'composer-project-folder-select'
    const projectMenusBeforeComposerCreate = new Set(
      JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
        testId.startsWith('project-menu-')
      )
    )
    await control.command('click', '[data-testid="project-work-button"]')
    await control.command('click', '[data-testid="add-local-project-option"]')
    await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForFolderPickerInitialized(control)
    await control.command('fill', '[data-testid="device-folder-path-input"]', {
      value: workspacePath,
    })
    assert.equal(
      await control.command('getValue', '[data-testid="device-folder-path-input"]'),
      workspacePath,
      'The device folder path did not update before confirmation'
    )
    await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
    await waitForFolderPathReady(control, workspacePath)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-device-folder-picker-button"]',
      {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', '[data-testid="local-project-create-dialog"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(
      await control.command('getValue', '[data-testid="local-project-create-name-input"]'),
      'workspace',
      'The project name did not default to the first source folder name'
    )
    await control.command('click', '[data-testid="add-local-project-create-folders"]')
    await control.command('waitFor', '[data-testid="local-project-create-folder-picker"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('fill', '[data-testid="device-folder-path-input"]', {
      value: secondaryProjectPath,
    })
    await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
    await waitForFolderPathReady(control, secondaryProjectPath)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-device-folder-picker-button"]',
      {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', '[data-testid="local-project-create-root-1"]', {
      text: 'secondary-project-root',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-local-project-create-button"]',
      {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )

    const composerSelector = ACTIVE_COMPOSER_SELECTOR
    await control.command('waitFor', composerSelector, {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })

    phase = 'composer-project-visible-in-sidebar'
    const openedProjectSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.some(
          testId =>
            testId.startsWith('project-menu-') && !projectMenusBeforeComposerCreate.has(testId)
        ),
      'The newly opened folder project was not shown in the sidebar'
    )
    let projectMenuTestId = openedProjectSnapshot.testIds.find(
      testId => testId.startsWith('project-menu-') && !projectMenusBeforeComposerCreate.has(testId)
    )
    assert.ok(projectMenuTestId, 'The newly opened folder project was not shown in the sidebar')
    let projectId = projectMenuTestId.slice('project-menu-'.length)
    let projectRowSelector = `[data-testid="project-row-${projectId}"]`
    await control.command('waitFor', projectRowSelector, {
      text: 'workspace',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', '[data-testid="project-work-button"]', {
      text: 'workspace',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', secondaryProjectRowSelector, {
      text: 'secondary-project',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await captureVerificationScreenshot(control, 'project-shared-root-both-visible.png')

    phase = 'sidebar-project-new-conversation'
    await openProjectConversation(control, { projectRowSelector, composerSelector })

    phase = 'composer-clear-project-preserves-draft'
    const clearProjectDraft = 'WEWORK_DESKTOP_E2E_CLEAR_PROJECT_PRESERVES_DRAFT'
    await control.command('fill', composerSelector, { value: clearProjectDraft })
    await control.command('click', '[data-testid="project-work-button"]')
    await control.command('waitFor', '[data-testid="no-project-option"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('click', '[data-testid="no-project-option"]')
    await control.command('waitFor', composerSelector, {
      text: clearProjectDraft,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(
      await control.command('getValue', composerSelector),
      clearProjectDraft,
      'Clearing the selected project discarded the unsent composer draft'
    )
    await control.command('fill', composerSelector, { value: '' })

    phase = 'project-folder-remove-immediately'
    await control.command('click', `[data-testid="${projectMenuTestId}"]`)
    await control.command('click', `[data-testid="remove-project-${projectId}"]`)
    await control.command(
      'click',
      `[data-testid="remove-project-dialog-${projectId}-confirm-button"]`
    )
    await waitForSnapshot(
      control,
      snapshot => !snapshot.testIds.includes(projectMenuTestId),
      'A folder project could not be removed immediately after it was opened'
    )
    await control.command('waitFor', secondaryProjectRowSelector, {
      text: 'secondary-project',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })

    phase = 'project-folder-reopen'
    const projectMenusBeforeReopen = new Set(
      JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
        testId.startsWith('project-menu-')
      )
    )
    await control.command('click', '[data-testid="projects-create-button"]')
    await control.command('click', '[data-testid="project-create-local-option"]')
    await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForFolderPickerInitialized(control)
    await control.command('fill', '[data-testid="device-folder-path-input"]', {
      value: workspacePath,
    })
    assert.equal(
      await control.command('getValue', '[data-testid="device-folder-path-input"]'),
      workspacePath,
      'The device folder path did not update before confirmation'
    )
    await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
    await waitForFolderPathReady(control, workspacePath)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-device-folder-picker-button"]',
      {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', '[data-testid="local-project-create-dialog"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(
      await control.command('getValue', '[data-testid="local-project-create-name-input"]'),
      'workspace',
      'The reopened project name did not default to the first source folder name'
    )
    await control.command('click', '[data-testid="add-local-project-create-folders"]')
    await control.command('waitFor', '[data-testid="local-project-create-folder-picker"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('fill', '[data-testid="device-folder-path-input"]', {
      value: secondaryProjectPath,
    })
    await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
    await waitForFolderPathReady(control, secondaryProjectPath)
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-device-folder-picker-button"]',
      {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', '[data-testid="local-project-create-root-1"]', {
      text: 'secondary-project-root',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="confirm-local-project-create-button"]',
      {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }
    )
    await control.command('waitFor', composerSelector, {
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    const reopenedProjectSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.testIds.some(
          testId => testId.startsWith('project-menu-') && !projectMenusBeforeReopen.has(testId)
        ),
      'The reopened folder project was not shown with its current identity'
    )
    const reopenedProjectMenuTestId = reopenedProjectSnapshot.testIds.find(
      testId => testId.startsWith('project-menu-') && !projectMenusBeforeReopen.has(testId)
    )
    assert.ok(reopenedProjectMenuTestId, 'The reopened folder project identity was not found')
    projectMenuTestId = reopenedProjectMenuTestId
    projectId = projectMenuTestId.slice('project-menu-'.length)
    projectRowSelector = `[data-testid="project-row-${projectId}"]`
    await control.command('waitFor', projectRowSelector, {
      text: 'workspace',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', secondaryProjectRowSelector, {
      text: 'secondary-project',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })

    let associatedTaskTabSelector = null
    if (
      shouldRunDesktopCheckpoint('core-task-flow') ||
      shouldRunDesktopCheckpoint('task-board-association')
    ) {
      phase = 'project-space-default-association-setup'
      associatedTaskTabSelector = await verifyDefaultTaskBoardAssociation(control)
    }

    if (MIXED_TOOL_TURNS_ONLY) {
      phase = 'mixed-assistant-tool-turns'
      await verifyModelProtocolMatrix({
        cases: MIXED_TOOL_TURN_MODEL_PROTOCOL_MATRIX_CASES,
        composerSelector,
        control,
        newConversationSelector: `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
        screenshotPrefix: 'mixed-assistant-tool-turn',
        workspacePath,
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework mixed assistant tool-turn desktop E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (QUEUE_MANAGEMENT_ONLY) {
      phase = 'queue-management'
      await verifyPausedQueueLifecycle({ composerSelector, control })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      console.log(`Wework queue management desktop E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (TASK_PLAN_ONLY) {
      phase = 'background-task-plan'
      await verifyBackgroundTaskPlanRestoration({ composerSelector, control })
      console.log(`Wework background task-plan E2E passed. Evidence: ${resultDir}`)
      return
    }

    if (shouldRunDesktopCheckpoint('model-routing')) {
      await verifyLocalModelRouting({
        composerSelector,
        control,
        modelSwitchVerification,
        newConversationSelector: `${projectRowSelector} [data-testid="project-new-conversation-button"]`,
        projectRowSelector,
        setPhase: value => {
          phase = value
        },
        workspacePath,
      })
      await writeFile(
        join(resultDir, 'model-requests.json'),
        `${JSON.stringify(control.modelRequests, null, 2)}\n`,
        'utf8'
      )
      if (shouldStopAfterDesktopCheckpoint('model-routing')) {
        console.log(`Wework desktop model-routing checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    let taskRowTestId
    let taskRowCompletionText = COMPLETION_TEXT
    if (
      shouldRunDesktopCheckpoint('core-task-flow') ||
      shouldRunDesktopCheckpoint('task-board-association')
    ) {
      const activeModelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="model-selector-button"]`
      await control.command('waitFor', activeModelSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      const [viewport] = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-content"]`
        )
      )
      const [dock] = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-empty-composer-dock"]`
        )
      )
      const [environmentSpacer] = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="environment-info-panel-spacer"]`
        )
      )
      const usableCenter = viewport.left + (viewport.width - environmentSpacer.width) / 2
      const dockCenter = dock.left + dock.width / 2
      assert.ok(
        Math.abs(dockCenter - usableCenter) <= 2,
        `The new-task composer must be centered in its workbench. Center offset: ${dockCenter - usableCenter}px`
      )
      const bottomGap = viewport.bottom - dock.bottom
      assert.ok(
        bottomGap >= 0 && bottomGap <= 16,
        `The new-task composer must stay at the bottom of its workbench. Bottom gap: ${bottomGap}px`
      )
      phase = 'initial-task'
      const initialTask = await submitProjectConversation(control, {
        composerSelector,
        scenario: 'initial',
        prompt: TASK_PROMPT,
      })
      const initialTaskRequest = initialTask.request
      taskRowTestId = initialTask.taskRowTestId
      if (associatedTaskTabSelector) {
        phase = 'project-space-running-task-synchronized'
        await verifyTrackedTaskRunningStatus(control, associatedTaskTabSelector)
      }
      if (shouldRunDesktopCheckpoint('task-board-association')) {
        phase = 'project-space-task-board-association'
        assertDefaultIssueContextAbsent(initialTaskRequest)
        control.releaseInitialToolExecution()
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: COMPLETION_TEXT,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await verifyLocalBoardUnread(control, associatedTaskTabSelector)
        phase = 'project-space-default-issue-context-enriched'
        await enrichTrackedDefaultIssueTitle(
          control,
          associatedTaskTabSelector,
          `WEWORK_DESKTOP_E2E_TASK ${DEFAULT_ISSUE_ADDITIONAL_CONTEXT}`
        )
        control.setScenario('checkpoint_task')
        const enrichedIssueRequest = await sendProjectAiCheckpointPrompt(control, composerSelector)
        assertDefaultIssueReferenceIncluded(enrichedIssueRequest)
        phase = 'cloud-issue-task-sidebar-restored'
        await reloadMainWindow(
          control,
          'The Wework WebView did not reconnect while restoring a cloud Issue task'
        )
        await control.command('waitFor', `[data-testid="${taskRowTestId}"]`, {
          visible: true,
          timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        })
        await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        const restoredTaskId = taskRowTestId.replace('runtime-local-task-row-', '')
        await waitForWorkbenchTask(
          control,
          restoredTaskId,
          'The cloud Issue task row did not become the current runtime task'
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="work-item-guide-summary-title"]`,
          {
            text: `WEWORK_DESKTOP_E2E_TASK ${DEFAULT_ISSUE_ADDITIONAL_CONTEXT}`,
            visible: true,
            timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          }
        )
        await verifyExistingTaskBoardAssociation(control, associatedTaskTabSelector, {
          captureScreenshots: false,
        })
        phase = 'late-bound-project-space-attachment-tools'
        await verifyLateBoundIssueTools(control, composerSelector)
        await captureVerificationScreenshot(control, 'task-board-association-context-pill-open.png')
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(
          `Wework desktop task-board-association checkpoint passed. Evidence: ${resultDir}`
        )
        return
      }
      await verifyUserMessageNavigation({
        control,
        projectRowSelector,
        screenshotPrefix: 'initial-message-pending',
        taskRowTestId,
        userText: TASK_PROMPT,
      })

      if (VIEW_IMAGE_ONLY || MESSAGE_RESTORATION_ONLY) {
        control.releaseInitialToolExecution()
      } else {
        phase = 'send-mode-menu'
        await control.command('waitFor', '[data-testid="pause-response-button"]', {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await control.command('fill', composerSelector, { value: SEND_MODE_DRAFT })
        await control.command('waitFor', '[data-testid="send-mode-menu-button"]', {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await captureVerificationScreenshot(control, '01-send-mode-follow-up-ready.png')
        await control.command('click', '[data-testid="send-mode-menu-button"]')
        await control.command('waitFor', '[data-testid="send-mode-menu-button-menu"]', {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        const sendModeMenuText = await control.command(
          'getText',
          '[data-testid="send-mode-menu-button-menu"]'
        )
        assert.match(
          sendModeMenuText,
          /当前回复结束后发送|Send after current response/,
          'The send-after-turn option was not visible in the send mode menu'
        )
        assert.match(
          sendModeMenuText,
          /引导当前回复|Guide current response/,
          'The guide-current-turn option was not visible in the send mode menu'
        )
        assert.match(
          sendModeMenuText,
          /打断并立即发送|Interrupt and send now/,
          'The interrupt-and-send option was not visible in the send mode menu'
        )
        await captureVerificationScreenshot(control, '02-send-mode-menu-open.png')
        await control.command('press', 'body', { key: 'Escape' })
        await waitForSnapshot(
          control,
          snapshot => !snapshot.testIds.includes('send-mode-menu-button-menu'),
          'The send mode menu did not close before continuing'
        )
        await control.command('fill', composerSelector, { value: '' })
        if (!GUIDANCE_BACKGROUND_ONLY) {
          await verifyQueuedFollowUpNavigation({
            composerSelector,
            control,
            projectRowSelector,
            runningTaskRowTestId: taskRowTestId,
          })
        }
        if (QUEUE_NAVIGATION_ONLY) {
          await writeFile(
            join(resultDir, 'model-requests.json'),
            `${JSON.stringify(control.modelRequests, null, 2)}\n`,
            'utf8'
          )
          console.log(`Wework queue navigation desktop E2E passed. Evidence: ${resultDir}`)
          return
        }
        const backgroundNavigationTaskRowTestId = await createCheckpointTaskFixture(
          control,
          composerSelector
        )
        control.setScenario('initial')
        await ensureTaskRowVisible(control, taskRowTestId)
        await control.command('clickWhenEnabled', `[data-testid="${taskRowTestId}"]`, {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await control.command('waitFor', '[data-testid="pause-response-button"]', {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        taskRowTestId = await verifyBackgroundGuidanceNavigation({
          composerSelector,
          control,
          otherTaskRowTestId: backgroundNavigationTaskRowTestId,
          runningTaskRowTestId: taskRowTestId,
        })
        if (GUIDANCE_BACKGROUND_ONLY) {
          await writeFile(
            join(resultDir, 'model-requests.json'),
            `${JSON.stringify(control.modelRequests, null, 2)}\n`,
            'utf8'
          )
          console.log(`Wework background guidance desktop E2E passed. Evidence: ${resultDir}`)
          return
        }
      }

      phase = 'initial-task-completion'
      if (control.modelStage !== 'complete') {
        control.releaseInitialToolExecution()
      }
      await verifyCompletedProjectConversation({
        assistantText: COMPLETION_TEXT,
        control,
        projectRowSelector,
        screenshotPrefix: 'initial-message-completed',
        taskRowTestId,
        userText: TASK_PROMPT,
        workspacePath,
        readTask: async address =>
          (
            await requestExecutor(
              control,
              'runtime.tasks.get',
              { address },
              DEFAULT_STEP_TIMEOUT_MS
            )
          ).task,
      })
      phase = 'private-im-stand-in-entry'
      assert.equal(
        await control.command('getElementCount', '[data-testid="continue-in-im-button"]'),
        '0',
        'Private IM connects through stand-in settings instead of a task binding'
      )
      if (associatedTaskTabSelector) {
        phase = 'project-space-selected-task-tracked'
        await verifyExplicitlyTrackedTask(control, associatedTaskTabSelector)
      }
      if (MESSAGE_RESTORATION_ONLY) {
        await verifyFollowUpMessageRestoration({
          composerSelector,
          control,
          projectRowSelector,
          taskRowTestId,
        })
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(`Wework message restoration desktop E2E passed. Evidence: ${resultDir}`)
        return
      }
      await control.command('waitFor', '[data-testid="processing-duration-label"]')
      await control.command('scrollIntoViewAsUser', '[data-testid="processing-duration-label"]')
      await control.command('waitFor', '[data-testid="processing-duration-label"]', {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('expandProcessingSummaries', 'body')
      await control.command('waitFor', '[data-testid="processing-summary-toggle"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const processingSummaryText = await control.command(
        'getText',
        '[data-testid="processing-summary-toggle"]'
      )
      assert.match(
        processingSummaryText,
        /编辑 1 个文件|edited 1 file/,
        'The processing summary did not report the edited file'
      )
      await control.command('waitFor', '[aria-label="编辑 1"], [aria-label="Edits 1"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      if (process.platform === 'darwin') {
        await control.command('scrollIntoView', '[data-testid="processing-summary-header"]')
        await control.command('waitFor', '[data-testid="processing-summary-toggle"]', {
          visible: true,
          stableMs: 500,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
        const processingSummaryScreenshot = await control.command(
          'capture',
          '[data-testid="processing-summary-toggle"]'
        )
        await writeFile(
          join(resultDir, 'processing-summary.png'),
          Buffer.from(processingSummaryScreenshot.replace(/^data:image\/png;base64,/, ''), 'base64')
        )
      }
      await control.command('click', '[data-testid="processing-summary-toggle"]')
      await control.command('waitFor', '[data-testid="file-change-stats-label"]', {
        text: '+1',
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      if (VIEW_IMAGE_ONLY) {
        await verifyViewImageProcessingBlock(control)
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(`Wework view_image desktop E2E passed. Evidence: ${resultDir}`)
        return
      }
      const changedEnvironmentText = await control.command(
        'getText',
        '[data-testid="file-change-stats-label"]'
      )
      assert.match(
        changedEnvironmentText,
        /\+1\s*-0/,
        'The real apply_patch result did not render the expected file diff'
      )

      phase = 'file-changes-revert-confirmation'
      await control.command('waitFor', '[data-testid="revert-file-changes-button"]')
      await control.command('scrollIntoViewAsUser', '[data-testid="revert-file-changes-button"]')
      await control.command('clickWhenEnabled', '[data-testid="revert-file-changes-button"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('waitFor', '[data-testid="confirm-revert-file-changes-button"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('click', '[data-testid="cancel-revert-file-changes-button"]')
      await waitForSnapshot(
        control,
        snapshot => !snapshot.testIds.includes('confirm-revert-file-changes-button'),
        'Cancelling the file changes revert confirmation did not restore the conversation'
      )
      await control.command('waitFor', '[data-testid="revert-file-changes-button"]', {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })

      phase = 'workspace-mention'
      await control.command('fill', composerSelector, { value: '@auth' })
      await control.command('clickElementWithText', '[data-testid^="workspace-mention-option-"]', {
        text: 'auth.ts',
      })
      await control.command('waitFor', '[data-testid="composer-path-chip-auth-ts"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('fill', composerSelector, { value: '' })

      assert.equal(
        await readFile(join(workspacePath, ARTIFACT_NAME), 'utf8'),
        `${ARTIFACT_CONTENT}\n`,
        'The real Codex tool execution did not create the expected workspace artifact'
      )
      assert.equal(
        control.modelStage,
        'complete',
        'The model service did not complete the Codex tool loop'
      )
      assert.ok(
        control.modelRequests.length >= 2,
        'The real Codex did not make both model requests'
      )
      assert.ok(
        control.catalogRequests.length >= 1,
        'The Codex model catalog did not pass through the local router'
      )
      assert.ok(
        typeof control.modelRequests[0].body.model === 'string' &&
          control.modelRequests[0].body.model.length > 0,
        'The real Codex request did not select a model'
      )
      assert.ok(
        control.toolOutput,
        'Codex did not report its real tool execution to the model service'
      )

      phase = 'conversation-model-restore'
      if (!taskRowTestId) {
        const taskSnapshot = await waitForSnapshot(
          control,
          snapshot => snapshot.testIds.some(testId => testId.startsWith('runtime-local-task-row-')),
          'The completed task was not available for model restoration'
        )
        taskRowTestId = taskSnapshot.testIds.find(testId =>
          testId.startsWith('runtime-local-task-row-')
        )
      }
      assert.ok(taskRowTestId, 'The completed task row was not found')

      if (SIDE_CHAT_ONLY) {
        phase = 'side-chat-attachment-isolation'
        await verifySideChatAttachmentIsolation({ control, taskRowTestId })
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(`Wework side-chat desktop E2E passed. Evidence: ${resultDir}`)
        return
      }

      if (RUNNING_FORK_ONLY) {
        phase = 'running-follow-up-fork'
        await verifyRunningFollowUpFork({
          composerSelector,
          control,
          executorHome,
          sourceTaskRowTestId: taskRowTestId,
        })
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(`Wework running-fork desktop E2E passed. Evidence: ${resultDir}`)
        return
      }

      if (!COMPLETED_FORK_ONLY) {
        phase = 'running-follow-up-fork'
        await verifyRunningFollowUpFork({
          composerSelector,
          control,
          executorHome,
          sourceTaskRowTestId: taskRowTestId,
        })
      }

      phase = 'completed-turn-fork'
      await verifyCompletedTurnFork({
        composerSelector,
        control,
        executorHome,
        sourceTaskRowTestId: taskRowTestId,
        workspacePath,
      })
      if (COMPLETED_FORK_ONLY) {
        await writeFile(
          join(resultDir, 'model-requests.json'),
          `${JSON.stringify(control.modelRequests, null, 2)}\n`,
          'utf8'
        )
        console.log(`Wework completed-fork desktop E2E passed. Evidence: ${resultDir}`)
        return
      }

      phase = 'blank-task-draft-restoration'
      await control.command(
        'clickWhenEnabled',
        `${projectRowSelector} [data-testid="project-new-conversation-button"]`
      )
      await control.command('waitFor', composerSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await control.command('fill', composerSelector, { value: UNSENT_BLANK_TASK_DRAFT })
      await waitForPersistedComposerInput(
        control,
        UNSENT_BLANK_TASK_DRAFT,
        'The blank task composer did not persist its draft before switching tasks'
      )
      await control.command('click', `[data-testid="${taskRowTestId}"]`)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: COMPLETION_TEXT,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command(
        'clickWhenEnabled',
        `${projectRowSelector} [data-testid="project-new-conversation-button"]`
      )
      await waitForControlValue(
        control,
        composerSelector,
        UNSENT_BLANK_TASK_DRAFT,
        'The blank task lost its unsent composer draft after switching tasks'
      )
      await waitForControlSelectionOffset(
        control,
        composerSelector,
        UNSENT_BLANK_TASK_DRAFT.length,
        'The restored blank task draft did not place the caret at the end'
      )
      await control.command('fill', composerSelector, { value: '' })

      if (!REQUEST_INPUT_ONLY) {
        await control.command('click', '[data-testid="new-chat-button"]')
        await control.command('waitFor', composerSelector, {
          timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
        })
        await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
        await ensureTaskRowVisible(control, taskRowTestId)
        await control.command('click', `[data-testid="${taskRowTestId}"]`)
        await control.command('waitFor', '[data-testid="model-selector-button"]', {
          text: DEFAULT_MODEL_LABEL,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })

        phase = 'follow-up'
        await verifyFollowUpMessageRestoration({
          composerSelector,
          control,
          projectRowSelector,
          taskRowTestId,
        })
      }

      phase = 'background-task-plan'
      await verifyBackgroundTaskPlanRestoration({ composerSelector, control })

      phase = 'background-request-user-input'
      control.setScenario('request_user_input')
      await ensurePlanMode(control)
      await sendPromptUntilScenarioRequest(
        control,
        composerSelector,
        REQUEST_USER_INPUT_PROMPT,
        'request_user_input'
      )
      const requestInputDebugSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      const requestInputTaskId = requestInputDebugSnapshot.workbench?.currentRuntimeTask?.taskId
      assert.ok(
        requestInputTaskId,
        'The request-user-input task did not expose its runtime task ID'
      )
      const requestInputTaskRowTestId = `runtime-local-task-row-${requestInputTaskId}`
      await verifyRuntimeWorkSilentRefresh(
        control,
        requestInputDebugSnapshot.workbench.currentRuntimeTask
      )
      await control.command('waitFor', `[data-testid="${requestInputTaskRowTestId}"]`, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', composerSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await control.command('click', composerSelector)
      await control.command('press', 'body', { key: 'Escape' })
      await captureVerificationScreenshot(control, '01-request-running-in-background.png')
      await withTimeout(
        control.releaseRequestUserInputResponse(),
        DEFAULT_STEP_TIMEOUT_MS,
        'Timed out waiting for the request-user-input SSE response'
      )
      await control.command('press', 'body', { key: 'Escape' })
      await control.command('click', `[data-testid="${requestInputTaskRowTestId}"]`)
      await control.command('waitFor', '[data-testid="request-user-input-card"]', {
        text: REQUEST_USER_INPUT_QUESTION,
        visible: true,
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await captureVerificationScreenshot(control, '02-background-request-user-input-visible.png')
      await new Promise(resolvePromise => setTimeout(resolvePromise, 3_000))
      const previousWindowSize = JSON.parse(
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 1_200, height: 420 }),
        })
      )
      try {
        const sidebarScrollerSelector = '[data-testid="sidebar-worklists-scroll"]'
        const overflowMetrics = await waitForOverflowMetrics(
          control,
          sidebarScrollerSelector,
          'The constrained sidebar task list did not overflow',
          DEFAULT_STEP_TIMEOUT_MS
        )
        const maxScrollTop = overflowMetrics.scrollHeight - overflowMetrics.clientHeight
        assert.ok(maxScrollTop > 8, 'The constrained sidebar did not have a non-edge scroll range')
        let sidebarBeforeRefresh
        for (const scrollRatio of [0.2, 0.8, 0.5]) {
          await control.command('scrollToRatioAsUser', sidebarScrollerSelector, {
            value: String(scrollRatio),
          })
          const candidateSidebarMetrics = await getSingleElementMetrics(
            control,
            sidebarScrollerSelector,
            'The manually scrolled sidebar before the runtime refresh'
          )
          const candidateActiveTaskRow = await getSingleElementMetrics(
            control,
            `[data-testid="${requestInputTaskRowTestId}"]`,
            'The active task row after manually scrolling the sidebar'
          )
          const activeTaskHidden =
            candidateActiveTaskRow.bottom < candidateSidebarMetrics.top - 2 ||
            candidateActiveTaskRow.top > candidateSidebarMetrics.bottom + 2
          if (
            candidateSidebarMetrics.scrollTop > 2 &&
            distanceFromBottom(candidateSidebarMetrics) > 2 &&
            activeTaskHidden
          ) {
            assert.ok(
              Math.abs(candidateSidebarMetrics.scrollTop - maxScrollTop * scrollRatio) <= 2,
              `The sidebar task list did not reach the requested ${scrollRatio} scroll ratio`
            )
            sidebarBeforeRefresh = candidateSidebarMetrics
            break
          }
        }
        assert.ok(
          sidebarBeforeRefresh,
          'The sidebar task list did not expose a non-edge position with the active task hidden'
        )

        await control.command('click', '[data-testid="request-user-input-option-direction-1"]')
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: REQUEST_USER_INPUT_COMPLETION_TEXT,
          visible: true,
          stableMs: COMPOSER_READY_STABILITY_MS,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
        await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
        const sidebarAfterRefresh = await getSingleElementMetrics(
          control,
          sidebarScrollerSelector,
          'The manually scrolled sidebar after the runtime refresh'
        )
        assert.ok(
          Math.abs(sidebarAfterRefresh.scrollTop - sidebarBeforeRefresh.scrollTop) <= 2,
          `The sidebar task list jumped from ${sidebarBeforeRefresh.scrollTop}px to ${sidebarAfterRefresh.scrollTop}px after the active task refreshed`
        )
        await captureVerificationScreenshot(
          control,
          '03-sidebar-manual-scroll-preserved.png',
          sidebarScrollerSelector
        )
      } finally {
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify(previousWindowSize),
        })
      }
      await captureVerificationScreenshot(control, '04-delayed-answer-completed.png')
      await control.command('click', '[data-testid="cancel-plan-mode-button"]')
      if (REQUEST_INPUT_ONLY) return
      if (shouldStopAfterDesktopCheckpoint('core-task-flow')) {
        console.log(`Wework desktop core-task-flow checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('window-lifecycle')) {
      taskRowTestId = await verifyBackgroundTaskWindowLifecycle({
        app,
        appBundlePath,
        appIdentifier,
        composerSelector,
        control,
        executorLogPath,
        restartDesktopApp,
        setPhase: value => {
          phase = value
        },
      })
      taskRowCompletionText = WINDOW_LIFECYCLE_COMPLETION_TEXT
      if (shouldStopAfterDesktopCheckpoint('window-lifecycle')) {
        console.log(`Wework desktop window-lifecycle checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('goal-lifecycle')) {
      phase = 'goal-missing-snapshot-reconciliation'
      await verifyMissingGoalSnapshotReconciliation({
        composerSelector,
        control,
      })

      phase = 'goal-busy-handoff'
      await verifyBusyTurnGoalHandoff({
        composerSelector,
        control,
        executorLogPath,
      })

      phase = 'goal-idle-unread'
      await verifyActiveGoalIdleUnreadLifecycle({
        composerSelector,
        control,
        executorLogPath,
        nativeCompletionRace: true,
      })

      phase = 'goal-restart-recovery'
      await verifyGoalRestartRecoveryLifecycle({
        composerSelector,
        control,
        executorLogPath,
        restartDesktopApp,
      })
      if (shouldStopAfterDesktopCheckpoint('goal-lifecycle')) {
        console.log(`Wework desktop goal-lifecycle checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('supervisor-lifecycle')) {
      phase = 'supervisor-lifecycle'
      await verifyTaskSupervisorLifecycle({ composerSelector, control })
      if (shouldStopAfterDesktopCheckpoint('supervisor-lifecycle')) {
        console.log(`Wework desktop supervisor-lifecycle checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('resilience')) {
      const setPhase = value => {
        phase = value
      }
      await verifyConversationSendAndQueue({
        composerSelector,
        control,
        setPhase,
        rejectionPhase: 'send-rejection-notice',
        queuePhase: 'queue-management',
      })

      phase = 'early-cancellation'
      const {
        cancelledTaskId,
        cancellationRequestCountBeforeStop,
        earlyPromptVisibleBeforeCancel,
        unboundCancellationTurn,
        cancellationText,
        transportEvidence,
      } = await verifyPreDispatchCancellation({
        composerSelector,
        control,
        transport: localCancellationTransport(control, executorLogPath),
      })

      phase = 'running-cancellation'
      control.setScenario('cancellation')
      await sendPrompt(control, composerSelector, CANCELLATION_RUNNING_PROMPT)
      await withTimeout(
        control.awaitNextScenarioRequest('cancellation_running'),
        DEFAULT_STEP_TIMEOUT_MS,
        'The model service did not receive the running cancellation request'
      )
      await control.command('waitFor', '[data-testid="pause-response-button"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const runningCancellationSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      assert.equal(
        runningCancellationSnapshot.workbench?.currentRuntimeTask?.taskId,
        cancelledTaskId,
        'The running cancellation unexpectedly switched runtime tasks'
      )
      const runningCancellationLogOffset = (await readFile(executorLogPath, 'utf8').catch(() => ''))
        .length
      await control.command('click', '[data-testid="pause-response-button"]')
      await waitForLogPattern(
        executorLogPath,
        /app IPC request finished .* method=runtime\.tasks\.cancel .* ok=true/,
        { fromOffset: runningCancellationLogOffset }
      )
      await waitForWorkbenchDebugState(
        control,
        snapshot =>
          snapshot.workbench?.currentRuntimeTask?.taskId === cancelledTaskId &&
          snapshot.workbench?.lifecycleCurrentTaskRunning === false &&
          snapshot.pane?.status?.taskExecution?.status === 'cancelled',
        'The running cancellation did not settle before releasing the stale response'
      )
      const runningCancellationText = await control.command('getText', 'body')
      assert.equal(
        runningCancellationText.includes(CANCELLATION_COMPLETION_TEXT),
        false,
        'The running task rendered its completion after cancellation'
      )

      phase = 'cancellation-replacement'
      const replacementRequestCountBefore =
        control.scenarioRequests.get('cancellation_replacement')?.length ?? 0
      await sendPrompt(control, composerSelector, CHECKPOINT_TASK_PROMPT)
      await control.awaitScenarioRequestCount(
        'cancellation_replacement',
        replacementRequestCountBefore + 1
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: CHECKPOINT_TASK_COMPLETION_TEXT,
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })

      phase = 'cancellation-late-old-response'
      const cancellationRequestCountBeforeRelease =
        control.scenarioRequests.get('cancellation')?.length ?? 0
      control.releaseCancellationResponse()
      // Keep a bounded negative observation window after releasing the stale stream;
      // a passing absence check must span the event-delivery turn.
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000))
      const cancellationRequestCountAfterRelease =
        control.scenarioRequests.get('cancellation')?.length ?? 0
      const cancellationTextAfterUpstreamCompletion = await control.command('getText', 'body')
      assert.equal(
        cancellationTextAfterUpstreamCompletion.includes(CANCELLATION_COMPLETION_TEXT),
        false,
        'The cancelled task rendered content emitted after cancellation'
      )
      const cancellationSnapshotAfterUpstreamCompletion = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      assert.equal(
        cancellationSnapshotAfterUpstreamCompletion.workbench?.lifecycleCurrentTaskRunning,
        false,
        'The cancelled task resumed after the upstream completion response'
      )
      assert.equal(
        cancellationSnapshotAfterUpstreamCompletion.pane?.status?.isBusy,
        false,
        'The cancelled task made the composer busy after the upstream completion response'
      )
      assert.equal(
        cancellationTextAfterUpstreamCompletion.includes(CHECKPOINT_TASK_COMPLETION_TEXT),
        true,
        'The replacement response disappeared after releasing the cancelled stream'
      )
      assert.equal(
        cancellationTextAfterUpstreamCompletion.includes(CANCELLATION_PROMPT),
        false,
        'The unbound cancelled prompt reappeared after the replacement response'
      )
      const cancellationUiAfterUpstreamCompletion = JSON.parse(
        await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
      )
      assert.equal(
        cancellationUiAfterUpstreamCompletion.testIds.includes('pause-response-button'),
        false,
        'The cancelled task restored the stop control after the upstream completion response'
      )

      phase = 'cancellation-reopen'
      await reloadMainWindow(
        control,
        'The cancelled conversation did not reconnect for stale-response verification'
      )
      const cancelledTaskRowTestId = `runtime-local-task-row-${cancelledTaskId}`
      await ensureTaskRowVisible(control, cancelledTaskRowTestId)
      const cancelledTaskRowSelector = `[data-testid="${cancelledTaskRowTestId}"]`
      await control.command('clickWhenEnabled', cancelledTaskRowSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await waitForWorkbenchTask(
        control,
        cancelledTaskId,
        'The cancelled conversation did not reopen after the stale response was released'
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: CHECKPOINT_TASK_COMPLETION_TEXT,
        visible: true,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      const reopenedCancellationText = await control.command('getText', 'body')
      assert.equal(
        reopenedCancellationText.includes(CANCELLATION_COMPLETION_TEXT),
        false,
        'Reopening the conversation restored the cancelled completion at the end'
      )
      assert.equal(
        reopenedCancellationText.includes(CANCELLATION_PROMPT),
        false,
        'Reopening the conversation restored the unbound cancelled prompt'
      )
      await writeFile(
        join(resultDir, 'cancellation-race-evidence.json'),
        JSON.stringify(
          {
            cancellationRequestCountAfterRelease,
            cancellationRequestCountBeforeRelease,
            cancellationRequestCountBeforeStop,
            preDispatchReceipt: transportEvidence,
            cancelledTaskId,
            earlyPromptVisibleBeforeCancel,
            earlyPromptVisibleAfterCancel: cancellationText.includes(CANCELLATION_PROMPT),
            earlyPromptVisibleAfterReopen: reopenedCancellationText.includes(CANCELLATION_PROMPT),
            earlyPromptVisibleAfterReplacement:
              cancellationTextAfterUpstreamCompletion.includes(CANCELLATION_PROMPT),
            runningCancellationRequestObserved: true,
            unboundTurnAtStop: unboundCancellationTurn,
            replacementVisibleAfterRelease: cancellationTextAfterUpstreamCompletion.includes(
              CHECKPOINT_TASK_COMPLETION_TEXT
            ),
            staleCompletionVisibleAfterRelease: cancellationTextAfterUpstreamCompletion.includes(
              CANCELLATION_COMPLETION_TEXT
            ),
            staleCompletionVisibleAfterReopen: reopenedCancellationText.includes(
              CANCELLATION_COMPLETION_TEXT
            ),
          },
          null,
          2
        ) + '\n',
        'utf8'
      )

      const readTask = async () => {
        const snapshot = await waitForWorkbenchDebugState(
          control,
          state => Boolean(state.workbench?.currentRuntimeTask?.taskId),
          'The local resilience scenario did not expose its runtime task ID'
        )
        return snapshot.workbench.currentRuntimeTask
      }
      await verifyConversationTurnRecovery({
        composerSelector,
        control,
        setPhase,
        phases: {
          retry: 'retry',
          rateLimit: 'rate-limit-recovery',
          connectionFailure: 'model-service-connection-error',
          reconnect: 'reconnect',
        },
        verifyRetry: verifyRetryFailureRestoration,
        readTask,
        targetName: 'local',
        async prepareReconnectTask() {
          setPhase('model-proxy-restart-recovery')
          await verifyModelProxyRestartRecovery({
            composerSelector,
            control,
            executorLogPath,
            restartDesktopApp,
          })
          return readTask()
        },
      })
      if (shouldStopAfterDesktopCheckpoint('resilience')) {
        console.log(`Wework desktop resilience checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('conversation-state')) {
      await ensureExperimentalFeaturesEnabled(control)
      if (!taskRowTestId) {
        taskRowTestId = await createCheckpointTaskFixture(control, composerSelector)
        taskRowCompletionText = CHECKPOINT_TASK_COMPLETION_TEXT
      }
      phase = 'fresh-chat'
      control.setScenario('fresh_chat')
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', composerSelector, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      const freshChatSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      assert.equal(
        freshChatSnapshot.text.includes(TASK_PROMPT),
        false,
        'The new conversation retained the previous task'
      )
      const secondTaskRowTestId = await verifyShortConversationLayout({
        composerSelector,
        control,
        restartDesktopApp,
      })

      phase = 'edit-last-user-message'
      await verifyLastUserMessageEdit({ composerSelector, control, restartDesktopApp })
      await ensureTaskRowVisible(control, secondTaskRowTestId)
      await control.command('clickWhenEnabled', `[data-testid="${secondTaskRowTestId}"]`, {
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await waitForWorkbenchTask(
        control,
        secondTaskRowTestId.replace('runtime-local-task-row-', ''),
        'The edit-message scenario did not restore the previous conversation'
      )

      phase = 'task-draft-isolation'
      await control.command('fill', composerSelector, { value: UNSENT_SECOND_TASK_DRAFT })
      await waitForPersistedComposerInput(
        control,
        UNSENT_SECOND_TASK_DRAFT,
        'The second task composer did not persist its draft before switching tasks'
      )
      await ensureTaskRowVisible(control, taskRowTestId)
      await control.command('click', `[data-testid="${taskRowTestId}"]`)
      await control.command('fill', composerSelector, { value: UNSENT_FIRST_TASK_DRAFT })
      await waitForPersistedComposerInput(
        control,
        UNSENT_FIRST_TASK_DRAFT,
        'The first task composer did not persist its draft before switching tasks'
      )
      await control.command('click', `[data-testid="${secondTaskRowTestId}"]`)
      await waitForControlValue(
        control,
        composerSelector,
        UNSENT_SECOND_TASK_DRAFT,
        'The second task lost its unsent composer draft after switching tasks'
      )
      await ensureTaskRowVisible(control, taskRowTestId)
      await control.command('click', `[data-testid="${taskRowTestId}"]`)
      await waitForControlValue(
        control,
        composerSelector,
        UNSENT_FIRST_TASK_DRAFT,
        'The first task lost its unsent composer draft after switching tasks'
      )

      phase = 'file-panel-scroll-anchor'
      control.setScenario('file_panel_anchor')
      await sendPrompt(control, composerSelector, FILE_PANEL_ANCHOR_PROMPT)
      const filePanelAnchorScopeSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"] [data-scroll-anchor]`
      const filePanelAnchorSelector = '[data-e2e-anchor-id="file-panel-anchor"]'
      const filePanelLinkSelector = `${filePanelAnchorSelector} [data-testid="assistant-markdown-link"]`
      const filePanelLinkTooltipSelector = '[data-testid="assistant-markdown-link-tooltip"]'
      const rightWorkspacePanelSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
      const conversationScrollerSelector = '[data-testid="desktop-workbench-content"]'
      await control.command('waitFor', filePanelAnchorScopeSelector, {
        text: FILE_PANEL_ANCHOR_MARKER,
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('scrollIntoViewAsUser', filePanelAnchorScopeSelector, {
        text: FILE_PANEL_ANCHOR_MARKER,
        value: 'start',
      })
      await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
      await control.command('scrollIntoViewAsUser', filePanelAnchorScopeSelector, {
        text: FILE_PANEL_ANCHOR_MARKER,
        value: 'start',
      })
      await control.command('markElementWithText', filePanelAnchorScopeSelector, {
        text: FILE_PANEL_ANCHOR_MARKER,
        value: 'file-panel-anchor',
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const { element: filePanelAnchorBeforeOpen, scroller: filePanelScrollerBeforeOpen } =
        await waitForElementInsideScroller(
          control,
          filePanelAnchorSelector,
          conversationScrollerSelector,
          'The linked file paragraph before opening the file panel'
        )
      assert.ok(
        distanceFromBottom(filePanelScrollerBeforeOpen) > 100,
        'The linked file paragraph did not move the conversation away from the bottom'
      )
      await captureVerificationScreenshot(control, 'file-panel-anchor-01-before-open.png')

      await control.command('click', filePanelLinkSelector)
      const activeLinkedFileTabSelector = `${RIGHT_TAB_BAR} [data-testid^="right-workspace-file-tab-"][role="tab"][aria-selected="true"]`
      await control.command('waitFor', activeLinkedFileTabSelector, {
        text: FILE_PANEL_LINK_NAME,
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const linkedFileTabId = await control.command('getAttribute', activeLinkedFileTabSelector, {
        value: 'data-testid',
        text: FILE_PANEL_LINK_NAME,
        visible: true,
      })
      assert.ok(linkedFileTabId, 'The linked file did not activate its workspace tab')
      const linkedFileTabSelector = `${RIGHT_TAB_BAR} [data-testid=${JSON.stringify(linkedFileTabId)}]`
      const linkedFileTabCloseSelector = `${RIGHT_TAB_BAR} [data-testid=${JSON.stringify(`${linkedFileTabId}-close-button`)}]`
      assert.equal(
        await control.command('getText', '[data-testid="workspace-file-path"]'),
        join(workspacePath, FILE_PANEL_LINK_NAME).replaceAll('\\', '/'),
        'The encoded Markdown file link did not resolve to the workspace file path'
      )
      await control.command('finishAnimations', 'body')
      const filePanelScrollerAfterOpen = await waitForElementWidth(
        control,
        conversationScrollerSelector,
        width => width < filePanelScrollerBeforeOpen.width - 100,
        'The conversation after opening a linked file',
        DEFAULT_STEP_TIMEOUT_MS
      )
      // Capture the settled state before the anchor expectation is read: a failing run has to show where
      // the paragraph ended up, not only where it started.
      await captureVerificationScreenshot(control, 'file-panel-anchor-02-after-open.png')
      let filePanelAnchorAfterOpen
      try {
        filePanelAnchorAfterOpen = await waitForElementTop(
          control,
          filePanelAnchorSelector,
          top => Math.abs(top - filePanelAnchorBeforeOpen.top) <= 8,
          'The linked file paragraph after opening the file panel',
          DEFAULT_STEP_TIMEOUT_MS
        )
      } catch (error) {
        const settled = {
          anchor: (await getElementMetrics(control, filePanelAnchorSelector)).at(-1) ?? null,
          scroller: await getSingleElementMetrics(
            control,
            conversationScrollerSelector,
            'The conversation after the anchor expectation failed'
          ),
        }
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} (before=${JSON.stringify({
            anchor: filePanelAnchorBeforeOpen,
            scroller: filePanelScrollerBeforeOpen,
          })} settled=${JSON.stringify(settled)})`
        )
      }
      assert.ok(
        filePanelScrollerAfterOpen.width < filePanelScrollerBeforeOpen.width - 100,
        `Opening the file panel did not resize the conversation from ${filePanelScrollerBeforeOpen.width}px; after=${filePanelScrollerAfterOpen.width}px`
      )
      assert.ok(
        Math.abs(filePanelAnchorAfterOpen.top - filePanelAnchorBeforeOpen.top) <= 8,
        `Opening the file panel moved the linked paragraph from ${filePanelAnchorBeforeOpen.top}px to ${filePanelAnchorAfterOpen.top}px`
      )
      assert.ok(
        filePanelAnchorAfterOpen.top >= filePanelScrollerAfterOpen.top - 2 &&
          filePanelAnchorAfterOpen.bottom <= filePanelScrollerAfterOpen.bottom + 2,
        `The linked file paragraph left the conversation viewport after opening the file panel: ${JSON.stringify(
          {
            anchor: filePanelAnchorAfterOpen,
            scroller: filePanelScrollerAfterOpen,
          }
        )}`
      )
      await control.command('click', linkedFileTabCloseSelector)
      await waitForValue(
        () => control.command('getElementCount', linkedFileTabSelector),
        count => Number(count) === 0,
        'The file panel remained open after the anchor regression check',
        DEFAULT_STEP_TIMEOUT_MS
      )
      await control.command('finishAnimations', 'body')
      const filePanelScrollerAfterClose = await waitForElementWidth(
        control,
        conversationScrollerSelector,
        width => Math.abs(width - filePanelScrollerBeforeOpen.width) <= 1,
        'The conversation after closing a linked file',
        DEFAULT_STEP_TIMEOUT_MS
      )
      const filePanelAnchorAfterClose = await waitForElementTop(
        control,
        filePanelAnchorSelector,
        top => Math.abs(top - filePanelAnchorBeforeOpen.top) <= 8,
        'The linked file paragraph after closing the file panel',
        DEFAULT_STEP_TIMEOUT_MS
      )
      assert.ok(
        Math.abs(filePanelScrollerAfterClose.width - filePanelScrollerBeforeOpen.width) <= 1,
        `Closing the file panel did not restore the conversation width from ${filePanelScrollerAfterOpen.width}px; after=${filePanelScrollerAfterClose.width}px`
      )
      assert.ok(
        Math.abs(filePanelAnchorAfterClose.top - filePanelAnchorBeforeOpen.top) <= 8,
        `Closing the file panel moved the linked paragraph from ${filePanelAnchorBeforeOpen.top}px to ${filePanelAnchorAfterClose.top}px`
      )
      await control.command('click', filePanelLinkSelector)
      await control.command('waitFor', linkedFileTabSelector, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('finishAnimations', 'body')
      await control.command('pointerLeave', filePanelLinkSelector, {
        target: rightWorkspacePanelSelector,
      })
      await control.command('hover', filePanelLinkSelector)
      await control.command('waitFor', filePanelLinkTooltipSelector, {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const filePanelLinkTooltipPosition = await control.command(
        'getComputedStyleValue',
        filePanelLinkTooltipSelector,
        { value: 'position' }
      )
      const filePanelLinkTooltipZIndex = Number(
        await control.command('getComputedStyleValue', filePanelLinkTooltipSelector, {
          value: 'z-index',
        })
      )
      assert.equal(
        Number(await control.command('getElementCount', rightWorkspacePanelSelector)),
        1,
        'The active workbench did not expose exactly one right workspace panel'
      )
      const rightWorkspacePanelZIndex = Number(
        await control.command('getComputedStyleValue', rightWorkspacePanelSelector, {
          value: 'z-index',
        })
      )
      assert.equal(
        filePanelLinkTooltipPosition,
        'fixed',
        'The assistant file-link tooltip was not lifted into a viewport layer'
      )
      assert.ok(
        Number.isFinite(filePanelLinkTooltipZIndex) &&
          Number.isFinite(rightWorkspacePanelZIndex) &&
          filePanelLinkTooltipZIndex > rightWorkspacePanelZIndex,
        `The assistant file-link tooltip layer ${filePanelLinkTooltipZIndex} did not clear the right workspace panel layer ${rightWorkspacePanelZIndex}`
      )
      await captureVerificationScreenshot(control, 'file-panel-anchor-03-link-tooltip.png')
      await control.command('press', filePanelLinkSelector, { key: 'Escape' })
      await control.command('waitFor', filePanelLinkTooltipSelector, {
        visible: false,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('waitFor', linkedFileTabSelector, {
        visible: true,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })

      phase = 'workspace-resources-across-conversation-switch'
      await writeFile(
        join(workspacePath, GIT_SEED_NAME),
        `${GIT_SEED_CONTENT}${FILE_PREVIEW_RESTORE_MARKER}\n${REVIEW_RESTORE_MARKER}\n`
      )
      const firstTaskDebugSnapshot = JSON.parse(
        await control.command('getWorkbenchDebugSnapshot', 'body')
      )
      const firstTaskWorkspacePath =
        firstTaskDebugSnapshot.workbench?.currentRuntimeTask?.workspacePath
      assert.ok(
        firstTaskWorkspacePath,
        'The first task did not expose a workspace path for review restoration'
      )
      const activeWorkspaceTabSelector = '[data-workspace-tab-content][aria-hidden="false"]'
      await control.command('waitFor', activeWorkspaceTabSelector, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      const activeWorkspaceTabId = await control.command(
        'getAttribute',
        activeWorkspaceTabSelector,
        { value: 'data-workspace-tab-content', visible: true }
      )
      assert.ok(
        activeWorkspaceTabId === 'fixed-task' || activeWorkspaceTabId?.startsWith('task-'),
        `Expected an active task workspace tab, received ${activeWorkspaceTabId}`
      )
      const activeTaskWorkbenchSelector =
        `[data-testid="workspace-tab-content-${activeWorkspaceTabId}"] ` +
        '[data-testid="desktop-workbench-main"]'
      const activeBrowserInputSelector = `${activeTaskWorkbenchSelector} [data-testid="workspace-browser-url-input"]`
      const activeTerminalSelector = `${activeTaskWorkbenchSelector} [data-testid="workspace-terminal-window"]`
      const bottomPanelToggleSelector = '[data-testid="toggle-bottom-workspace-panel-button"]'
      const bottomWorkspaceTabCloseSelector = '[data-testid="close-bottom-workspace-tab-button"]'
      const rightBrowserTabSelector = '[data-testid="right-workspace-browser-tab-1"]'
      const rightBrowserTabCloseSelector =
        '[data-testid="right-workspace-browser-tab-1-close-button"]'
      const retainedBrowserUrl = 'https://example.com/session-state'
      await control.command('waitFor', '[data-testid="workspace-markdown-preview"]', {
        target: activeTaskWorkbenchSelector,
        text: FILE_PREVIEW_RESTORE_MARKER,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      assert.equal(
        await control.command(
          'getText',
          `${activeTaskWorkbenchSelector} [data-testid="workspace-file-path"]`
        ),
        join(workspacePath, FILE_PANEL_LINK_NAME).replaceAll('\\', '/'),
        'The linked absolute file opened from the wrong workspace target'
      )
      await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
      await control.command('click', '[data-testid="right-workspace-browser-option"]')
      await control.command('waitFor', activeBrowserInputSelector, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('fill', activeBrowserInputSelector, { value: retainedBrowserUrl })
      await control.command('submit', activeBrowserInputSelector)
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="workspace-browser-native-view"]`,
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await control.command('click', bottomPanelToggleSelector)
      const firstTaskBottomWorkspaceSnapshot = await waitForSnapshot(
        control,
        value => {
          const terminalOpened =
            value.testIds.includes('workspace-terminal-window') &&
            !value.testIds.includes('workspace-tool-launcher')
          const localTerminalUnavailable =
            value.testIds.includes('workspace-tool-launcher') &&
            value.testIds.includes('workspace-local-device-limited-tools')
          return terminalOpened || localTerminalUnavailable
        },
        'The first task bottom workspace panel did not open a terminal or limited-tools launcher',
        DEFAULT_STEP_TIMEOUT_MS,
        activeTaskWorkbenchSelector
      )
      const firstTaskOpenedTerminal = firstTaskBottomWorkspaceSnapshot.testIds.includes(
        'workspace-terminal-window'
      )
      await control.command('click', '[data-testid="right-workspace-new-tab-button"]')
      await control.command('click', '[data-testid="right-workspace-review-option"]')
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="review-view-switcher-button"]`,
        {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      await control.command(
        'click',
        `${activeTaskWorkbenchSelector} [data-testid="review-view-switcher-button"]`
      )
      await control.command('click', '[data-testid="review-view-switcher-option"]:first-child')
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-file-tree"]`,
        {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-file-diff-toggle"]`,
        {
          text: GIT_SEED_NAME,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      assert.match(
        await control.command(
          'getText',
          `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-toolbar"]`
        ),
        /\+2\s*-0/,
        'The review fixture did not expose both README additions before switching tasks'
      )
      await control.command('click', `[data-testid="${secondTaskRowTestId}"]`)
      const secondTaskId = secondTaskRowTestId.replace('runtime-local-task-row-', '')
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.workbench?.currentRuntimeTask?.taskId === secondTaskId,
        'The workbench did not switch to the second task before checking workspace isolation'
      )
      const secondTaskWorkspaceSnapshot = JSON.parse(
        await control.command('snapshot', activeTaskWorkbenchSelector)
      )
      assert.equal(
        secondTaskWorkspaceSnapshot.testIds.includes('workspace-terminal-window'),
        false,
        'The first task terminal leaked into the second task'
      )
      assert.equal(
        secondTaskWorkspaceSnapshot.testIds.includes('workspace-browser-panel'),
        false,
        'The first task browser leaked into the second task'
      )
      assert.equal(
        secondTaskWorkspaceSnapshot.testIds.includes('workspace-file-editor'),
        false,
        'The first task file editor leaked into the second task'
      )
      assert.equal(
        secondTaskWorkspaceSnapshot.testIds.includes('file-changes-review-panel'),
        false,
        'The first task review leaked into the second task'
      )
      assert.equal(
        secondTaskWorkspaceSnapshot.testIds.includes('workspace-tool-launcher'),
        false,
        'The first task bottom workspace launcher leaked into the second task'
      )
      await ensureTaskRowVisible(control, taskRowTestId)
      await control.command('click', `[data-testid="${taskRowTestId}"]`)
      if (firstTaskOpenedTerminal) {
        await control.command('waitFor', activeTerminalSelector, {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        })
      } else {
        await waitForSnapshot(
          control,
          value =>
            value.testIds.includes('bottom-workspace-panel') &&
            value.testIds.includes('workspace-tool-launcher') &&
            value.testIds.includes('workspace-local-device-limited-tools'),
          'The first task bottom workspace limited-tools state was not restored',
          DEFAULT_STEP_TIMEOUT_MS,
          activeTaskWorkbenchSelector
        )
      }
      await waitForComposerFocus(
        control,
        DEFAULT_STEP_TIMEOUT_MS,
        'Restoring a task with an open terminal did not leave keyboard focus in the composer'
      )
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-file-tree"]`,
        {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      await control.command(
        'waitFor',
        `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-file-diff-toggle"]`,
        {
          text: GIT_SEED_NAME,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      assert.match(
        await control.command(
          'getText',
          `${activeTaskWorkbenchSelector} [data-testid="file-changes-review-toolbar"]`
        ),
        /\+2\s*-0/,
        'The restored review lost the README diff statistics'
      )
      assert.equal(
        await control.command('getAttribute', '[data-testid="right-workspace-review-tab"]', {
          value: 'aria-selected',
        }),
        'true',
        'The review tab was not active after switching back to the first task'
      )
      await verifyWorkspaceReviewRefresh({
        control,
        resultDir,
        workspacePath,
        activeTaskWorkbenchSelector,
        setPhase: value => {
          phase = value
        },
      })
      phase = 'workspace-resources-restored'

      await control.command('click', linkedFileTabSelector)
      await control.command('waitFor', '[data-testid="workspace-markdown-preview"]', {
        target: activeTaskWorkbenchSelector,
        text: FILE_PREVIEW_RESTORE_MARKER,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      assert.equal(
        await control.command(
          'getText',
          `${activeTaskWorkbenchSelector} [data-testid="workspace-file-path"]`
        ),
        join(workspacePath, FILE_PANEL_LINK_NAME).replaceAll('\\', '/'),
        'The linked absolute file path was lost after switching conversations'
      )
      await control.command('click', rightBrowserTabSelector)
      await control.command('waitFor', activeBrowserInputSelector, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      assert.equal(
        await control.command('getValue', activeBrowserInputSelector),
        retainedBrowserUrl,
        'The Wework built-in browser URL was reset after switching conversations'
      )
      const restoredWorkspaceSnapshot = JSON.parse(await control.command('snapshot', 'body'))
      assert.ok(
        restoredWorkspaceSnapshot.testIds.includes('right-workspace-browser-tab-1'),
        'The browser tab was not restored after switching conversations'
      )
      assert.ok(
        restoredWorkspaceSnapshot.testIds.includes(linkedFileTabId),
        'The file tab was not restored after switching conversations'
      )
      assert.ok(
        restoredWorkspaceSnapshot.testIds.includes('right-workspace-review-tab'),
        'The review tab was not restored after switching conversations'
      )
      await control.command('finishAnimations', 'body')
      await captureVerificationScreenshot(control, 'workspace-panel-01-default-split.png')

      const expandedPanelToggleSelector =
        '[data-testid="toggle-right-workspace-panel-expanded-button"]'
      const rightPanelShellSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
      await control.command('click', expandedPanelToggleSelector)
      await control.command(
        'waitFor',
        '[data-testid="restore-conversation-from-expanded-workspace-button"]',
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await control.command('finishAnimations', 'body')
      assert.equal(
        await control.command('getInlineStyle', rightPanelShellSelector, { value: 'width' }),
        '100%',
        'The expanded right workspace panel did not occupy the full workbench width'
      )
      const expandedWorkspaceSnapshot = JSON.parse(
        await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
      )
      assert.equal(
        expandedWorkspaceSnapshot.testIds.includes('right-workspace-resize-handle'),
        false,
        'The right workspace resize handle remained visible while expanded'
      )
      assert.equal(
        expandedWorkspaceSnapshot.testIds.includes('project-chat-composer'),
        false,
        'The main composer remained visible while the non-chat workspace panel was expanded'
      )
      await captureVerificationScreenshot(control, 'workspace-panel-02-expanded.png')

      await control.command(
        'click',
        '[data-testid="restore-conversation-from-expanded-workspace-button"]'
      )
      await control.command('waitFor', '[data-testid="right-workspace-resize-handle"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('finishAnimations', 'body')
      await control.command('click', expandedPanelToggleSelector)
      await control.command(
        'waitFor',
        '[data-testid="restore-conversation-from-expanded-workspace-button"]',
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await control.command('finishAnimations', 'body')

      await control.command('toggleSidebar', '')
      await control.command('finishAnimations', 'body')
      const collapsedSidebarMetrics = await waitForElementWidth(
        control,
        '[data-testid="desktop-sidebar"]',
        width => width <= 1,
        'The desktop sidebar'
      )
      assert.ok(
        collapsedSidebarMetrics.width <= 1,
        'The desktop sidebar remained visible after it was collapsed'
      )
      assert.equal(
        await control.command('getInlineStyle', rightPanelShellSelector, { value: 'width' }),
        '100%',
        'The expanded right workspace panel changed width after the sidebar collapsed'
      )
      const sidebarHiddenPanelMetrics = await getSingleElementMetrics(
        control,
        rightPanelShellSelector,
        'The expanded right workspace panel'
      )
      const collapsedWorkbenchMetrics = await getSingleElementMetrics(
        control,
        ACTIVE_WORKBENCH_SELECTOR,
        'The collapsed workbench'
      )
      assert.ok(
        Math.abs(sidebarHiddenPanelMetrics.left - collapsedWorkbenchMetrics.left) <= 1,
        `The expanded right workspace panel was not aligned with the collapsed workbench: ${sidebarHiddenPanelMetrics.left}px versus ${collapsedWorkbenchMetrics.left}px`
      )
      await control.command('pointerLeave', '[data-testid="desktop-sidebar-preview"]')
      await control.command(
        'waitFor',
        '[data-testid="desktop-sidebar-preview"][aria-hidden="true"]',
        {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      await control.command('finishAnimations', 'body')
      await captureVerificationScreenshot(control, 'workspace-panel-03-expanded-sidebar-hidden.png')

      await control.command('toggleSidebar', '')
      await control.command('finishAnimations', 'body')
      await waitForElementWidth(
        control,
        '[data-testid="desktop-sidebar"]',
        width => width >= 239,
        'The desktop sidebar'
      )
      await control.command('click', expandedPanelToggleSelector)
      await control.command('waitFor', '[data-testid="right-workspace-resize-handle"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('finishAnimations', 'body')
      await captureVerificationScreenshot(control, 'workspace-panel-04-restored-split.png')
      await control.command('click', bottomWorkspaceTabCloseSelector)
      await control.command('hover', rightBrowserTabSelector)
      await control.command('click', rightBrowserTabCloseSelector)
      await control.command('click', linkedFileTabCloseSelector)
      await control.command('click', '[data-testid="right-workspace-review-tab-close-button"]')

      await control.command('fill', composerSelector, { value: '' })
      await control.command('click', `[data-testid="${secondTaskRowTestId}"]`)
      await control.command('fill', composerSelector, { value: '' })

      phase = 'background-completion-switch-and-reload'
      await verifyBackgroundCompletionRestore({
        composerSelector,
        control,
        otherTaskRowTestId: secondTaskRowTestId,
        resultDir,
      })
      if (desktopScenario) {
        phase = 'conversation-mention-switch-restore'
        desktopScenarioVerified = true
        await desktopScenario.verify(control)
      }
      if (shouldStopAfterDesktopCheckpoint('conversation-state')) {
        console.log(`Wework desktop conversation-state checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('workspace-attachments')) {
      if (!taskRowTestId) {
        taskRowTestId = await createCheckpointTaskFixture(control, composerSelector)
        taskRowCompletionText = CHECKPOINT_TASK_COMPLETION_TEXT
      }
      phase = 'standalone-new-task-state'
      await control.command('click', '[data-testid="runtime-chat-section-new-chat-button"]')
      const standaloneTaskSnapshot = await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.includes('project-work-button') &&
          (snapshot.text.includes('请选择项目') || snapshot.text.includes('Select project')),
        'The task-section new-task action selected a project'
      )
      assert.ok(
        standaloneTaskSnapshot.testIds.includes('project-work-button'),
        'The standalone new task did not render the project selector'
      )

      await control.command('click', '[data-testid="new-chat-button"]')
      await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.includes('project-work-button') &&
          (snapshot.text.includes('请选择项目') || snapshot.text.includes('Select project')),
        'The global new-task action did not preserve the standalone project state'
      )

      phase = 'permanent-worktree-create'
      const sourceProjectId = projectId
      const worktreeList = () =>
        commandOutput('git', ['worktree', 'list', '--porcelain'], { cwd: workspacePath })
      const worktreesBefore = worktreeList()
      await submitBlockedPermanentWorktree(
        control,
        sourceProjectId,
        join(executorHome, 'runtime-work'),
        'Local Worktree Registration Failure'
      )
      assert.equal(worktreeList(), worktreesBefore, 'Failed registration left a local Git worktree')
      const sourceProjectMenuTestId = `project-menu-${sourceProjectId}`
      await control.command('waitFor', `[data-testid="${sourceProjectMenuTestId}"]`, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await control.command('click', `[data-testid="${sourceProjectMenuTestId}"]`)
      await control.command('click', `[data-testid="create-permanent-worktree-${sourceProjectId}"]`)
      await control.command(
        'waitFor',
        `[data-testid="permanent-worktree-name-${sourceProjectId}"]`,
        {
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      await control.command('fill', `[data-testid="permanent-worktree-name-${sourceProjectId}"]`, {
        value: 'Permanent E2E',
      })
      await control.command(
        'click',
        `[data-testid="confirm-create-permanent-worktree-${sourceProjectId}"]`
      )
      await waitForSnapshot(
        control,
        snapshot => snapshot.text.includes('Permanent E2E'),
        'The permanent worktree was not added to the project list'
      )
      const worktreeState = JSON.parse(
        await readFile(join(executorHome, 'runtime-work', 'worktrees.json'), 'utf8')
      )
      assert.equal(
        Object.values(worktreeState.records ?? {}).some(record => record.permanent === true),
        true,
        'The created worktree was not marked permanent'
      )

      phase = 'composer-project-create-and-new-chat'
      const projectRowsBeforeComposerCreate = new Set(
        (
          await waitForSnapshot(
            control,
            snapshot => snapshot.testIds.includes('project-work-button'),
            'The project selector was not ready for composer project creation'
          )
        ).testIds.filter(testId => testId.startsWith('project-row-'))
      )
      await control.command('click', '[data-testid="project-work-button"]')
      await control.command('click', '[data-testid="add-local-project-option"]')
      await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })
      await waitForFolderPickerInitialized(control)
      await control.command('fill', '[data-testid="device-folder-path-input"]', {
        value: composerProjectPath,
      })
      await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
      await waitForFolderPathReady(control, composerProjectPath)
      await control.command(
        'clickWhenEnabled',
        '[data-testid="confirm-device-folder-picker-button"]',
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await confirmLocalProjectName(control, COMPOSER_PROJECT_NAME)
      const createdComposerProjectSnapshot = await waitForSnapshot(
        control,
        snapshot =>
          snapshot.text.includes(COMPOSER_PROJECT_NAME) &&
          snapshot.testIds.includes('project-work-button'),
        'The composer-created project was not selected after creation'
      )
      const createdComposerProjectRow = createdComposerProjectSnapshot.testIds.find(
        testId => testId.startsWith('project-row-') && !projectRowsBeforeComposerCreate.has(testId)
      )
      assert.ok(
        createdComposerProjectRow,
        'The composer-created project was not added to the sidebar'
      )

      await control.command('click', '[data-testid="runtime-chat-section-new-chat-button"]')
      await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.includes('project-work-button') &&
          (snapshot.text.includes('请选择项目') || snapshot.text.includes('Select project')),
        'The standalone new task did not clear the composer-created project'
      )
      await control.command(
        'clickWhenEnabled',
        `[data-testid="${createdComposerProjectRow}"] [data-testid="project-new-conversation-button"]`
      )
      await control.command('waitFor', '[data-testid="project-work-button"]', {
        text: COMPOSER_PROJECT_NAME,
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      })

      phase = 'side-chat-attachment-isolation'
      await verifySideChatAttachmentIsolation({
        control,
        expectedCompletionText: taskRowCompletionText,
        taskRowTestId,
      })

      phase = 'attachment-only-sidebar'
      await verifyAttachmentComposerClearsOnSubmit({
        composerSelector,
        control,
      })
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', composerSelector, { timeoutMs: WORKBENCH_READY_TIMEOUT_MS })
      await verifyAttachmentOnlySidebarLifecycle({
        app,
        appBundlePath,
        appIdentifier,
        composerSelector,
        control,
        executorHome,
      })

      phase = 'pasted-zip-attachment'
      await verifyPastedZipAttachment({ composerSelector, control })

      phase = 'pasted-workspace-paths'
      await verifyPastedWorkspacePaths({ composerSelector, control, workspacePath })

      phase = 'dropped-workspace-paths'
      await verifyDroppedWorkspacePaths({ composerSelector, control })
      if (shouldStopAfterDesktopCheckpoint('workspace-attachments')) {
        console.log(
          `Wework desktop workspace-attachments checkpoint passed. Evidence: ${resultDir}`
        )
        return
      }
    }

    if (shouldRunDesktopCheckpoint('local-harness')) {
      phase = 'local-harness-scenario'
      assert.ok(
        desktopScenario,
        'The local-harness checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      if (!desktopScenarioVerified) {
        desktopScenarioVerified = true
        await desktopScenario.verify(control)
      }
      await writeLocalHarnessDiagnostics(control, resultDir)
      if (shouldStopAfterDesktopCheckpoint('local-harness')) {
        console.log(`Wework desktop local-harness checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    if (shouldRunDesktopCheckpoint('embedded-browser')) {
      phase = 'embedded-browser-scenario'
      assert.ok(
        desktopScenario,
        'The embedded-browser checkpoint requires WEWORK_E2E_DESKTOP_SCENARIO_MODULE'
      )
      if (!desktopScenarioVerified) {
        desktopScenarioVerified = true
        await desktopScenario.verify(control)
      }
      if (shouldStopAfterDesktopCheckpoint('embedded-browser')) {
        console.log(`Wework desktop embedded-browser checkpoint passed. Evidence: ${resultDir}`)
        return
      }
    }

    await writeFile(
      join(resultDir, 'model-requests.json'),
      `${JSON.stringify(control.modelRequests, null, 2)}\n`,
      'utf8'
    )
    console.log(`Wework desktop task-flow E2E passed. Diagnostics: ${resultDir}`)
  } catch (error) {
    testFailed = true
    if (realModel) {
      await writeFile(join(resultDir, 'failure.txt'), String(error) + '\n', 'utf8')
      throw error
    }
    // Anchor the follow-up measurement to the failure itself; the diagnostic
    // captures below can consume several seconds of wall-clock time.
    const failedAt = Date.now()
    const finish = finishResourceBudget
    finishResourceBudget = undefined
    await finish?.({ failed: true }).catch(console.error)
    if (/Timed out (delivering|running) UI action/.test(String(error))) {
      await captureCommandDeliveryStacks(app)
      // Sample the stalled renderer without retrying or relaxing the failed command.
      const stopProfile = await startRendererCpuProfile(
        resultDir,
        'command-timeout.cpuprofile',
        3000,
        { captureControlDiagnostics: true }
      )
      try {
        await new Promise(resolve => setTimeout(resolve, 1000))
      } finally {
        await stopProfile()
      }
    }
    const networkDiagnostics = collectWindowsNetworkDiagnostics()
    await writeFile(
      join(resultDir, 'plugin-runtime-diagnostics.json'),
      `${JSON.stringify(await collectPluginRuntimeDiagnostics(homePath, executorHome, cloudEnvironment), null, 2)}\n`,
      'utf8'
    )
    await writeFile(
      join(resultDir, 'codex-sqlite-diagnostics.json'),
      `${JSON.stringify(await collectCodexSqliteDiagnostics(codexSqliteHome), null, 2)}\n`,
      'utf8'
    )
    if (networkDiagnostics) {
      await writeFile(
        join(resultDir, 'windows-network-diagnostics.json'),
        `${JSON.stringify(networkDiagnostics, null, 2)}\n`,
        'utf8'
      )
    }
    await writeFile(
      join(resultDir, 'model-requests.json'),
      `${JSON.stringify(control.modelRequests, null, 2)}\n`,
      'utf8'
    )
    await writeFile(
      join(resultDir, 'scenario-state.json'),
      `${JSON.stringify(
        {
          phase,
          applicationProcessHistory,
          scenario: control.scenario,
          modelStage: control.modelStage,
          localProtocolStates: Object.fromEntries(
            [...control.localProtocolStates.entries()].map(([protocol, state]) => [
              protocol,
              { stage: state.stage, requestCount: state.requests.length },
            ])
          ),
          desktopScenario: desktopScenario?.diagnostics?.() ?? null,
          cloudModelStage: control.cloudModelStage,
          matrixCase: control.matrixCase ? matrixCaseId(control.matrixCase) : null,
          matrixStage: control.matrixState?.stage ?? null,
          matrixRequestCount: control.matrixState?.requests.length ?? 0,
          matrixExecutionDiagnostics: control.matrixState?.executionDiagnostics ?? null,
          scenarioRequestCounts: Object.fromEntries(
            [...control.scenarioRequests.entries()].map(([name, requests]) => [
              name,
              requests.length,
            ])
          ),
          httpRequests: control.httpRequests,
          commandHistory: control.commandHistory,
          controlTransportHistory: control.controlTransportHistory,
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    await writeFile(
      join(resultDir, 'model-requests.json'),
      `${JSON.stringify(control.modelRequests, null, 2)}\n`,
      'utf8'
    )
    try {
      const [
        snapshot,
        composerDiagnostics,
        composerFocus,
        workbenchDebug,
        conversationDiagnostics,
        localHarnessDiagnostics,
      ] = await Promise.all([
        control.command('snapshot', 'body', { timeoutMs: 5000 }),
        control.command('getComposerDiagnosticsSnapshot', 'body', { timeoutMs: 5000 }),
        control.command('getComposerFocusSnapshot', 'body', { timeoutMs: 5000 }),
        control.command('getWorkbenchDebugSnapshot', 'body', { timeoutMs: 5000 }),
        control.command('getConversationDiagnosticsSnapshot', 'body', { timeoutMs: 5000 }),
        control.command('getLocalHarnessDiagnostics', 'body', { timeoutMs: 5000 }),
      ])
      await Promise.all([
        writeFile(join(resultDir, 'ui-snapshot.json'), `${snapshot}\n`, 'utf8'),
        writeFile(join(resultDir, 'composer-diagnostics.json'), `${composerDiagnostics}\n`, 'utf8'),
        writeFile(join(resultDir, 'composer-focus.json'), `${composerFocus}\n`, 'utf8'),
        writeFile(join(resultDir, 'workbench-debug.json'), `${workbenchDebug}\n`, 'utf8'),
        writeFile(
          join(resultDir, 'local-harness-diagnostics.json'),
          `${localHarnessDiagnostics}\n`,
          'utf8'
        ),
        writeFile(
          join(resultDir, 'conversation-diagnostics.json'),
          `${conversationDiagnostics}\n`,
          'utf8'
        ),
      ])
    } catch {
      // Preserve the original test failure when the WebView can no longer answer diagnostics.
    }
    await writeFile(
      join(resultDir, 'failure.txt'),
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n${JSON.stringify(
        {
          code: error?.code,
          errno: error?.errno,
          syscall: error?.syscall,
          errcode: error?.errcode,
          errstr: error?.errstr,
        }
      )}\n`,
      'utf8'
    )
    try {
      // Observe the failed condition itself: record the measured convergence
      // time or that no change happened within the budget, so slow
      // asynchronous updates are distinguishable from stuck states (#4293).
      // failedAt anchors the measurement to the actual step failure, before
      // the diagnostic captures above have consumed wall-clock time.
      await captureFailureFollowup(control, resultDir, {
        condition: failedWaitCondition(error, control.commandHistory),
        failedAt,
      })
    } catch {
      // The follow-up is best-effort evidence; never mask the original failure.
    }
    throw error
  } finally {
    stopAsyncDiagnostics()
    const teardownFailures = []
    const runTeardownStep = async (label, action) => {
      const startedAt = Date.now()
      console.log('[desktop-e2e-teardown]', { label, status: 'started' })
      try {
        await action()
        console.log('[desktop-e2e-teardown]', {
          label,
          status: 'completed',
          elapsedMs: Date.now() - startedAt,
        })
      } catch (error) {
        teardownFailures.push({ error, label })
        console.error('[desktop-e2e-teardown]', {
          label,
          status: 'failed',
          error,
          elapsedMs: Date.now() - startedAt,
        })
      }
    }
    if (finishResourceBudget) {
      await runTeardownStep('resource budget', finishResourceBudget)
    }
    let applicationStopped = false
    await runTeardownStep('desktop application', async () => {
      const shutdownErrors = []
      const requestQuit = async () => {
        try {
          if (process.platform === 'linux' && !testFailed && processIsAlive(app.pid)) {
            await control.command('quitApp', 'body', { exitProcessId: app.pid })
          }
        } catch (error) {
          shutdownErrors.push(error)
        }
      }
      try {
        await stopDesktopAppProcess(app, { requestQuit })
        applicationStopped = true
      } catch (error) {
        // A live application can keep its pipes open after a failed stop.
        abortProcessOutput(appLogPath, error)
        shutdownErrors.push(error)
      }
      if (shutdownErrors.length > 1) {
        throw new AggregateError(
          shutdownErrors,
          `Desktop graceful quit and process stop failed: ${shutdownErrors.join('; ')}`
        )
      }
      if (shutdownErrors.length) throw shutdownErrors[0]
    })
    await runTeardownStep('native cloud authorization', async () => nativeCloudLogin?.restore())
    // Scenario fixtures can still need the controller, proxies, and backend during cleanup.
    await runTeardownStep('desktop scenario', async () => desktopScenario?.cleanup?.())
    await runTeardownStep('default upgrade Home', async () => {
      if (upgradeHome?.external && teardownFailures.length === 0) {
        await removeResultPath(upgradeHome.homePath)
      }
    })
    await runTeardownStep('desktop controller', async () => {
      try {
        await control.close()
      } catch (error) {
        if (control.fatalError && control.fatalError !== error) {
          throw new AggregateError(
            [control.fatalError, error],
            'Desktop scenario and controller shutdown failed'
          )
        }
        throw error
      }
      // Native teardown must not bypass a model/scenario assertion retained by
      // the controller merely because no renderer command is needed anymore.
      await control.guard(Promise.resolve())
    })
    await runTeardownStep('blocking network proxy', async () => blockingNetworkProxy?.stop())
    await runTeardownStep('cloud history search proxy', async () => cloudHistorySearch?.cleanup())
    await runTeardownStep('cloud environment', async () => cloudEnvironment?.stop())
    await runTeardownStep('process output', async () => {
      if (process.platform === 'win32' && desktopScenario?.usesReleasePackageRuntimeAssets) {
        await closeExitedProcessOutput(appLogPath)
      }
      await flushProcessOutput()
    })
    if (applicationStopped) {
      await runTeardownStep('Codex SQLite home', async () =>
        rm(codexSqliteHome, {
          recursive: true,
          force: true,
          maxRetries: process.platform === 'win32' ? 20 : 0,
          retryDelay: 100,
        })
      )
    } else {
      console.error('[desktop-e2e] Retained Codex SQLite home because application shutdown failed')
    }
    await runTeardownStep('macOS Launch Services registration', async () => {
      if (appBundlePath && process.platform === 'darwin') {
        spawnSync(MACOS_LAUNCH_SERVICES_REGISTER, ['-u', appBundlePath])
      }
    })
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    if (control.fatalError) {
      teardownFailures.push({ error: control.fatalError, label: 'controller fatal error' })
    }
    let cleanupError
    if (teardownFailures.length === 0) {
      try {
        const removed = await compactDesktopE2EResult(resultDir)
        if (removed > 0) {
          console.log(`[desktop-e2e] removed ${removed} transient runtime artifacts`)
        }
      } catch (error) {
        cleanupError = error
      }
      try {
        await clearDesktopE2EResultActive(resultDir)
      } catch (error) {
        cleanupError ??= error
      }
    }
    for (const failure of teardownFailures) {
      console.error(`[desktop-e2e] ${failure.label} teardown failed:`, failure.error)
    }
    if (testFailed) {
      if (teardownFailures.length > 0) {
        try {
          await appendFile(
            join(resultDir, 'failure.txt'),
            `\nTeardown failures:\n${teardownFailures
              .map(failure => `${failure.label}: ${failure.error?.stack ?? failure.error}`)
              .join('\n')}\n`,
            'utf8'
          )
        } catch (error) {
          console.error('[desktop-e2e] Teardown diagnostic append failed:', error)
        }
      }
      if (cleanupError) {
        console.error(`[desktop-e2e] result cleanup failed: ${String(cleanupError)}`)
      }
    } else {
      if (teardownFailures.length > 0) {
        const error = new AggregateError(
          teardownFailures.map(failure => failure.error),
          `Desktop E2E teardown failed: ${teardownFailures
            .map(failure => `${failure.label}: ${failure.error}`)
            .join('; ')}`
        )
        try {
          await writeFile(
            join(resultDir, 'failure.txt'),
            `${error.stack}\n${teardownFailures
              .map(failure => `${failure.label}: ${failure.error?.stack ?? failure.error}`)
              .join('\n')}\n`,
            'utf8'
          )
        } catch (diagnosticError) {
          console.error(
            '[desktop-e2e] Teardown failure diagnostics could not be written:',
            diagnosticError
          )
        }
        throw error
      }
      if (cleanupError) throw cleanupError
    }
  }
}

async function verifyPermissionModes(control, runtime) {
  const trigger = '[data-testid="permission-mode-menu-button"]'
  const getPermissionModeLabel = () =>
    control.command('getAttribute', trigger, { value: 'aria-label' })
  await control.command('waitFor', trigger, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Full access|完整访问/,
    'The default permission mode was not full access'
  )
  await captureVerificationScreenshot(control, 'permission-01-default-full-access.png')

  await control.command('click', trigger)
  await control.command('waitFor', '[data-testid="permission-mode-workspace-write"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'permission-02-mode-menu.png')

  await control.command('click', '[data-testid="permission-mode-workspace-write"]')
  await control.command('waitFor', trigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Workspace|工作区/,
    'Selecting workspace mode did not update the permission mode'
  )
  await captureVerificationScreenshot(control, 'permission-03-workspace-enabled.png')

  await control.command('click', trigger)
  await control.command('waitFor', '[data-testid="permission-mode-full-access"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="permission-mode-full-access"]')
  await control.command('waitFor', '[data-testid="full-access-confirm-overlay"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await control.command('getText', '[data-testid="full-access-confirm-overlay"]'),
    /Enable full access|启用完整访问/,
    'The full-access warning dialog did not explain the requested mode'
  )
  await captureVerificationScreenshot(control, 'permission-04-full-access-confirmation.png')

  await control.command('click', '[data-testid="full-access-confirm-cancel"]')
  await control.command('waitFor', trigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Workspace|工作区/,
    'Cancelling full access changed the permission mode'
  )
  assert.equal(
    JSON.parse(await control.command('snapshot', 'body')).testIds.includes(
      'full-access-confirm-overlay'
    ),
    false,
    'Cancelling full access left the confirmation dialog open'
  )
  await captureVerificationScreenshot(control, 'permission-05-full-access-cancelled.png')

  await control.command('click', trigger)
  await control.command('waitFor', '[data-testid="permission-mode-full-access"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="permission-mode-full-access"]')
  await control.command('waitFor', '[data-testid="full-access-confirm-submit"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="full-access-confirm-submit"]')
  await control.command('waitFor', trigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Full access|完整访问/,
    'Confirming full access did not update the permission mode'
  )
  await captureVerificationScreenshot(control, 'permission-06-full-access-enabled.png')

  await verifyMcpElicitationInFullAccess(control, runtime)

  await control.command('click', trigger)
  await control.command('waitFor', '[data-testid="permission-mode-read-only"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="permission-mode-read-only"]')
  await control.command('waitFor', trigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Read only|只读/,
    'Selecting read-only did not update the permission mode'
  )
  await captureVerificationScreenshot(control, 'permission-09-read-only-enabled.png')

  await control.command('click', trigger)
  await control.command('waitFor', '[data-testid="permission-mode-workspace-write"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="permission-mode-workspace-write"]')
  await control.command('waitFor', trigger, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.match(
    await getPermissionModeLabel(),
    /Workspace|工作区/,
    'Restoring workspace mode did not update the permission mode'
  )
}

async function verifyPermissionModeCheckpoint(control, workspacePath, runtime) {
  await verifyPermissionModes(control, runtime)
  await verifyRiskyCommandApproval(
    control,
    workspacePath,
    async taskId => {
      assert.equal((await runtime.readTask(taskId))?.taskId, taskId)
    },
    { localDesktop: !CLOUD_ONLY }
  )
}

export { main }
