import {
  openProjectConversation,
  submitProjectConversation,
  verifyCompletedProjectConversation,
} from './project-conversation-flow.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { chatGptTimeoutUrl } from './chatgpt-timeout.mjs'
import {
  assertMatrixReports,
  recordMatrixFailure,
  writeMatrixReport,
} from './model-matrix-audit.mjs'
import {
  MATRIX_SKILL_NAME,
  MATRIX_SKILL_CANARY,
  MATRIX_UNUSED_SKILL_CANARY,
  MATRIX_SKILL_DESCRIPTION,
  matrixHiCompletion,
  matrixDeferredPrompt,
  matrixDeferredCompletion,
  matrixSkillPath,
} from './model-progressive-contract.mjs'
import { verifyNativeMcpCloudRouting } from './mcp-app-cloud-routing.mjs'
import { verifyProjectRemovalCompletion } from './project-removal-completion.mjs'
import { verifyRemoteConversationOwnerRejection } from './remote-conversation-owner.mjs'
import { packagedComponentRoots } from './packaged-component-resources.mjs'
import { savedModelAppBinary } from './saved-model-app.mjs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { extractRuntimeArchive } from '../../../scripts/lib/extract-runtime-archive.mjs'
import { windowsStaticCrtEnvironment } from '../../../scripts/lib/windows-native-runtime.mjs'

import {
  closeBottomWorkspacePanel,
  openBottomWorkspaceTerminal,
  prepareCompletedTurnScreenshot,
  waitForSnapshot,
} from './conversation-layout.mjs'

import {
  activeTranscriptSelector,
  assertConversationTextOccurrences,
  assertConversationTextOrder,
  sendPrompt,
  verifyBackgroundTaskPlanRestoration,
  verifyQueuedFollowUpNavigation,
  verifyUserMessageNavigation,
  sendPromptWithButton,
  verifyMultimodalVision,
  verifyVisionSidecar,
} from './conversation-navigation.mjs'

import { waitForScenarioRequestCount } from './memory-tool-flows.mjs'

import { verifyActiveGoalIdleUnreadLifecycle, verifyBusyTurnGoalHandoff } from './goal-flows.mjs'

import { verifyAnthropicEmptyResponseRecovery } from './resilience-flows.mjs'

import {
  matrixArtifact,
  matrixArtifactContent,
  matrixCaseId,
  matrixTextCompletion,
  matrixTextPrompt,
  matrixToolCompletion,
  matrixToolPrompt,
} from './response-protocol.mjs'

import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_ARTIFACT_CONTENT,
  CLOUD_ARTIFACT_NAME,
  CLOUD_COMPLETION_TEXT,
  CLOUD_DEVICE_ID,
  REMOTE_DOCKER_DEVICE_ID,
  CLOUD_MULTIMODAL_VISION_CASE,
  CLOUD_FOLLOW_UP_COMPLETION_TEXT,
  CLOUD_FOLLOW_UP_PROMPT,
  CLOUD_TASK_PROMPT,
  CLOUD_VISION_SIDECAR_CASE,
  COMPOSER_READY_STABILITY_MS,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  LOCAL_CONNECTED_MODEL_PROTOCOL_MATRIX_CASES,
  LOCAL_CUSTOM_MODEL_PROTOCOL_MATRIX_CASES,
  MACOS_LAUNCH_SERVICES_REGISTER,
  MEMORY_ONLY,
  MODEL_API_KEY,
  MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
  MODEL_PROTOCOL_MATRIX_TOTAL,
  MODEL_PROVIDER_ID,
  RETRY_CODEX_ERROR_TEXT,
  RETRY_COMPLETION_TEXT,
  RETRY_PROMPT,
  RUNS_PLUGIN_E2E,
  SELECTED_DESKTOP_SEGMENT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  chmod,
  commandOutput,
  confirmLocalProjectName,
  copyFile,
  createSingleRootLocalProject,
  dirname,
  isExecutable,
  join,
  mkdir,
  mcpElicitationServerPath,
  UNANSWERED_MCP_APPROVAL_SERVER,
  randomUUID,
  readFile,
  rename,
  repoDir,
  resolve,
  resolveExecutable,
  resultDir,
  rm,
  runChecked,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  toolDetailsMcpServerPath,
  waitForLogPattern,
  weworkDir,
  withTimeout,
  writeFile,
} from './shared.mjs'

const BUILTIN_CODEX_PROVIDER_IDS = new Set(['openai', 'amazon-bedrock', 'ollama', 'lmstudio'])

import { verifyCompletedTurnFork } from './task-state-flows.mjs'
import { remoteDeviceE2EExtension } from '../remote-device-extension.mjs'
import {
  verifyRemoteTerminalRemainsResponsiveAfterOutputBurst,
  verifyTerminalWireCompatibility,
} from './terminal-compatibility-flows.mjs'

import {
  captureVerificationScreenshot,
  waitForControlValue,
  waitForFolderPathReady,
  waitForFolderPickerInitialized,
  waitForWorkbenchDebugState,
  waitForWorkbenchTask,
} from './workspace-flows.mjs'

import {
  verifyLocalAndCloudProjectIdentity,
  verifySamePathCloudProjectTask,
  waitForSingleProjectByTitle,
} from './project-identity-flows.mjs'

const REMOTE_TERMINAL_SIZE_MARKER = 'WEWORK_DESKTOP_E2E_REMOTE_TERMINAL_SIZE'
const REMOTE_TERMINAL_SELECTOR = '[data-testid="remote-terminal"]'

async function verifyRemoteTerminalUsesPanelWidth(control) {
  await control.command('waitFor', `${REMOTE_TERMINAL_SELECTOR} .xterm-screen`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  const startedAt = Date.now()
  let lastReportedSize = 'none'
  let terminalText = ''
  while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
    await control.command('terminalInput', REMOTE_TERMINAL_SELECTOR, {
      value: `stty size | sed 's/^/${REMOTE_TERMINAL_SIZE_MARKER}=/'\r`,
    })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200))
    terminalText = await control.command('getTerminalText', REMOTE_TERMINAL_SELECTOR)
    const sizes = Array.from(
      terminalText.matchAll(/WEWORK_DESKTOP_E2E_REMOTE_TERMINAL_SIZE=(\d+)\s+(\d+)/gu)
    )
    const size = sizes.at(-1)
    if (size) {
      lastReportedSize = size[0]
      if (Number(size[2]) > 80) return
    }
  }
  throw new Error(
    `The remote PTY did not reach the fitted panel width; last size: ${lastReportedSize}; terminal: ${terminalText.slice(-2000)}`
  )
}

async function closeRemoteTerminal(control) {
  await control.command('click', '[data-testid="close-bottom-workspace-tab-button"]')
  await waitForSnapshot(
    control,
    value =>
      !value.testIds.includes('workspace-tool-launcher') &&
      !value.testIds.includes('workspace-terminal-window'),
    'The cloud task terminal and bottom panel did not close cleanly',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
}

async function verifyCloudTerminalCompatibility(control, cloudEnvironment) {
  for (const requestedVersion of [undefined, 1, 2]) {
    await verifyTerminalWireCompatibility(cloudEnvironment, {
      requestedVersion,
      expectedVersion: requestedVersion ?? 1,
      name: `wire-request-${requestedVersion ?? 'absent'}`,
      forceRevocation: requestedVersion === 2,
    })
  }
  try {
    await cloudEnvironment.restartBackendWithTerminalProtocolV2(false)
    await verifyTerminalWireCompatibility(cloudEnvironment, {
      requestedVersion: 2,
      expectedVersion: 1,
      name: 'wire-v2-disabled',
    })
    await openBottomWorkspaceTerminal(control, 'The cloud task with terminal v2 disabled')
    await verifyRemoteTerminalUsesPanelWidth(control)
    await verifyRemoteTerminalRemainsResponsiveAfterOutputBurst(control, 'renderer-v1')
    await captureVerificationScreenshot(control, 'cloud-04c-legacy-terminal-rendered.png')
    await closeRemoteTerminal(control)
  } finally {
    await cloudEnvironment.restartBackendWithTerminalProtocolV2(true)
  }
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
}

async function waitForWorkbenchDeviceStatus(control, deviceId, expectedStatus, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
    const device = snapshot.workbench?.devices?.find(item => item.device_id === deviceId)
    if (device?.status === expectedStatus) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

async function waitForProjectTitleToRemainAbsent(control, projectTitle, message) {
  const startedAt = Date.now()
  let absentSince = null
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const projectIds = snapshot.testIds
      .filter(testId => testId.startsWith('project-menu-'))
      .map(testId => testId.slice('project-menu-'.length))
    const titles = await Promise.all(
      projectIds.map(projectId =>
        control.command('getText', `[data-testid="project-title-${projectId}"]`)
      )
    )
    if (titles.some(title => title.trim() === projectTitle)) {
      absentSince = null
    } else {
      absentSince ??= Date.now()
      if (Date.now() - absentSince >= COMPOSER_READY_STABILITY_MS * 4) return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(message)
}

async function verifyOfflineRemoteProjectRemoval({
  control,
  cloudEnvironment,
  preservedProjectTitle,
  preservedProjectId,
  restartDesktopApp,
}) {
  const projectTitle = 'offline-removal-workspace'
  const workspacePath = join(resultDir, 'remote-docker-executor-home', 'offline-removal-workspace')
  await mkdir(workspacePath, { recursive: true })
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="standalone-remote-device-select"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: REMOTE_DOCKER_DEVICE_ID,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-existing"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    join(resultDir, 'remote-docker-executor-home'),
    'The offline-removal picker did not load the remote Docker executor home'
  )
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForFolderPathReady(control, workspacePath)
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  await waitForSingleProjectByTitle(
    control,
    projectTitle,
    'The real remote Docker project was not created for offline removal',
    WORKBENCH_READY_TIMEOUT_MS
  )

  await cloudEnvironment.stopRemoteDockerExecutorAndWaitOffline()
  await waitForWorkbenchDeviceStatus(
    control,
    REMOTE_DOCKER_DEVICE_ID,
    'offline',
    'Wework did not render the remote Docker device as offline'
  )
  await captureVerificationScreenshot(control, 'cloud-03a-offline-project-visible.png')
  const { projectId: offlineProjectId } = await waitForSingleProjectByTitle(
    control,
    projectTitle,
    'The offline remote Docker project changed identity without remaining visible',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('click', `[data-testid="project-menu-${offlineProjectId}"]`)
  await control.command('click', `[data-testid="remove-project-${offlineProjectId}"]`)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="remove-project-dialog-${offlineProjectId}-confirm-button"]`
  )
  await waitForProjectTitleToRemainAbsent(
    control,
    projectTitle,
    'The offline remote project remained visible after local removal'
  )
  await captureVerificationScreenshot(control, 'cloud-03b-offline-project-removed.png')

  await restartDesktopApp()
  const restoredProject = await waitForSingleProjectByTitle(
    control,
    preservedProjectTitle,
    'The restarted Wework app did not restore the existing cloud project',
    WORKBENCH_READY_TIMEOUT_MS
  )
  assert.equal(
    restoredProject.projectId,
    preservedProjectId,
    'The remote project changed UI identity when its local sidebar reference was restored'
  )
  await control.command(
    'waitFor',
    `[data-testid="project-remote-folder-icon-${preservedProjectId}"]`
  )
  await waitForWorkbenchDeviceStatus(
    control,
    REMOTE_DOCKER_DEVICE_ID,
    'offline',
    'The restarted Wework app did not restore the offline device state'
  )
  await waitForProjectTitleToRemainAbsent(
    control,
    projectTitle,
    'Restarting Wework restored the locally removed offline project'
  )
  await captureVerificationScreenshot(control, 'cloud-03c-offline-project-absent-restart.png')
  await control.command('dispatchLocalModelSettingsChanged', '')
}

async function writeCodexConfig(
  codexHome,
  modelServerUrl,
  scenarioConfigToml = '',
  upstreamApiFormat = 'openai-responses',
  providerConfigToml = '',
  providerAuthToml = 'env_key = "WEWORK_E2E_MODEL_API_KEY"',
  modelProviderId = MODEL_PROVIDER_ID,
  modelId = DEFAULT_MODEL_ID
) {
  await mkdir(codexHome, { recursive: true })
  const configPath = join(codexHome, 'config.toml')
  const temporaryConfigPath = join(codexHome, `config.toml.${randomUUID()}.tmp`)
  const customProviderConfig = BUILTIN_CODEX_PROVIDER_IDS.has(modelProviderId)
    ? ''
    : `\n[model_providers.${modelProviderId}]\nname = "Wework Desktop E2E"\nbase_url = "${modelServerUrl}/v1"\n${providerAuthToml}\nwire_api = "responses"\nupstream_api_format = "${upstreamApiFormat}"\n${providerConfigToml}`
  const chatGptConfig = /^chatgpt_base_url\s*=/m.test(scenarioConfigToml)
    ? ''
    : `chatgpt_base_url = ${JSON.stringify(chatGptTimeoutUrl(modelServerUrl))}\n`
  await writeFile(
    temporaryConfigPath,
    `model_provider = "${modelProviderId}"\nmodel = "${modelId}"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n${chatGptConfig}${scenarioConfigToml}${customProviderConfig}`,
    'utf8'
  )
  await rename(temporaryConfigPath, configPath)
}

function toolDetailsMcpConfigToml(nodeApprovalMode = 'approve') {
  const command = JSON.stringify(process.execPath)
  const server = JSON.stringify(toolDetailsMcpServerPath)
  return [
    '[mcp_servers.node_repl]',
    `command = ${command}`,
    `args = [${server}, "node_repl"]`,
    'env = { ELECTRON_RUN_AS_NODE = "1" }',
    `default_tools_approval_mode = "${nodeApprovalMode}"`,
    '',
    '[mcp_servers."github__issues"]',
    `command = ${command}`,
    `args = [${server}, "github__issues"]`,
    'env = { ELECTRON_RUN_AS_NODE = "1" }',
    'default_tools_approval_mode = "approve"',
    '',
  ].join('\n')
}

function mcpElicitationConfigToml(evidencePath) {
  const command = JSON.stringify(process.execPath)
  const server = JSON.stringify(mcpElicitationServerPath)
  const evidence = JSON.stringify(evidencePath)
  return [
    '[mcp_servers.wegent_sites_interactions]',
    `command = ${command}`,
    `args = [${server}, ${evidence}]`,
    'env = { ELECTRON_RUN_AS_NODE = "1" }',
    // Keep the real tool alive beyond the production ten-minute URL deadline.
    'tool_timeout_sec = 1200',
    'default_tools_approval_mode = "prompt"',
    '',
    `[mcp_servers.${UNANSWERED_MCP_APPROVAL_SERVER}]`,
    `command = ${command}`,
    `args = [${server}, ${JSON.stringify(evidencePath + '.approval')}, "--verify-unanswered-approval"]`,
    'env = { ELECTRON_RUN_AS_NODE = "1" }',
    'default_tools_approval_mode = "prompt"',
    '',
  ].join('\n')
}

async function setMatrixUpstreamProtocol(codexHome, protocol) {
  assert.ok(
    ['responses', 'chat', 'anthropic'].includes(protocol),
    'Unknown matrix protocol: ' + protocol
  )
  const configPath = join(codexHome, 'config.toml')
  const config = await readFile(configPath, 'utf8')
  const pattern = /^upstream_api_format\s*=.*$/gm
  assert.equal(
    [...config.matchAll(pattern)].length,
    1,
    'The matrix requires exactly one upstream format setting'
  )
  const next = config.replace(
    pattern,
    'upstream_api_format = ' + JSON.stringify(codexUpstreamApiFormat(protocol))
  )
  const temporaryPath = configPath + '.' + randomUUID() + '.tmp'
  await writeFile(temporaryPath, next)
  await rename(temporaryPath, configPath)
}

function codexUpstreamApiFormat(protocol) {
  return protocol === 'responses'
    ? 'openai-responses'
    : protocol === 'chat'
      ? 'openai-chat-completions'
      : 'anthropic-messages'
}

async function buildExecutor() {
  const configured = process.env.WEWORK_E2E_EXECUTOR_BIN
  if (configured)
    return resolveExecutable(configured, 'wegent-executor', 'Configured Wework executor')

  const targetDir = process.env.WEWORK_E2E_EXECUTOR_TARGET_DIR?.trim()
    ? resolve(repoDir, process.env.WEWORK_E2E_EXECUTOR_TARGET_DIR.trim())
    : join(repoDir, 'executor', 'target', 'desktop-e2e')
  await runChecked('cargo', ['build', '--locked', '--bin', 'wegent-executor'], {
    cwd: join(repoDir, 'executor'),
    env: windowsStaticCrtEnvironment(
      { ...process.env, CARGO_TARGET_DIR: targetDir },
      process.platform === 'win32' ? hostCodexTarget() : undefined
    ),
  })
  const binaryName = process.platform === 'win32' ? 'wegent-executor.exe' : 'wegent-executor'
  const binaryPath = join(targetDir, 'debug', binaryName)
  assert.equal(await isExecutable(binaryPath), true, `Executor build did not produce ${binaryPath}`)
  const stagedBinaryPath = join(resultDir, binaryName)
  await copyFile(binaryPath, stagedBinaryPath)
  await chmod(stagedBinaryPath, 0o755)
  return stagedBinaryPath
}

function hostCodexTarget() {
  const targetByPlatformAndArch = {
    'darwin:arm64': 'aarch64-apple-darwin',
    'darwin:x64': 'x86_64-apple-darwin',
    'linux:arm64': 'aarch64-unknown-linux-gnu',
    'linux:x64': 'x86_64-unknown-linux-gnu',
    'win32:x64': 'x86_64-pc-windows-msvc',
  }
  const target = targetByPlatformAndArch[`${process.platform}:${process.arch}`]
  assert.ok(target, `Unsupported Codex E2E host: ${process.platform}/${process.arch}`)
  return target
}

async function resolveDesktopCodexBinary(environment = process.env) {
  const configured = environment.WEWORK_E2E_CODEX_BIN
  if (configured) {
    return resolveExecutable(configured, 'codex', 'Configured Wework E2E Codex')
  }

  const target = hostCodexTarget()
  // The desktop wire client must stay runnable without workspace tooling, so prepare the binary with
  // the interpreter that already runs this check instead of a `pnpm` launcher, which Windows cannot
  // spawn without a command interpreter.
  await runChecked(
    process.execPath,
    [join(weworkDir, 'scripts', 'prepare-codex-binary.mjs'), '--target', target],
    {
      cwd: weworkDir,
    }
  )
  const lock = JSON.parse(await readFile(join(weworkDir, 'codex-binaries.lock.json'), 'utf8'))
  const entry = lock.targets?.[target]
  const binaryRelativePath = entry?.binaryPath
  assert.equal(typeof binaryRelativePath, 'string', `Codex lock is missing target ${target}`)
  assert.equal(typeof entry.version, 'string', `Codex lock is missing the version for ${target}`)
  assert.equal(typeof entry.integrity, 'string', `Codex lock is missing integrity for ${target}`)
  const integrityKey = createHash('sha256').update(entry.integrity).digest('hex').slice(0, 16)
  const tarballName = `codex-${entry.version}-${target}-${integrityKey}`
  return resolveExecutable(
    join(codexCacheRoot(), 'extracted', tarballName, binaryRelativePath),
    'codex',
    'Repository Codex'
  )
}

function codexCacheRoot() {
  if (process.env.WEGENT_CODEX_CACHE_DIR?.trim()) {
    return resolve(process.env.WEGENT_CODEX_CACHE_DIR.trim())
  }
  if (process.platform === 'darwin') {
    return join(process.env.HOME || tmpdir(), 'Library', 'Caches', 'wegent', 'codex')
  }
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || process.env.USERPROFILE || tmpdir(), 'wegent', 'codex')
  }
  return join(
    process.env.XDG_CACHE_HOME || join(process.env.HOME || tmpdir(), '.cache'),
    'wegent',
    'codex'
  )
}

async function prepareHarnessRuntimeRoots(appBinary, destinationRoot = resultDir) {
  const packagedResourcesRoot = join(
    dirname(appBinary),
    ...(process.platform === 'darwin' ? ['..', 'Resources'] : ['resources'])
  )
  const packagedResources = join(packagedResourcesRoot, 'harness-runtime')
  const catalogPath = join(packagedResources, 'runtimes.json')
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
  const runtimeRoot = join(destinationRoot, 'harness-runtime')
  await rm(runtimeRoot, { recursive: true, force: true })
  await mkdir(runtimeRoot, { recursive: true })
  const runtimes = new Map(catalog.runtimes.map(runtime => [runtime.sourceFingerprint, runtime]))
  for (const runtime of runtimes.values()) {
    const archivePath = join(packagedResources, runtime.assetName)
    const extracted = join(runtimeRoot, runtime.sourceFingerprint)
    await mkdir(extracted, { recursive: true })
    // Keep native Windows paths out of tar arguments; stream the archive via stdin.
    await extractRuntimeArchive(archivePath, extracted)
    const dshEntry = join(extracted, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    await readFile(dshEntry)
  }

  const components = JSON.parse(
    await readFile(join(packagedResourcesRoot, 'components.json'), 'utf8')
  )
  const componentRoots = await packagedComponentRoots({
    appBinary,
    resourcesRoot: packagedResourcesRoot,
    components: components.components,
    resultDir: destinationRoot,
  })
  return {
    corePluginsRoot: componentRoots.weworkCorePlugins,
    harnessRuntimeRoot: runtimeRoot,
  }
}

async function cloneMacElectronApp(binaryPath, appIdentifier, codexBinary) {
  if (process.platform !== 'darwin') {
    return { binaryPath, appBundlePath: null, codexBinaryPath: codexBinary }
  }

  const sourceBundlePath = resolve(binaryPath, '..', '..', '..')
  const appBundlePath = join(resultDir, `WeWork-Electron-E2E-${process.pid}.app`)
  const binaryName = binaryPath.split('/').at(-1)
  assert.ok(binaryName, `Unable to determine the Electron executable name from ${binaryPath}`)
  await rm(appBundlePath, { recursive: true, force: true })
  await runChecked('/bin/cp', ['-cR', sourceBundlePath, appBundlePath])
  if (process.env.WEWORK_E2E_REQUIRE_RELEASE_PACKAGE !== '1') {
    await runChecked('/usr/libexec/PlistBuddy', [
      '-c',
      `Set :CFBundleIdentifier ${appIdentifier}`,
      join(appBundlePath, 'Contents', 'Info.plist'),
    ])
    await runChecked('codesign', ['--force', '--deep', '--sign', '-', appBundlePath])
  } else {
    // Complete native first-launch assessment before the inspector startup budget.
    const startedAt = Date.now()
    await runChecked('/usr/sbin/spctl', [
      '--assess',
      '--type',
      'execute',
      '--verbose=4',
      appBundlePath,
    ])
    console.log(
      `[desktop-e2e] Signed application security assessment completed: elapsedMs=${Date.now() - startedAt}`
    )
  }
  commandOutput(MACOS_LAUNCH_SERVICES_REGISTER, ['-f', appBundlePath])
  return {
    binaryPath: join(appBundlePath, 'Contents', 'MacOS', binaryName),
    appBundlePath,
    codexBinaryPath: codexBinary,
  }
}

async function buildDesktopApp(appIdentifier, codexBinary, useSavedModel = false) {
  const configured = process.env.WEWORK_E2E_APP_BIN
  assert.ok(
    configured,
    'Electron desktop E2E requires WEWORK_E2E_APP_BIN from pnpm ai:verify:electron:build'
  )
  const binaryPath = await resolveExecutable(configured, 'app', 'Configured Wework Electron app')
  if (useSavedModel) {
    return {
      binaryPath: await savedModelAppBinary(binaryPath),
      appBundlePath: null,
      codexBinaryPath: codexBinary,
    }
  }
  return cloneMacElectronApp(binaryPath, appIdentifier, codexBinary)
}

async function verifyConnectedModelsOnLocalExecution({
  control,
  cloudEnvironment,
  setCodexUpstreamProtocol,
  workspacePath,
  collectFailures = false,
}) {
  const composerSelector = ACTIVE_COMPOSER_SELECTOR
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-local-option"]')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForFolderPickerInitialized(control)
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForFolderPathReady(control, workspacePath)
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]', {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await confirmLocalProjectName(control, 'workspace')
  await control.command('waitFor', composerSelector, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  const projectSnapshot = await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.some(testId => testId.startsWith('project-menu-')),
    'The local matrix project was not shown in the sidebar'
  )
  const projectMenuTestId = projectSnapshot.testIds.find(testId =>
    testId.startsWith('project-menu-')
  )
  assert.ok(projectMenuTestId, 'The local matrix project did not expose its project menu')
  const projectId = projectMenuTestId.slice('project-menu-'.length)
  const newConversationSelector = `[data-testid="project-row-${projectId}"] [data-testid="project-new-conversation-button"]`

  await verifyModelProtocolMatrix({
    cases: LOCAL_CONNECTED_MODEL_PROTOCOL_MATRIX_CASES,
    composerSelector,
    control,
    newConversationSelector,
    screenshotPrefix: 'local-connected-matrix',
    setCodexUpstreamProtocol,
    startIndex: LOCAL_CUSTOM_MODEL_PROTOCOL_MATRIX_CASES.length,
    workspacePath,
    collectFailures,
  })

  const currentProjectSnapshot = await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.some(testId => testId.startsWith('project-menu-')),
    'The local matrix project was not shown before removal'
  )
  const currentProjectMenuTestId = currentProjectSnapshot.testIds.find(testId =>
    testId.startsWith('project-menu-')
  )
  assert.ok(currentProjectMenuTestId, 'The local matrix project did not expose its project menu')
  const currentProjectId = currentProjectMenuTestId.slice('project-menu-'.length)
  await control.command('click', `[data-testid="${currentProjectMenuTestId}"]`)
  await control.command('click', `[data-testid="remove-project-${currentProjectId}"]`)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="remove-project-dialog-${currentProjectId}-confirm-button"]`
  )
  await cloudEnvironment.waitForWorkspaceRemoved(workspacePath)
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.some(testId => testId.startsWith('project-menu-')),
    'The local matrix project remained visible after removal'
  )
}

async function verifyCloudVisionFlows(control, composerSelector) {
  const projectRowSelector = '[data-testid^="project-row-"]'
  await verifyVisionSidecar({
    composerSelector,
    control,
    modelCase: CLOUD_VISION_SIDECAR_CASE,
    projectRowSelector,
  })
  await verifyMultimodalVision({
    composerSelector,
    control,
    modelCase: CLOUD_MULTIMODAL_VISION_CASE,
    projectRowSelector,
  })
}

export async function verifyRemoteDockerCommandFlow(
  control,
  cloudEnvironment,
  {
    interactiveSessions = null,
    projectEntry = SELECTED_DESKTOP_SEGMENT === 'remote-device-onboarding',
  } = {}
) {
  await control.command('navigate', 'body', { value: '/settings/connections?addDevice=1' })
  await control.command('waitFor', '[data-testid="add-cloud-device-dialog"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const setupSnapshot = JSON.parse(
    await control.command('snapshot', '[data-testid="add-cloud-device-dialog"]')
  )
  assert.equal(
    setupSnapshot.testIds.includes('remote-docker-public-url-input'),
    false,
    'The remote Docker setup still exposed a manual IDE URL input'
  )
  assert.equal(
    setupSnapshot.testIds.includes('add-device-panel'),
    true,
    'Connections did not render the shared device panel'
  )
  assert.equal(
    setupSnapshot.testIds.includes('remote-docker-command'),
    false,
    'Opening device setup generated a command before the user requested one'
  )
  if (projectEntry) {
    await control.command('clickWhenEnabled', '[data-testid="add-remote-docker-button"]')
    await control.command('waitFor', '[data-testid="remote-docker-command"]', {
      text: remoteDeviceE2EExtension.commandMarker,
    })
    const settingsCommand = JSON.parse(
      await control.command('snapshot', '[data-testid="remote-docker-command"]')
    )
    remoteDeviceE2EExtension.assertCommand({
      assert,
      command: settingsCommand.text,
      backendUrl: cloudEnvironment.backendUrl,
      socketUrl: cloudEnvironment.socketUrl,
    })
    await control.command('clickWhenEnabled', '[data-testid="copy-remote-docker-command"]')
    await control.command('waitFor', '[data-testid="copy-remote-docker-command"]', {
      text: '已复制',
    })
    assert.equal(
      await control.command('getClipboardText', ''),
      settingsCommand.text,
      'Connections did not copy its complete Docker command'
    )
    await control.command('clickWhenEnabled', '[data-testid="add-cloud-device-cancel"]')
    await control.command('navigate', 'body', { value: '/' })
    await control.command('clickWhenEnabled', '[data-testid="projects-create-button"]')
    await control.command('clickWhenEnabled', '[data-testid="project-create-remote-option"]')
    await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]')
    await control.command('select', '[data-testid="standalone-remote-device-select"]', {
      value: REMOTE_DOCKER_DEVICE_ID,
    })
    await control.command('clickWhenEnabled', '[data-testid="remote-project-source-git"]')
    const existingHome = join(resultDir, 'remote-docker-executor-home')
    await waitForControlValue(
      control,
      '[data-testid="remote-project-git-parent-input"]',
      existingHome,
      'The Git form did not load the original device home'
    )
    await control.command('fill', '[data-testid="remote-project-git-parent-input"]', {
      value: join(existingHome, 'projects'),
    })
    await control.command('clickWhenEnabled', '[data-testid="remote-project-add-device"]')
    await control.command('waitFor', '[data-testid="standalone-folder-no-device"]')
    const projectSetup = JSON.parse(
      await control.command('snapshot', '[data-testid="standalone-folder-project-dialog"]')
    )
    assert.ok(
      projectSetup.testIds.includes('add-device-panel'),
      'Remote projects did not render the shared device panel'
    )
    assert.ok(
      projectSetup.testIds.includes('add-cloud-device-confirm'),
      'Remote projects omitted managed cloud creation'
    )
    assert.ok(
      projectSetup.testIds.includes('add-remote-docker-button'),
      'Remote projects omitted Docker command generation'
    )
    assert.equal(
      projectSetup.testIds.includes('remote-docker-command'),
      false,
      'Remote projects generated a command automatically'
    )
    assert.doesNotMatch(
      projectSetup.text,
      /宿主机启动|local_executor_install\.sh/,
      'Remote projects still exposed the obsolete host installer'
    )
  }
  await control.command('clickWhenEnabled', '[data-testid="add-remote-docker-button"]')
  await control.command('waitFor', '[data-testid="remote-docker-command"]', {
    text: remoteDeviceE2EExtension.commandMarker,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  const commandSnapshot = JSON.parse(
    await control.command('snapshot', '[data-testid="remote-docker-command"]')
  )
  remoteDeviceE2EExtension.assertCommand({
    assert,
    command: commandSnapshot.text,
    backendUrl: cloudEnvironment.backendUrl,
    socketUrl: cloudEnvironment.socketUrl,
  })
  let runnableCommandSnapshot = commandSnapshot
  if (remoteDeviceE2EExtension.supportsStatusRecovery) {
    await control.command('waitFor', '[data-testid="remote-docker-connection-status"]', {
      text: '连接失败',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('clickWhenEnabled', '[data-testid="add-remote-docker-button"]')
    await control.command('waitFor', '[data-testid="remote-docker-command"]', {
      text: remoteDeviceE2EExtension.commandMarker,
    })
    runnableCommandSnapshot = await waitForSnapshot(
      control,
      snapshot =>
        snapshot.text.includes(remoteDeviceE2EExtension.commandMarker) &&
        snapshot.text !== commandSnapshot.text,
      'Regenerating the remote Docker command did not replace the failed command',
      WORKBENCH_READY_TIMEOUT_MS,
      '[data-testid="remote-docker-command"]'
    )
  }
  await control.command('click', '[data-testid="copy-remote-docker-command"]')
  await control.command('waitFor', '[data-testid="copy-remote-docker-command"]', {
    text: '已复制',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  assert.equal(
    await control.command('getClipboardText', ''),
    runnableCommandSnapshot.text,
    'The remote Docker command was not copied into the desktop E2E clipboard'
  )
  await captureVerificationScreenshot(control, 'cloud-00-remote-docker-command.png')
  const generatedDeviceId = runnableCommandSnapshot.text.match(/DEVICE_ID=([^\s\\]+)/)?.[1]
  const generatedDeviceName = runnableCommandSnapshot.text.match(/DEVICE_NAME=([^\s\\]+)/)?.[1]
  const generatedAuthToken = runnableCommandSnapshot.text.match(/WEGENT_AUTH_TOKEN=([^\s\\]+)/)?.[1]
  assert.ok(generatedDeviceId, 'The generated command did not include a device ID')
  assert.ok(generatedDeviceName, 'The generated command did not include a device name')
  assert.ok(
    generatedAuthToken?.startsWith('wg-'),
    'The generated device must use a personal API key'
  )
  const ownerId = projectEntry
    ? await verifyRemoteDeviceOwnerIdentity(cloudEnvironment, generatedAuthToken)
    : undefined
  const generatedDevice = await cloudEnvironment.startGeneratedRemoteDevice({
    deviceId: generatedDeviceId,
    deviceName: generatedDeviceName,
    authToken: generatedAuthToken,
    interactiveSessions,
  })
  const connectedDevice = await cloudEnvironment.device(generatedDeviceId)
  assert.equal(
    connectedDevice?.status,
    'online',
    'The generated remote Executor did not register as online'
  )
  assert.ok(
    connectedDevice?.runtime_instance_id,
    'The generated remote Executor did not expose a Runtime identity'
  )
  if (projectEntry) {
    await waitForControlValue(
      control,
      '[data-testid="remote-project-git-parent-input"]',
      generatedDevice.home,
      'The Git form kept the previous device directory after onboarding'
    )
    await control.command('clickWhenEnabled', '[data-testid="remote-project-source-back"]')
    await control.command('waitFor', '[data-testid="remote-project-source-existing"]')
    assert.equal(
      await control.command('getValue', '[data-testid="standalone-remote-device-select"]'),
      generatedDeviceId,
      'The project flow did not select its generated device'
    )
    const readySnapshot = JSON.parse(
      await control.command('snapshot', '[data-testid="standalone-folder-project-dialog"]')
    )
    assert.equal(
      readySnapshot.testIds.includes('add-device-panel'),
      false,
      'Device setup did not advance to project creation'
    )
    const deviceSelector = '[data-testid="standalone-remote-device-select"]'
    const showDevices = () =>
      control.command('setExpanded', deviceSelector, { value: 'true', visible: true })
    await showDevices()
    const existingOption = `[data-testid="standalone-remote-device-option-${REMOTE_DOCKER_DEVICE_ID}"]`
    await control.command('waitFor', existingOption, { visible: true, enabled: true })
    await cloudEnvironment.stopRemoteDockerExecutorAndWaitOffline()
    await waitForWorkbenchDeviceStatus(
      control,
      REMOTE_DOCKER_DEVICE_ID,
      'offline',
      'The workbench catalog did not publish the disconnected remote device'
    )
    await showDevices()
    await control.command('waitFor', `${existingOption}[aria-disabled="true"]`, { visible: true })
    assert.equal(
      await control.command('getValue', '[data-testid="standalone-remote-device-select"]'),
      generatedDeviceId,
      'Refreshing the catalog changed the selected online device'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="close-standalone-folder-project-dialog"]'
    )
    await control.command('navigate', 'body', { value: '/settings/connections' })
  }
  await waitForSnapshot(
    control,
    snapshot =>
      !snapshot.testIds.includes('add-cloud-device-dialog') &&
      snapshot.testIds.includes(`connection-device-${generatedDeviceId}`),
    'The generated remote device did not close the dialog and refresh the device list'
  )
  await control.command(
    'waitFor',
    `[data-testid="connection-device-${generatedDeviceId}"] [data-testid="connection-device-status"]`,
    {
      text: '在线',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  if (interactiveSessions?.codeServer !== false) {
    const ideSelector = `[data-testid="connection-code-server-button-${generatedDeviceId}"]`
    const backendLogOffset = (await readFile(cloudEnvironment.backendApiLogPath, 'utf8')).length
    await control.command('clickWhenEnabled', ideSelector)
    await waitForLogPattern(
      cloudEnvironment.backendApiLogPath,
      new RegExp(`/api/devices/${generatedDeviceId}/code-server`),
      {
        fromOffset: backendLogOffset,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      }
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `[data-testid="connection-ide-confirm-${generatedDeviceId}"]`
        )
      ),
      0,
      'The device IDE action still required a second confirmation'
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `[data-testid="connection-session-error-${generatedDeviceId}"]`
        )
      ),
      0,
      'The device IDE action failed while opening the system browser'
    )
  }
  await captureVerificationScreenshot(control, 'cloud-00-generated-remote-device-online.png')
  await control.command('navigate', 'body', { value: '/' })
  return { deviceId: generatedDeviceId, ...generatedDevice, ownerId }
}

async function verifyRemoteDeviceOwnerIdentity(cloudEnvironment, deviceKey) {
  const { backendUrl, authToken } = cloudEnvironment
  const request = (path, token) =>
    fetch(`${backendUrl}/api${path}`, { headers: { Authorization: `Bearer ${token}` } })
  const invalidDeviceKey = 'wg-invalid-e2e-device-key'
  const [session, owner, invalidOwner, legacyOwner, invalidLegacyOwner] = await Promise.all([
    request('/users/me', authToken),
    request('/devices/runtime-owner', deviceKey),
    request('/devices/runtime-owner', invalidDeviceKey),
    request('/users/me', deviceKey),
    request('/users/me', invalidDeviceKey),
  ])
  assert.equal(session.status, 200)
  assert.equal(owner.status, 200)
  const { id: ownerId, user_name: ownerName } = await session.json()
  assert.ok(Number.isSafeInteger(ownerId) && ownerId > 0)
  assert.ok(typeof ownerName === 'string' && ownerName.trim())
  assert.deepEqual(await owner.json(), { id: ownerId, user_name: ownerName })
  assert.equal(invalidOwner.status, 401)
  assert.equal(legacyOwner.status, 200)
  assert.deepEqual(await legacyOwner.json(), { id: ownerId, user_name: ownerName })
  assert.equal(invalidLegacyOwner.status, 401)
  return ownerId
}

async function assertDisabledControl(control, selector, message) {
  await control.command('waitFor', selector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.notEqual(
    await control.command('getAttribute', selector, { value: 'disabled' }),
    null,
    message
  )
}

const REMOTE_DEVICE_MODEL = 'remote-device-e2e-model'

export async function prepareRemoteDeviceConversationModel(userDataDir, modelServerUrl) {
  const directory = join(userDataDir, 'model-connections')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'model.yml'),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: REMOTE_DEVICE_MODEL,
          name: REMOTE_DEVICE_MODEL,
          base_url: modelServerUrl,
          request_path: '/v1/responses',
          api_format: 'openai-responses',
          api_key: MODEL_API_KEY,
          models: [
            {
              id: REMOTE_DEVICE_MODEL,
              model_id: DEFAULT_MODEL_ID,
              display_name: REMOTE_DEVICE_MODEL,
              codex_catalog_model_id: 'wework-gpt-6.1-sol',
              tool_profile: 'function',
              codex_tool_compatibility: 'standard',
            },
          ],
        },
      ],
    }),
    { mode: 0o600 }
  )
}

export async function verifyDisabledRemoteSessionCapabilities(
  control,
  cloudEnvironment,
  { deviceId, home, ownerId }
) {
  const device = await cloudEnvironment.device(deviceId)
  assert.deepEqual(
    device.runtime_features?.interactiveSessions,
    { codeServer: false, terminal: false },
    'The real Executor did not publish the disabled interactive session capabilities'
  )

  await control.command('navigate', 'body', { value: '/settings/connections' })
  await control.command('waitFor', `[data-testid="connection-device-${deviceId}"]`, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await assertDisabledControl(
    control,
    `[data-testid="connection-terminal-button-${deviceId}"]`,
    'The Connections terminal action remained enabled after the Executor disabled terminal sessions'
  )
  await assertDisabledControl(
    control,
    `[data-testid="connection-code-server-button-${deviceId}"]`,
    'The Connections IDE action remained enabled after the Executor disabled code-server sessions'
  )
  await captureVerificationScreenshot(control, 'cloud-00-disabled-session-settings.png')

  const projectTitle = 'disabled-interactive-sessions'
  const workspacePath = join(home, projectTitle)
  await mkdir(workspacePath, { recursive: true })
  await control.command('navigate', 'body', { value: '/' })
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="standalone-remote-device-select"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: deviceId,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-existing"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    home,
    'The disabled-session device picker did not load the real Executor home'
  )
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForFolderPathReady(control, workspacePath)
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  const { projectId } = await waitForSingleProjectByTitle(
    control,
    projectTitle,
    'The disabled-session project was not created through the real remote project flow',
    WORKBENCH_READY_TIMEOUT_MS,
    COMPOSER_READY_STABILITY_MS * 4
  )
  await control.command(
    'clickWhenEnabled',
    `[data-testid="project-row-${projectId}"] [data-testid="project-new-conversation-button"]`
  )
  await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  await assertDisabledControl(
    control,
    '[data-testid="open-code-server-titlebar-button"]',
    'The project IDE action remained enabled after the Executor disabled code-server sessions'
  )
  await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
  await assertDisabledControl(
    control,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-terminal-card"]`,
    'The project terminal card remained enabled after the Executor disabled terminal sessions'
  )
  await captureVerificationScreenshot(control, 'cloud-00-disabled-session-project.png')

  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  control.setPersonalRemoteCloudInitialScenario(cloudEnvironment.backendUrl, ownerId)
  await sendPrompt(control, ACTIVE_COMPOSER_SELECTOR, CLOUD_TASK_PROMPT)
  await withTimeout(
    control.awaitScenarioRequestCount('cloud_initial', 2),
    WORKBENCH_READY_TIMEOUT_MS,
    'The generated remote Executor did not complete its model tool loop'
  )
  const runningTaskSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot =>
      snapshot.workbench?.currentRuntimeTask?.deviceId === deviceId &&
      Boolean(snapshot.workbench?.currentRuntimeTask?.taskId),
    'The generated remote Executor was not selected for the verification task',
    WORKBENCH_READY_TIMEOUT_MS
  )
  const runtimeTaskId = runningTaskSnapshot.workbench.currentRuntimeTask.taskId
  const runningTaskTestId = `runtime-local-task-running-${runtimeTaskId}`
  assert.equal(
    runningTaskSnapshot.workbench.activeWorkspace?.workspacePath,
    workspacePath,
    'The generated remote Executor project used the wrong workspace'
  )
  assert.equal(
    (await readFile(join(workspacePath, CLOUD_ARTIFACT_NAME), 'utf8')).trim(),
    CLOUD_ARTIFACT_CONTENT,
    'The generated remote Executor did not create the verification artifact'
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CLOUD_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-00-generated-remote-task-running.png')
  control.releaseCloudInitialResponse()
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(runningTaskTestId),
    'The generated remote Executor task did not settle after completion',
    WORKBENCH_READY_TIMEOUT_MS
  )
  await captureVerificationScreenshot(control, 'cloud-00-generated-remote-task-completed.png')

  const apiLogPath = join(resultDir, 'backend-rs-logs', 'api.log')
  await verifyRemoteConversationOwnerRejection(cloudEnvironment, {
    deviceId,
    ownerId,
    taskId: runtimeTaskId,
    apiLogPath,
  })

  await selectE2EModel(control, `local-model:${REMOTE_DEVICE_MODEL}`, REMOTE_DEVICE_MODEL)
  const apiLogOffset = (await readFile(apiLogPath, 'utf8')).length
  control.setScenario('cloud_follow_up')
  await sendPromptWithButton(
    control,
    ACTIVE_COMPOSER_SELECTOR,
    CLOUD_FOLLOW_UP_PROMPT,
    WORKBENCH_READY_TIMEOUT_MS,
    { confirmCloudModelCatalogSync: true }
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CLOUD_FOLLOW_UP_COMPLETION_TEXT,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  control.releaseCloudFollowUpResponse()
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(runningTaskTestId),
    'The generated remote Executor follow-up did not settle after completion',
    WORKBENCH_READY_TIMEOUT_MS
  )
  assert.match(
    (await readFile(apiLogPath, 'utf8')).slice(apiLogOffset),
    /\[API\] GET \/api\/devices\/runtime-owner 200 /,
    'The remote conversation did not verify its owner with the device key'
  )
  await captureVerificationScreenshot(control, 'cloud-00-generated-remote-owner-verified.png')
}

export async function verifyWeworkAppDeviceRegistrationFlow(control, cloudEnvironment) {
  await control.command('navigate', 'body', { value: '/settings/connections' })

  const appDevice = await cloudEnvironment.waitForConnectedAppDevice()
  const local = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
  assert.ok(local.deviceId, 'The real Executor must expose its hardware/application identity')
  assert.ok(local.runtimeInstanceId, 'The real Executor must expose its stable Runtime identity')
  assert.equal(
    appDevice.device_id,
    `device-${local.deviceId}`,
    'Cloud registration must use the hardware/application identity of the real Executor'
  )
  assert.equal(appDevice.app_device_id, local.deviceId)
  assert.equal(appDevice.runtime_instance_id, local.runtimeInstanceId)
  assert.equal(appDevice.execution_target_id, `app-record-${appDevice.id}`)
  assert.ok(appDevice.runtime_instance_id, 'The app device did not expose a Runtime identity')
  assert.ok(appDevice.app_device_id, 'The app device did not expose its physical app identity')
  const devices = await cloudEnvironment.devices()
  for (const identity of ['device_id', 'runtime_instance_id', 'app_device_id']) {
    assert.equal(
      devices.filter(
        device => device.device_type === 'app' && device[identity] === appDevice[identity]
      ).length,
      1,
      `Wework created a duplicate app device registration for ${identity}`
    )
  }
  const snapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.ok(
    !snapshot.testIds.includes('remote-control-toggle'),
    'Wework app registration should not depend on a remote-control switch'
  )
  await captureVerificationScreenshot(control, 'cloud-00-wework-app-device.png')
  await control.command('navigate', 'body', { value: '/' })
}

async function verifyDeviceManagementScope(control, remoteDeviceId) {
  const identity = '[data-testid="device-management-identity"]'
  const inventory = '[data-testid="device-plugins-inventory"]'
  const catalog = '[data-testid="device-auth-catalog"]'
  await control.command('clickWhenEnabled', `[data-testid="cloud-work-select-${remoteDeviceId}"]`)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="device-management-open-${remoteDeviceId}"]`
  )
  await control.command('waitFor', identity, { text: remoteDeviceId, visible: true })
  await control.command('waitFor', inventory, { visible: true })
  await control.command('clickWhenEnabled', '[data-testid="device-management-tab-auth"]')
  await control.command('waitFor', catalog, { visible: true })
  await control.command('clickWhenEnabled', '[data-testid="device-management-select"]')
  await control.command(
    'clickWhenEnabled',
    `[data-testid="device-management-select-option-${REMOTE_DOCKER_DEVICE_ID}"]`
  )
  await control.command('waitFor', identity, { text: REMOTE_DOCKER_DEVICE_ID, visible: true })
  await control.command('waitFor', '[data-testid="device-management-offline"]', { visible: true })
  assert.equal(
    Number(await control.command('getElementCount', `${inventory}, ${catalog}`)),
    0,
    'Switching to an offline device retained the online device’s plugins or connections'
  )
  await control.command('clickWhenEnabled', '[data-testid="device-management-close"]')
  await control.command('waitFor', '[data-testid="device-management-dialog"]', { visible: false })
}

export async function verifyCloudWorkDeviceRenames(control, cloudEnvironment, remoteDeviceId) {
  const appDevice = await cloudEnvironment.waitForConnectedAppDevice()
  const appCardId = appDevice.execution_target_id
  const card = id => `[data-testid="connection-device-${id}"]`
  const rename = (action, id) => `[data-testid="connection-rename-${action}-${id}"]`
  const readName = async id =>
    (await cloudEnvironment.devices()).find(device =>
      id === appCardId ? device.id === appDevice.id : device.device_id === id
    )?.name
  const openCloudWork = () => control.command('navigate', 'body', { value: '/cloud-work' })
  await openCloudWork()
  await control.command('waitFor', card(appCardId), {
    text: '当前电脑',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const allDevices = '[data-testid="cloud-work-filter-all"]'
  const search = '[data-testid="cloud-work-device-search"]'
  await control.command('waitFor', card(remoteDeviceId))
  await control.command('waitFor', card(REMOTE_DOCKER_DEVICE_ID), { visible: false })
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-filter-offline"]')
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-device-type"]')
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-device-type-option-remote"]')
  await control.command('waitFor', card(remoteDeviceId), { visible: false })
  await control.command('waitFor', card(appCardId), { visible: false })
  await control.command(
    'waitFor',
    `${card(REMOTE_DOCKER_DEVICE_ID)} [data-testid="connection-device-status"]`,
    { text: '离线', timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )

  await control.command('clickWhenEnabled', allDevices)
  await control.command('waitFor', card(remoteDeviceId))
  await control.command('waitFor', card(appCardId), { visible: false })
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-device-type"]')
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-device-type-option-any"]')
  await control.command('waitFor', card(appCardId))
  await control.command('fill', search, { value: REMOTE_DOCKER_DEVICE_ID.toUpperCase() })
  await control.command('waitFor', card(appCardId), { visible: false })
  await control.command('waitFor', card(REMOTE_DOCKER_DEVICE_ID))
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-search-clear"]')
  await control.command('clickWhenEnabled', '[data-testid="cloud-work-select-' + appCardId + '"]')
  await control.command('clickWhenEnabled', rename('button', appCardId))
  await control.command('fill', rename('input', appCardId), { value: '   ' })
  await assertDisabledControl(
    control,
    rename('save', appCardId),
    'A blank device name was accepted'
  )
  await control.command('clickWhenEnabled', rename('cancel', appCardId))
  assert.equal(await readName(appCardId), appDevice.name, 'Cancelling changed the device name')

  const renamedDevices = [
    [appCardId, 'Onboarding desktop'],
    [remoteDeviceId, 'Onboarding remote'],
    [REMOTE_DOCKER_DEVICE_ID, 'Onboarding offline remote'],
  ]
  for (const [id, name] of renamedDevices) {
    await control.command('clickWhenEnabled', '[data-testid="cloud-work-select-' + id + '"]')
    await control.command('clickWhenEnabled', rename('button', id))
    await control.command('fill', rename('input', id), { value: ` ${name} ` })
    await control.command('clickWhenEnabled', rename('save', id))
    await control.command('waitFor', `${card(id)} h3`, { text: name })
  }

  await control.command('navigate', 'body', { value: '/' })
  await openCloudWork()
  await control.command('clickWhenEnabled', allDevices)
  for (const [id, name] of renamedDevices) {
    await control.command('waitFor', `${card(id)} h3`, { text: name })
    assert.equal(await readName(id), name, `The registered name was not persisted for ${id}`)
  }
  await verifyDeviceManagementScope(control, remoteDeviceId)
  await control.command('navigate', 'body', { value: '/' })
}

async function verifyFailedCloudConnectionCanDisconnect(control) {
  await control.command('waitFor', '[data-testid="sidebar-cloud-connection-button"]', {
    text: '云端工作',
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('hover', '[data-testid="sidebar-cloud-connection-button"]')
  await control.command('click', '[data-testid="sidebar-cloud-management-button"]')
  await control.command('waitFor', '[data-testid="settings-cloud-disconnect-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="settings-cloud-disconnect-button"]')
  await control.command('waitFor', '[data-testid="settings-cloud-connect-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await control.command('click', '[data-testid="settings-cloud-connect-button"]')
  await control.command('fill', '[data-testid="cloud-backend-url-input"]', {
    value: 'http://127.0.0.1:1',
  })
  await control.command('click', '[data-testid="cloud-authorization-submit-button"]')
  await control.command('waitFor', '[data-testid="cloud-connection-error"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="cloud-disconnect-button"]', {
    text: '断开连接',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="cloud-disconnect-button"]')
  await control.command('waitFor', '[data-testid="settings-cloud-connect-button"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes('cloud-connection-dialog'),
    'Disconnecting a failed cloud connection did not clear the sidebar error state'
  )
}

async function verifyCloudProjectFlow(
  control,
  cloudEnvironment,
  restartDesktopApp,
  workspacePath,
  { visionOnly = false } = {}
) {
  const composerSelector = ACTIVE_COMPOSER_SELECTOR
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await verifyWeworkAppDeviceRegistrationFlow(control, cloudEnvironment)
  await verifyRemoteDockerCommandFlow(control, cloudEnvironment)
  await control.command('waitFor', '[data-testid="projects-create-button"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })

  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
  await control.command('waitFor', '[data-testid="standalone-folder-project-dialog"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const remoteDialogSnapshot = await waitForSnapshot(
    control,
    snapshot =>
      snapshot.testIds.includes('standalone-remote-device-select') ||
      snapshot.testIds.includes('refresh-remote-devices-button'),
    'The remote device dialog exposed neither a connected device nor its refresh action'
  )
  if (!remoteDialogSnapshot.testIds.includes('standalone-remote-device-select')) {
    await control.command('clickIfPresent', '[data-testid="refresh-remote-devices-button"]')
  }
  await control.command('waitFor', '[data-testid="standalone-remote-device-select"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', '[data-testid="standalone-remote-device-select"]')
  await control.command(
    'waitFor',
    `[data-testid="standalone-remote-device-option-${REMOTE_DOCKER_DEVICE_ID}"]`,
    { text: 'Remote Docker', visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: REMOTE_DOCKER_DEVICE_ID,
  })
  await control.command('clickWhenEnabled', '[data-testid="remote-project-source-existing"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    join(resultDir, 'remote-docker-executor-home'),
    'The remote Docker device was not selectable from the real desktop device picker'
  )
  await captureVerificationScreenshot(control, 'cloud-01-remote-docker-device-selected.png')
  await control.command('select', '[data-testid="standalone-remote-device-select"]', {
    value: CLOUD_DEVICE_ID,
  })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    join(resultDir, 'cloud-executor-home'),
    'The remote folder picker did not load the real executor home directory'
  )
  await captureVerificationScreenshot(control, 'cloud-02-cloud-device-selected.png')
  await control.command('waitFor', '[data-testid="device-folder-path-input"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: workspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForControlValue(
    control,
    '[data-testid="device-folder-path-input"]',
    workspacePath,
    'The remote folder picker did not retain the selected cloud workspace path'
  )
  await captureVerificationScreenshot(control, 'cloud-03-workspace-path-confirmed.png')
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  await waitForSnapshot(
    control,
    value =>
      !value.testIds.includes('standalone-folder-project-dialog') &&
      value.testIds.some(testId => testId.startsWith('project-device-status-')),
    'The real cloud project was not shown with its remote device status'
  )
  const remoteFolderIconPrefix = 'project-remote-folder-icon-'
  await control.command('waitFor', `[data-testid^="${remoteFolderIconPrefix}"]`, {
    stableMs: COMPOSER_READY_STABILITY_MS * 2,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const projectSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  const remoteFolderIcons = projectSnapshot.testIds.filter(testId =>
    testId.startsWith(remoteFolderIconPrefix)
  )
  assert.equal(
    remoteFolderIcons.length,
    1,
    `The cloud flow did not expose exactly one remote project: ${remoteFolderIcons.join(', ')}`
  )
  const preservedProjectId = remoteFolderIcons[0].slice(remoteFolderIconPrefix.length)
  await control.command(
    'waitFor',
    `[data-testid="project-remote-folder-icon-${preservedProjectId}"]`,
    {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const preservedProjectTitle = (
    await control.command('getText', `[data-testid="project-title-${preservedProjectId}"]`)
  ).trim()
  await captureVerificationScreenshot(control, 'cloud-03-project-created.png')
  await verifyOfflineRemoteProjectRemoval({
    control,
    cloudEnvironment,
    preservedProjectTitle,
    preservedProjectId,
    restartDesktopApp,
  })
  await control.command('navigate', 'body', { value: '/plugins' })
  await control.command('waitFor', '[data-testid="plugins-workspace"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', '[data-testid="sidebar-cloud-connection-button"]', {
    text: '云端工作',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-work-01-plugin-entry.png')
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await control.command('waitFor', '[data-testid="cloud-work-page"]', {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('waitFor', `[data-testid="connection-device-${CLOUD_DEVICE_ID}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const cloudWorkSnapshot = await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.some(testId => testId.startsWith('cloud-work-project-')),
    'The cloud work page did not show the created cloud project'
  )
  const cloudWorkProjectTestId = cloudWorkSnapshot.testIds.find(testId =>
    testId.startsWith('cloud-work-project-')
  )
  assert.ok(cloudWorkProjectTestId, 'The cloud work page did not expose a project row')
  assert.equal(
    cloudWorkSnapshot.testIds.includes('general-settings-page'),
    false,
    'Clicking Cloud work from Plugins unexpectedly opened general settings'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-testid="cloud-work-select-' + CLOUD_DEVICE_ID + '"]'
  )
  await control.command('waitFor', `[data-testid="connection-device-metrics-${CLOUD_DEVICE_ID}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', `[data-testid="connection-more-button-${CLOUD_DEVICE_ID}"]`)
  await control.command('waitFor', `[data-testid="connection-more-menu-${CLOUD_DEVICE_ID}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-work-02-device-and-project.png')
  await control.command('click', `[data-testid="connection-more-button-${CLOUD_DEVICE_ID}"]`)
  await control.command('click', `[data-testid="${cloudWorkProjectTestId}"]`)
  await control.command('waitFor', '[data-testid="project-work-button"]', {
    text: 'workspace',
    stableMs: COMPOSER_READY_STABILITY_MS,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-work-03-project-opened.png')
  const projectRowSelector = `[data-testid="project-row-${preservedProjectId}"]`
  await openProjectConversation(control, {
    projectRowSelector,
    composerSelector,
    stableMs: COMPOSER_READY_STABILITY_MS,
  })
  await captureVerificationScreenshot(control, 'cloud-04-conversation-ready.png')

  if (visionOnly) {
    await verifyCloudVisionFlows(control, composerSelector)
    return
  }

  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
  await openBottomWorkspaceTerminal(control, 'The new cloud task')
  await verifyRemoteTerminalUsesPanelWidth(control)
  await verifyRemoteTerminalRemainsResponsiveAfterOutputBurst(control, 'renderer-v2')
  await captureVerificationScreenshot(control, 'cloud-04b-new-task-terminal-open.png')
  await closeRemoteTerminal(control)
  await verifyCloudTerminalCompatibility(control, cloudEnvironment)

  const { request: cloudInitialRequest, taskRowTestId } = await submitProjectConversation(control, {
    composerSelector,
    scenario: 'cloud_initial',
    prompt: CLOUD_TASK_PROMPT,
    expectedRequests: 2,
    modelTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    taskTitle: 'WEWORK_DESKTOP_E2E_CLOUD_TASK',
  })
  assert.equal(
    cloudInitialRequest.body?.model,
    DEFAULT_MODEL_ID,
    'The remote executor did not receive the selected canonical model id'
  )
  assert.equal(
    (await readFile(join(workspacePath, CLOUD_ARTIFACT_NAME), 'utf8')).trim(),
    CLOUD_ARTIFACT_CONTENT,
    'The real cloud executor did not create the verification artifact'
  )
  const runningTaskTestId = taskRowTestId.replace(
    'runtime-local-task-row-',
    'runtime-local-task-running-'
  )
  await control.command('click', `[data-testid="${taskRowTestId}"]`)
  await waitForSnapshot(
    control,
    value =>
      value.testIds.includes(runningTaskTestId) &&
      value.testIds.includes('pause-response-button') &&
      !value.testIds.includes('send-message-button'),
    'The initial cloud task did not remain active while streaming text',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CLOUD_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })

  await verifyQueuedFollowUpNavigation({
    composerSelector,
    control,
    projectRowSelector,
    runningTaskRowTestId: taskRowTestId,
  })

  control.releaseCloudInitialResponse()
  await waitForSnapshot(
    control,
    value => !value.testIds.includes(runningTaskTestId),
    'The initial cloud task did not settle after its streamed response completed',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await verifyNativeMcpCloudRouting(
    control,
    cloudEnvironment,
    join(resultDir, 'electron-user-data')
  )
  await withCloudRuntimeRequest(cloudEnvironment, request =>
    verifyCompletedProjectConversation({
      assistantText: CLOUD_COMPLETION_TEXT,
      control,
      projectRowSelector,
      screenshotPrefix: 'cloud-initial-message-completed',
      taskRowTestId,
      userText: CLOUD_TASK_PROMPT,
      workspacePath,
      deviceId: CLOUD_DEVICE_ID,
      readTask: async address =>
        (await request('runtime.tasks.get', { address }, address.deviceId)).task,
    })
  )
  await captureVerificationScreenshot(control, 'cloud-05-initial-task-completed.png')

  await openBottomWorkspaceTerminal(control, 'The historical cloud task')
  await closeBottomWorkspacePanel(control)
  await control.command('click', '[data-testid="toggle-bottom-workspace-panel-button"]')
  await waitForSnapshot(
    control,
    value =>
      value.testIds.includes('workspace-terminal-window') &&
      value.testIds.includes('remote-terminal') &&
      !value.testIds.includes('workspace-tool-launcher'),
    'The historical cloud task did not restore its existing terminal',
    DEFAULT_STEP_TIMEOUT_MS,
    ACTIVE_WORKBENCH_SELECTOR
  )
  await control.command('click', '[data-testid="workspace-terminal-new-tab-button"]')
  const addMenuSnapshot = await waitForSnapshot(
    control,
    value => value.testIds.includes('workspace-terminal-new-tab-menu'),
    'The bottom workspace add menu did not open'
  )
  assert.ok(addMenuSnapshot.testIds.includes('workspace-add-terminal-option'))
  assert.equal(
    addMenuSnapshot.testIds.includes('workspace-add-ide-option'),
    false,
    'The bottom workspace add menu exposed IDE'
  )
  assert.deepEqual(
    addMenuSnapshot.testIds.filter(id => id.startsWith('workspace-add-') && id.endsWith('-option')),
    ['workspace-add-terminal-option'],
    'The external build exposed an unexpected workspace action'
  )
  await control.command('press', 'body', { key: 'Escape' })
  await captureVerificationScreenshot(control, 'cloud-05b-historical-terminal-restored.png')
  await closeBottomWorkspacePanel(control)

  control.setScenario('cloud_follow_up')
  const unreadTaskTestId = taskRowTestId.replace(
    'runtime-local-task-row-',
    'runtime-local-task-unread-dot-'
  )
  await sendPrompt(control, composerSelector, CLOUD_FOLLOW_UP_PROMPT)
  await withTimeout(
    control.awaitScenarioRequest('cloud_follow_up'),
    DEFAULT_STEP_TIMEOUT_MS,
    'The real cloud executor did not send the follow-up model request'
  )
  await waitForSnapshot(
    control,
    value =>
      value.testIds.includes(runningTaskTestId) &&
      value.testIds.includes('pause-response-button') &&
      !value.testIds.includes('send-message-button') &&
      !value.testIds.includes(unreadTaskTestId),
    'The cloud follow-up task did not remain active while streaming text',
    DEFAULT_STEP_TIMEOUT_MS
  )
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CLOUD_FOLLOW_UP_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await verifyUserMessageNavigation({
    assistantText: CLOUD_FOLLOW_UP_COMPLETION_TEXT,
    control,
    projectRowSelector,
    screenshotPrefix: 'cloud-follow-up-streaming',
    taskRowTestId,
    userText: CLOUD_FOLLOW_UP_PROMPT,
  })
  control.releaseCloudFollowUpResponse()
  await control.command('click', `[data-testid="${taskRowTestId}"]`)
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: CLOUD_FOLLOW_UP_COMPLETION_TEXT,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await waitForSnapshot(
    control,
    value => !value.testIds.includes(runningTaskTestId),
    'The cloud follow-up task did not settle before project removal'
  )
  await verifyUserMessageNavigation({
    assistantText: CLOUD_FOLLOW_UP_COMPLETION_TEXT,
    control,
    projectRowSelector,
    screenshotPrefix: 'cloud-follow-up-completed',
    taskRowTestId,
    userText: CLOUD_FOLLOW_UP_PROMPT,
  })
  const expectedHistory = [
    CLOUD_TASK_PROMPT,
    CLOUD_COMPLETION_TEXT,
    CLOUD_FOLLOW_UP_PROMPT,
    CLOUD_FOLLOW_UP_COMPLETION_TEXT,
  ]
  await assertConversationTextOccurrences(
    control,
    Object.fromEntries(expectedHistory.map(text => [text, 1]))
  )
  assertConversationTextOrder(
    await control.command('getText', activeTranscriptSelector()),
    expectedHistory
  )
  await captureVerificationScreenshot(control, 'cloud-06-follow-up-completed.png')
  await withCloudRuntimeRequest(cloudEnvironment, request =>
    verifyCompletedTurnFork({
      completionText: CLOUD_COMPLETION_TEXT,
      composerSelector,
      control,
      async readTask(taskId) {
        const result = await request('runtime.tasks.get', { taskId }, CLOUD_DEVICE_ID)
        assert.equal(result.success, true, result.error)
        assert.equal(result.task?.taskId, taskId)
        return result.task
      },
      sourceTaskRowTestId: taskRowTestId,
      workspacePath,
    })
  )
  await verifyBackgroundTaskPlanRestoration({
    composerSelector,
    control,
    expectedDeviceId: CLOUD_DEVICE_ID,
  })

  await verifyActiveGoalIdleUnreadLifecycle({
    composerSelector,
    control,
    executorLogPath: cloudEnvironment.remoteExecutorLogPath,
  })
  await verifyBusyTurnGoalHandoff({
    composerSelector,
    control,
    executorLogPath: cloudEnvironment.remoteExecutorLogPath,
  })

  await verifyCloudVisionFlows(control, composerSelector)

  await verifyAnthropicEmptyResponseRecovery({ composerSelector, control })

  const currentProjectSnapshot = await waitForSnapshot(
    control,
    value => value.testIds.some(testId => testId.startsWith('project-menu-')),
    'The cloud project was not shown in the sidebar'
  )
  const currentProjectMenuTestId = currentProjectSnapshot.testIds.find(testId =>
    testId.startsWith('project-menu-')
  )
  assert.ok(currentProjectMenuTestId, 'The cloud project did not expose its project menu')
  const currentProjectId = currentProjectMenuTestId.slice('project-menu-'.length)
  const projectMenuTestId = `project-menu-${currentProjectId}`
  await control.command('click', `[data-testid="${projectMenuTestId}"]`)
  await control.command('click', `[data-testid="remove-project-${currentProjectId}"]`)
  await control.command(
    'clickWhenEnabled',
    `[data-testid="remove-project-dialog-${currentProjectId}-confirm-button"]`
  )
  await verifyProjectRemovalCompletion(control, currentProjectId, workspacePath)
  await cloudEnvironment.waitForWorkspaceRemoved(workspacePath)
  await waitForSnapshot(
    control,
    value =>
      !value.testIds.includes(projectMenuTestId) &&
      !value.testIds.includes(`remove-project-dialog-${currentProjectId}`),
    'The removed cloud project remained visible in the workbench'
  )
  await captureVerificationScreenshot(control, 'cloud-07-project-removed.png')

  const replacementWorkspacePath = join(dirname(workspacePath), 'replacement-workspace')
  await mkdir(replacementWorkspacePath, { recursive: true })
  await control.command('click', '[data-testid="projects-create-button"]')
  await control.command('click', '[data-testid="project-create-remote-option"]')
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
    'The duplicate regression remote picker did not load the cloud executor home'
  )
  await control.command('fill', '[data-testid="device-folder-path-input"]', {
    value: replacementWorkspacePath,
  })
  await control.command('press', '[data-testid="device-folder-path-input"]', { key: 'Enter' })
  await waitForFolderPathReady(control, replacementWorkspacePath)
  await control.command('clickWhenEnabled', '[data-testid="confirm-device-folder-picker-button"]')
  const { projectId: replacementProjectId } = await waitForSingleProjectByTitle(
    control,
    'replacement-workspace',
    'Creating another cloud project restored the removed project instead of the replacement',
    DEFAULT_STEP_TIMEOUT_MS
  )
  assert.notEqual(
    replacementProjectId,
    currentProjectId,
    'Creating another cloud project restored the removed project identity'
  )

  await createSingleRootLocalProject(control, replacementWorkspacePath, 'replacement-workspace')
  const localProjectId = await verifyLocalAndCloudProjectIdentity(
    control,
    'replacement-workspace',
    replacementProjectId
  )
  assert.notEqual(localProjectId, currentProjectId, 'The removed project identity was restored')
  await captureVerificationScreenshot(control, 'cloud-08-independent-local-cloud-projects.png')

  await restartDesktopApp()
  const restartedLocalProjectId = await verifyLocalAndCloudProjectIdentity(
    control,
    'replacement-workspace',
    replacementProjectId
  )
  assert.equal(
    restartedLocalProjectId,
    localProjectId,
    'Restarting Wework changed the local project identity'
  )
  await captureVerificationScreenshot(control, 'cloud-09-independent-projects-restart.png')
  await verifySamePathCloudProjectTask(
    control,
    cloudEnvironment,
    replacementWorkspacePath,
    replacementProjectId,
    localProjectId
  )
  await verifyFailedCloudConnectionCanDisconnect(control)
}

async function verifyRetryFailureRestoration(control, composerSelector) {
  control.setScenario('retry')
  await sendPromptUntilScenarioRequest(control, composerSelector, RETRY_PROMPT, 'retry')
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-error-card"]`,
    {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  const failedDurationSelector = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]:has([data-testid="assistant-error-card"]) [data-testid="processing-duration-label"]`
  await control.command('waitFor', failedDurationSelector, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const failedDuration = await control.command('getText', failedDurationSelector)
  assert.match(failedDuration, /用时/, 'The failed turn retained its running duration label')
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(
    await control.command('getText', failedDurationSelector),
    failedDuration,
    'The failed turn duration kept advancing after the error'
  )
  const retryDebugSnapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const retryTaskId = retryDebugSnapshot.workbench?.currentRuntimeTask?.taskId
  assert.ok(retryTaskId, 'The failed retry task did not expose its runtime task ID')
  const retryTaskRowTestId = `runtime-local-task-row-${retryTaskId}`
  await control.command('waitFor', `[data-testid="${retryTaskRowTestId}"]`, {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', `[data-testid="${retryTaskRowTestId}"]`)
  await waitForWorkbenchTask(
    control,
    retryTaskId,
    'The failed retry task did not become active again'
  )
  await control.command(
    'clickIfPresent',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="scroll-to-bottom-button"]`
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-error-card"]`,
    {
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  await control.command(
    'click',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-error-details-toggle"]`
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-error-card"]`,
    {
      text: RETRY_CODEX_ERROR_TEXT,
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  await captureVerificationScreenshot(
    control,
    'retry-01-failure-restored-after-switch.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
  const retryFailureDebugSnapshot = JSON.parse(
    await control.command('getWorkbenchDebugSnapshot', 'body')
  )
  const assistantCountBeforeRetry = Number(
    retryFailureDebugSnapshot.pane?.messageSummary?.byRole?.assistant ?? 0
  )
  const userCountBeforeRetry = Number(
    retryFailureDebugSnapshot.pane?.messageSummary?.byRole?.user ?? 0
  )
  await control.command(
    'click',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-error-retry"]`
  )
  await waitForScenarioRequestCount(control, 'retry', 2)
  control.releaseRetryResponse()
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: RETRY_COMPLETION_TEXT,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  let successfulRetrySnapshot = JSON.parse(
    await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
  )
  assert.equal(
    successfulRetrySnapshot.testIds.includes('assistant-error-card'),
    true,
    'Retry removed the failed attempt instead of preserving the conversation history'
  )
  const successfulRetryDebugSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot =>
      Number(snapshot.pane?.messageSummary?.byRole?.assistant ?? 0) ===
        assistantCountBeforeRetry + 1 &&
      Number(snapshot.pane?.messageSummary?.byRole?.user ?? 0) === userCountBeforeRetry + 1 &&
      snapshot.pane?.messageSummary?.activeAssistantMessage === null,
    'Retry response rendered before the completed continuation was committed to conversation state'
  )
  const successfulRetryAssistantCount = Number(
    successfulRetryDebugSnapshot.pane?.messageSummary?.byRole?.assistant ?? 0
  )
  assert.equal(
    successfulRetryAssistantCount,
    assistantCountBeforeRetry + 1,
    'Retry did not append the successful assistant response as a new turn'
  )
  const successfulRetryUserCount = Number(
    successfulRetryDebugSnapshot.pane?.messageSummary?.byRole?.user ?? 0
  )
  assert.equal(
    successfulRetryUserCount,
    userCountBeforeRetry + 1,
    'Retry did not append a continuation user message'
  )

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', composerSelector, {
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  await control.command('click', `[data-testid="${retryTaskRowTestId}"]`)
  await waitForWorkbenchTask(
    control,
    retryTaskId,
    'The successful retry task did not become active again'
  )
  await control.command(
    'clickIfPresent',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="scroll-to-bottom-button"]`
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: RETRY_COMPLETION_TEXT,
      stableMs: COMPOSER_READY_STABILITY_MS,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    }
  )
  successfulRetrySnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
  assert.equal(
    successfulRetrySnapshot.testIds.includes('assistant-error-card'),
    true,
    'Reopening the conversation lost the preserved failed attempt'
  )
  const reopenedRetryDebugSnapshot = await waitForWorkbenchDebugState(
    control,
    snapshot =>
      Number(snapshot.pane?.messageSummary?.byRole?.assistant ?? 0) ===
        successfulRetryAssistantCount &&
      Number(snapshot.pane?.messageSummary?.byRole?.user ?? 0) === successfulRetryUserCount,
    'Reopened retry conversation did not restore the completed continuation counts'
  )
  assert.equal(
    Number(reopenedRetryDebugSnapshot.pane?.messageSummary?.byRole?.assistant ?? 0),
    successfulRetryAssistantCount,
    'Reopening the conversation lost the successful continuation turn'
  )
  assert.equal(
    Number(reopenedRetryDebugSnapshot.pane?.messageSummary?.byRole?.user ?? 0),
    successfulRetryUserCount,
    'Reopening the conversation lost the continuation user message'
  )
  await captureVerificationScreenshot(
    control,
    'retry-02-success-restored-with-failed-turn.png',
    ACTIVE_WORKBENCH_SELECTOR
  )
  assert.equal(
    control.scenarioRequests.get('retry')?.length,
    2,
    'Retry did not issue exactly one continuation request'
  )
}

export async function prepareModelMatrixSkills(workspacePath) {
  const skillPath = matrixSkillPath(workspacePath)
  await mkdir(dirname(skillPath), { recursive: true })
  await writeFile(
    skillPath,
    `---\nname: ${MATRIX_SKILL_NAME}\ndescription: ${MATRIX_SKILL_DESCRIPTION}\n---\n\n${MATRIX_SKILL_CANARY}\n`
  )
  const unusedSkillDirectory = join(workspacePath, '.agents', 'skills', 'model-matrix-unused')
  await mkdir(unusedSkillDirectory, { recursive: true })
  await writeFile(
    join(unusedSkillDirectory, 'SKILL.md'),
    `---\nname: model-matrix-unused\ndescription: An unrelated matrix fixture skill.\n---\n\n${MATRIX_UNUSED_SKILL_CANARY}\n`
  )
}

async function verifyModelProtocolMatrix({
  cases,
  composerSelector,
  control,
  newConversationSelector,
  readRuntimeTask,
  verifySubmittedTask,
  screenshotPrefix,
  setCodexUpstreamProtocol,
  startIndex = 0,
  workspacePath,
  collectFailures = false,
}) {
  let hasConfirmedCatalogSync = false
  const focusedCases = process.env.WEWORK_E2E_MODEL_MATRIX_CASES?.split(',')
  for (const [caseIndex, model] of cases.entries()) {
    if (focusedCases && !focusedCases.includes(matrixCaseId(model))) continue
    const matrixIndex = startIndex + caseIndex
    console.log(
      `Model protocol matrix ${matrixIndex + 1}/${MODEL_PROTOCOL_MATRIX_TOTAL} started: ${matrixCaseId(model)}`
    )
    control.setMatrixCase(model)
    try {
      if (model.source === 'codex') {
        assert.ok(
          setCodexUpstreamProtocol,
          `${matrixCaseId(model)} requires a Codex upstream protocol setter`
        )
        await setCodexUpstreamProtocol(model.protocol)
      }
      await control.command('clickWhenEnabled', newConversationSelector)
      await control.command('waitFor', composerSelector, {
        stableMs: COMPOSER_READY_STABILITY_MS,
        timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
      })
      await selectE2EModel(control, model.optionIds, model.labels)

      const confirmCloudModelCatalogSync =
        !hasConfirmedCatalogSync && model.execution === 'cloud' && model.source === 'local'
      await sendPromptWithButton(
        control,
        composerSelector,
        'hi',
        MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
        {
          confirmCloudModelCatalogSync,
        }
      )
      if (confirmCloudModelCatalogSync) {
        hasConfirmedCatalogSync = true
      }
      await waitForMatrixStage(control, model, 'text')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: matrixHiCompletion(model),
        timeoutMs: MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
      })
      await sendPromptWithButton(control, composerSelector, matrixDeferredPrompt(model))
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: matrixDeferredCompletion(model),
        timeoutMs: MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
      })
      if (control.matrixState.progressive !== 'complete') {
        recordMatrixFailure(
          control,
          'defer',
          new Error('Discovery, MCP invocation or skill loading failed')
        )
      }
      await sendPromptWithButton(control, composerSelector, matrixTextPrompt(model))
      await waitForMatrixStage(control, model, 'tool')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: matrixTextCompletion(model),
        timeoutMs: MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
      })

      await sendPromptWithButton(control, composerSelector, matrixToolPrompt(model))
      await waitForMatrixStage(control, model, 'awaiting_tool_output', 'complete')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: matrixToolCompletion(model),
        timeoutMs: MODEL_PROTOCOL_MATRIX_TIMEOUT_MS,
      })
      assert.equal(
        (await readFile(join(workspacePath, matrixArtifact(model)), 'utf8')).trim(),
        matrixArtifactContent(model),
        `${matrixCaseId(model)} apply_patch did not create the expected artifact`
      )
      assert.equal(
        control.matrixState?.stage,
        'complete',
        `${matrixCaseId(model)} did not complete text and tool turns`
      )
      assert.ok(
        control.matrixState.requests.length >= 3,
        `${matrixCaseId(model)} did not send the text/tool/tool-output request sequence`
      )
      if (model.execution === 'cloud') {
        control.matrixState.runtimeTask = await verifySubmittedTask()
      }
      try {
        await prepareCompletedTurnScreenshot(control)
      } catch (error) {
        try {
          const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          const taskId = snapshot.workbench?.currentRuntimeTask?.taskId
          const task = taskId && readRuntimeTask ? await readRuntimeTask(taskId) : null
          const execution = task
            ? Object.fromEntries(
                [
                  'taskId',
                  'status',
                  'running',
                  'threadStatus',
                  'turnStatus',
                  'completedAt',
                  'updatedAt',
                ].map(key => [key, task[key] ?? null])
              )
            : null
          control.matrixState.executionDiagnostics = execution
          console.error('Model protocol matrix terminal state mismatch', {
            caseId: matrixCaseId(model),
            taskId,
            execution,
            lifecycle: snapshot.workbench?.activeLifecycle ?? null,
          })
        } catch {
          console.error('Model protocol matrix terminal state diagnostics could not be collected')
        }
        throw error
      }
      await captureVerificationScreenshot(
        control,
        `${screenshotPrefix}-${String(matrixIndex + 1).padStart(2, '0')}-${matrixCaseId(model)}.png`
      )
    } catch (error) {
      recordMatrixFailure(control, 'case', error)
    } finally {
      const report = writeMatrixReport(control, model)
      console.log(
        'Model protocol matrix finished: ' +
          matrixCaseId(model) +
          ' ' +
          (report.passed ? 'PASS' : 'FAIL')
      )
    }
  }
  if (!collectFailures) assertMatrixReports(control)
}

async function waitForMatrixStage(control, model, ...expectedStages) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < MODEL_PROTOCOL_MATRIX_TIMEOUT_MS) {
    if (control.fatalError) throw control.fatalError
    if (expectedStages.includes(control.matrixState?.stage)) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
  }
  throw new Error(
    `${matrixCaseId(model)} did not reach ${expectedStages.join(' or ')} within ${MODEL_PROTOCOL_MATRIX_TIMEOUT_MS}ms; current stage=${control.matrixState?.stage ?? 'missing'}`
  )
}

export {
  writeCodexConfig,
  toolDetailsMcpConfigToml,
  mcpElicitationConfigToml,
  setMatrixUpstreamProtocol,
  codexUpstreamApiFormat,
  buildExecutor,
  hostCodexTarget,
  resolveDesktopCodexBinary,
  prepareHarnessRuntimeRoots,
  buildDesktopApp,
  verifyConnectedModelsOnLocalExecution,
  verifyCloudProjectFlow,
  verifyRetryFailureRestoration,
  verifyModelProtocolMatrix,
  waitForMatrixStage,
}
