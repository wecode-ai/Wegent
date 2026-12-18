import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { requestFixtureExecutor } from './fixture-executor-stdio.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  appendProcessOutput,
  stopProcessGroup,
  weworkDir,
} from './shared.mjs'

const testId = value => `[data-testid=${JSON.stringify(value)}]`
const decode = value =>
  value?.encoding === 'gzip+base64+json'
    ? JSON.parse(gunzipSync(Buffer.from(value.payload, 'base64')).toString('utf8'))
    : value

const PEER_PROVIDER_ID = 'antigravity'
const PEER_MODEL_PRIMARY = 'gemini-4-hydrogen-thinking-high'
const PEER_MODEL_SECONDARY = 'gemini-4-carbon'
const PEER_INITIAL_PROMPT = 'REMOTE_ANTIGRAVITY_INITIAL_TURN'
const PEER_FOLLOWUP_PROMPT = 'REMOTE_ANTIGRAVITY_FOLLOWUP_FROM_MACHINE_A'
const PEER_GIT_BRANCH = 'feature/remote-sync'

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const windowsQuote = value => `"${value.replaceAll('%', '%%')}"`

// Lightweight ACP protocol test CLI: simulates only the external model response while keeping
// Executor ACP transport, runner catalog, Socket.IO routing, Backend continuation, and Electron UI real.
// Persists sessions to disk and rejects unknown/missing session IDs so session/load and follow-up
// continuation must carry the real persisted ACP sessionId with no fallback.
function buildAcpCliScript({ sessionsPath, tracePath }) {
  return `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const SESSIONS_PATH = ${JSON.stringify(sessionsPath)}
const TRACE_PATH = ${JSON.stringify(tracePath)}

function loadSessions() {
  try {
    return JSON.parse(readFileSync(SESSIONS_PATH, 'utf8'))
  } catch {
    return { nextSession: 1, sessions: {} }
  }
}

function saveSessions(state) {
  writeFileSync(SESSIONS_PATH, JSON.stringify(state))
}

function recordTrace(entry) {
  appendFileSync(TRACE_PATH, JSON.stringify({ at: Date.now(), ...entry }) + '\\n')
}

const args = process.argv.slice(2)
if (args[0] === 'acp') {
  const models = [
    { modelId: ${JSON.stringify(PEER_MODEL_PRIMARY)}, name: 'Gemini 4 Hydrogen (High)' },
    { modelId: ${JSON.stringify(PEER_MODEL_SECONDARY)}, name: 'Gemini 4 Carbon' },
  ]
  const send = payload => process.stdout.write(JSON.stringify(payload) + '\\n')
  const sendError = (id, message) =>
    send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const req = JSON.parse(trimmed)
    if (req.method === 'initialize') {
      recordTrace({ method: 'initialize' })
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        },
      })
      return
    }
    if (req.method === 'session/new') {
      const state = loadSessions()
      const sessionId = 'remote-antigravity-session-' + state.nextSession++
      const currentModelId = req.params?.modelId || models[0].modelId
      state.sessions[sessionId] = { modelId: currentModelId }
      saveSessions(state)
      recordTrace({ method: 'session/new', sessionId, modelId: currentModelId })
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          sessionId,
          models: { currentModelId, availableModels: models },
        },
      })
      return
    }
    if (req.method === 'session/load') {
      const sessionId = req.params?.sessionId
      const state = loadSessions()
      const existing = typeof sessionId === 'string' ? state.sessions[sessionId] : undefined
      recordTrace({ method: 'session/load', sessionId: sessionId ?? null, found: Boolean(existing) })
      if (!existing) {
        sendError(req.id, 'Unknown ACP sessionId: ' + String(sessionId))
        return
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          models: { currentModelId: existing.modelId, availableModels: models },
        },
      })
      return
    }
    if (req.method === 'session/set_model') {
      const sessionId = req.params?.sessionId
      const modelId = req.params?.modelId
      const state = loadSessions()
      const existing = typeof sessionId === 'string' ? state.sessions[sessionId] : undefined
      recordTrace({
        method: 'session/set_model',
        sessionId: sessionId ?? null,
        modelId: modelId ?? null,
        found: Boolean(existing),
      })
      if (!existing || typeof modelId !== 'string' || !modelId.trim()) {
        sendError(req.id, 'Invalid session/set_model target: ' + String(sessionId))
        return
      }
      existing.modelId = modelId
      saveSessions(state)
      send({ jsonrpc: '2.0', id: req.id, result: {} })
      return
    }
    if (req.method === 'session/prompt') {
      const sessionId = req.params?.sessionId
      const state = loadSessions()
      const existing = typeof sessionId === 'string' ? state.sessions[sessionId] : undefined
      if (!existing) {
        recordTrace({ method: 'session/prompt', sessionId: sessionId ?? null, found: false })
        sendError(req.id, 'Unknown ACP sessionId on prompt: ' + String(sessionId))
        return
      }
      const activeModel = existing.modelId
      const promptBlocks = Array.isArray(req.params?.prompt) ? req.params.prompt : []
      const text = promptBlocks
        .map(block => (typeof block?.text === 'string' ? block.text : ''))
        .join(' ')
        .trim()
      recordTrace({
        method: 'session/prompt',
        sessionId,
        modelId: activeModel,
        promptText: text,
      })
      const reply = 'PEER_ACP_REPLY[' + activeModel + ']: ' + text
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: reply },
          },
        },
      })
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { stopReason: 'end_turn' },
      })
      return
    }
    send({ jsonrpc: '2.0', id: req.id, result: {} })
  })
}
`
}

async function writeRemoteAcpLauncher(dir, { sessionsPath, tracePath }) {
  await mkdir(dir, { recursive: true })
  const scriptPath = join(dir, 'remote-antigravity-cli.mjs')
  await writeFile(scriptPath, buildAcpCliScript({ sessionsPath, tracePath }), 'utf8')
  const launcherPath = join(
    dir,
    process.platform === 'win32' ? 'remote-antigravity.cmd' : 'remote-antigravity'
  )
  const content =
    process.platform === 'win32'
      ? `@echo off\r\n${[process.execPath, scriptPath].map(windowsQuote).join(' ')} %*\r\n`
      : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`
  await writeFile(launcherPath, content, { mode: 0o755 })
  return launcherPath
}

function runGit(cwd, args) {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
}

async function preparePeerGitRepository(workspacePath) {
  runGit(workspacePath, ['init', '-b', PEER_GIT_BRANCH])
  await writeFile(join(workspacePath, 'README.md'), 'peer repo\n', 'utf8')
  runGit(workspacePath, ['add', 'README.md'])
  runGit(workspacePath, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'initial',
  ])
  runGit(workspacePath, ['branch', 'main'])
  await writeFile(join(workspacePath, 'README.md'), 'peer repo\nline 2\nline 3\n', 'utf8')
}

async function readAcpTrace(tracePath) {
  const raw = await readFile(tracePath, 'utf8')
  return raw
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line))
}

async function openModelMenu(control, timeoutMs) {
  const trigger = `${ACTIVE_WORKBENCH_SELECTOR} ${testId('model-selector-button')}`
  await control.command('waitFor', trigger, { visible: true, timeoutMs })
  await control.command('clickWhenEnabled', trigger, { timeoutMs })
  await control.command('waitFor', testId('model-selector-menu'), { visible: true, timeoutMs })
  return trigger
}

async function closeModelMenu(control, trigger) {
  if (Number(await control.command('getElementCount', testId('model-selector-menu'), { visible: true })) > 0) {
    await control.command('press', trigger, { key: 'Escape' })
    await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  }
}

/**
 * Verify Machine A (without Antigravity login) viewing Machine B's Antigravity conversation:
 * - remote runner catalog discovery (and zero unauthenticated OpenAI GPT model leakage)
 * - real conversation Git info (branch + diff shortstat) via runtime.workspace.read
 * - model switching and true same-thread ACP session continuation on Machine B
 * - empty remote catalog recovery, revoked remoteTaskAccess degradation, and local catalog isolation
 */
export async function verifyRemoteAntigravityModelSync({
  cloud,
  control,
  rpc,
  resultDir,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  assert.ok(cloud.executorBinary, 'The real Executor binary is not ready')
  const label = `remote-model-sync-peer-${process.pid}`
  const peerHome = join(resultDir, `${label}-home`)
  const peerCodexHome = join(peerHome, 'codex')
  const peerClaudeHome = join(peerHome, 'claude')
  const peerBinDir = join(peerHome, 'bin')
  const peerSessionsPath = join(peerHome, 'peer-acp-sessions.json')
  const peerTracePath = join(peerHome, 'peer-acp-trace.jsonl')
  const peerLogPath = join(resultDir, `${label}.log`)
  const peerSetupLogPath = join(resultDir, `${label}-setup.log`)
  const peerDeviceId = `wework-e2e-peer-antigravity-${process.pid}`
  const peerRuntimeInstanceId = `wework-e2e-peer-antigravity-inst-${process.pid}`

  await Promise.all([
    mkdir(peerCodexHome, { recursive: true }),
    mkdir(peerClaudeHome, { recursive: true }),
  ])
  const executable = await writeRemoteAcpLauncher(peerBinDir, {
    sessionsPath: peerSessionsPath,
    tracePath: peerTracePath,
  })
  // Mark Machine B's isolated Antigravity profile as signed-in while Machine A stays unsigned.
  const profileDir = join(
    peerHome,
    'runtime-work',
    'antigravity-profiles',
    'default',
    'antigravity-acp'
  )
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'authstore.enc'), 'wework-antigravity-e2e-signed-in', {
    mode: 0o600,
  })
  await writeFile(join(peerHome, 'remote-task-access.json'), JSON.stringify({ enabled: true }))

  const basePeerEnv = cloud.executorEnv({
    deviceId: peerDeviceId,
    deviceName: 'Wework E2E Peer Machine B',
    deviceType: 'app',
    home: peerHome,
    codexHome: peerCodexHome,
    logFile: `${label}-runtime.log`,
  })
  // Machine B has NO OpenAI credentials: also verifies unauthenticated GPT models stay hidden.
  delete basePeerEnv.OPENAI_API_KEY
  delete basePeerEnv.WEWORK_E2E_MODEL_API_KEY
  basePeerEnv.WEGENT_CLAUDE_HOME = peerClaudeHome
  basePeerEnv.WEGENT_APP_IPC_DEVICE_ID = peerDeviceId
  basePeerEnv.WEGENT_RUNTIME_INSTANCE_ID = peerRuntimeInstanceId

  const savedProvider = await requestFixtureExecutor({
    binary: cloud.executorBinary,
    configPath: join(peerHome, 'peer-provider-setup.json'),
    env: {
      ...basePeerEnv,
      WEGENT_BACKEND_URL: '',
      WEGENT_SOCKET_URL: '',
      WEGENT_AUTH_TOKEN: '',
      WEGENT_EXECUTOR_LOG_FILE: `${label}-setup-runtime.log`,
    },
    logPath: peerSetupLogPath,
    method: 'runtime.runner.acp_provider.save',
    params: { id: PEER_PROVIDER_ID, kind: 'antigravity', executable },
    timeoutMs: workbenchReadyTimeoutMs,
  })
  assert.equal(savedProvider.available, true, 'Machine B did not discover its Antigravity fixture')

  let peerExecutor
  const spawnPeer = async () => {
    const child = spawn(cloud.executorBinary, [], {
      cwd: weworkDir,
      env: basePeerEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    await Promise.all([
      appendProcessOutput(child.stdout, peerLogPath, child),
      appendProcessOutput(child.stderr, peerLogPath, child),
    ])
    return child
  }

  try {
    peerExecutor = await spawnPeer()
    const peerDevice = await until(
      async () =>
        (await cloud.devices()).find(
          device =>
            device.device_type === 'app' &&
            device.app_device_id === peerDeviceId &&
            device.status === 'online' &&
            device.runtime_features?.remoteTaskAccess?.enabled === true
        ),
      Boolean,
      `Peer Machine B (${peerDeviceId}) did not register online with remoteTaskAccess; see ${peerLogPath}`,
      workbenchReadyTimeoutMs
    )
    const peerRoute = peerDevice.execution_target_id
    assert.ok(peerRoute, 'Peer Machine B must expose an execution_target_id')

    // 1. Verify Machine B's runner catalog exposes Antigravity models and NO unauthenticated OpenAI GPT models.
    const peerCatalogAck = await rpc('runtime.runner.catalog', { includeCodex: true }, peerRoute)
    assert.equal(peerCatalogAck.ok, true, JSON.stringify(peerCatalogAck.error))
    const peerCatalog = decode(peerCatalogAck.result)
    assert.ok(
      peerCatalog.models?.some(
        model =>
          model.runtime === 'acp' &&
          model.provider_instance_id === PEER_PROVIDER_ID &&
          model.model_id === PEER_MODEL_PRIMARY
      ),
      'Machine B runner catalog must expose its primary Antigravity model'
    )
    assert.ok(
      peerCatalog.models?.some(
        model =>
          model.runtime === 'acp' &&
          model.provider_instance_id === PEER_PROVIDER_ID &&
          model.model_id === PEER_MODEL_SECONDARY
      ),
      'Machine B runner catalog must expose its secondary Antigravity model'
    )
    assert.equal(
      peerCatalog.models?.some(model => model.runtime === 'codex' && model.provider === 'openai'),
      false,
      'Unauthenticated Machine B must not expose official OpenAI GPT models in runner catalog'
    )

    // 2. Create a real Antigravity conversation on Machine B and record its persisted native session ID.
    //    Capture the trace offset after provider discovery so assertions scope strictly to conversation turns.
    const traceCountBeforeConversation = (await readAcpTrace(peerTracePath)).length
    const remoteTaskId = randomUUID()
    const primaryCatalogName = `acp:${JSON.stringify([PEER_PROVIDER_ID, PEER_MODEL_PRIMARY])}`
    const createRes = await fetch(`${cloud.backendUrl}/api/runtime-work/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cloud.authToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 2,
        deviceId: peerRoute,
        taskId: remoteTaskId,
        standaloneChatWorkspace: true,
        workspaceKind: 'chat',
        runtime: 'acp',
        providerInstanceId: PEER_PROVIDER_ID,
        message: PEER_INITIAL_PROMPT,
        modelId: primaryCatalogName,
        modelType: 'runtime',
        modelOptions: {
          providerInstanceId: PEER_PROVIDER_ID,
          nativeModelId: PEER_MODEL_PRIMARY,
        },
        modelSelection: {
          modelName: primaryCatalogName,
          modelType: 'runtime',
          options: {
            providerInstanceId: PEER_PROVIDER_ID,
            nativeModelId: PEER_MODEL_PRIMARY,
          },
        },
      }),
    })
    const createBody = await createRes.text()
    assert.equal(createRes.ok, true, `Peer Antigravity create failed: ${createBody}`)
    const createdTask = JSON.parse(createBody)
    const remoteWorkspacePath = createdTask.workspacePath
    assert.ok(remoteWorkspacePath, 'Machine B create must return the task workspacePath')

    await until(
      () => rpc('runtime.tasks.transcript', { taskId: remoteTaskId }, peerRoute),
      ack => {
        if (!ack.ok) return false
        const serialized = JSON.stringify(decode(ack.result))
        return (
          serialized.includes(`PEER_ACP_REPLY[${PEER_MODEL_PRIMARY}]`) &&
          serialized.includes(PEER_INITIAL_PROMPT)
        )
      },
      'Machine B did not finish its initial Antigravity conversation turn',
      workbenchReadyTimeoutMs
    )
    const initialHandle = await until(
      () => readPersistedRuntimeWorkTask(peerHome, remoteTaskId)?.runtime_handle,
      handle => Boolean(handle?.executorSession?.sessionId),
      'Machine B did not persist the initial Antigravity executorSession.sessionId',
      uiTimeoutMs
    )
    const initialSessionId = initialHandle.executorSession.sessionId
    assert.equal(initialHandle.providerInstanceId, PEER_PROVIDER_ID)
    assert.equal(initialHandle.executorSession.modelId, PEER_MODEL_PRIMARY)

    // Initialize a real Git repo with tracked changes in Machine B's conversation workspace.
    await preparePeerGitRepository(remoteWorkspacePath)
    const remoteBranchAck = await rpc(
      'runtime.workspace.read',
      {
        root: remoteWorkspacePath,
        path: remoteWorkspacePath,
        taskId: remoteTaskId,
        commandKey: 'git_branch',
      },
      peerRoute
    )
    assert.equal(remoteBranchAck.ok, true, JSON.stringify(remoteBranchAck.error))
    assert.equal(decode(remoteBranchAck.result).stdout.trim(), PEER_GIT_BRANCH)
    const outsideReadAck = await rpc(
      'runtime.workspace.read',
      {
        root: peerHome,
        path: peerHome,
        taskId: remoteTaskId,
        commandKey: 'workspace_tree',
      },
      peerRoute
    )
    assert.equal(outsideReadAck.ok, false, 'runtime.workspace.read must stay inside the task workspace')
    assert.equal(outsideReadAck.error?.code, 'workspace_access_denied')

    // 3. On Machine A's real Electron UI (with NO local Antigravity login), open Machine B's conversation
    //    and verify real Git branch & diff info render in the Environment panel without remote_control_disabled.
    await control.command('navigate', 'body', { value: '/' })
    await control.command('refreshRuntimeWork', 'body')
    const remoteTaskButton = testId(`runtime-local-task-open-${remoteTaskId}`)
    await control.command('waitFor', remoteTaskButton, {
      visible: true,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('clickWhenEnabled', remoteTaskButton, { timeoutMs: uiTimeoutMs })
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} ${testId('message-assistant')}`,
      {
        text: `PEER_ACP_REPLY[${PEER_MODEL_PRIMARY}]`,
        timeoutMs: workbenchReadyTimeoutMs,
      }
    )

    const envPopover = testId('environment-info-popover')
    const envButton = testId('environment-info-button')
    const openedEnvPopover =
      Number(await control.command('getElementCount', envPopover, { visible: true })) === 0
    if (openedEnvPopover) {
      await control.command('clickWhenEnabled', envButton, { visible: true, timeoutMs: uiTimeoutMs })
    }
    await control.command('waitFor', envPopover, {
      text: PEER_GIT_BRANCH,
      visible: true,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('waitFor', envPopover, {
      text: '+2',
      visible: true,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    const envText = await control.command('getText', envPopover)
    assert.equal(
      envText.includes('remote_control_disabled'),
      false,
      `Peer App conversation Environment panel must not fail with remote_control_disabled: ${envText}`
    )
    if (openedEnvPopover) {
      await control.command('clickWhenEnabled', envButton, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', envPopover, { visible: false, timeoutMs: uiTimeoutMs })
    }

    // 4. Open Machine A's ModelSelector: must show Machine B's Antigravity models (NOT empty state!)
    const trigger = await openModelMenu(control, uiTimeoutMs)
    const primaryOption = testId(`model-option-acp:${JSON.stringify([PEER_PROVIDER_ID, PEER_MODEL_PRIMARY])}`)
    const secondaryOption = testId(`model-option-acp:${JSON.stringify([PEER_PROVIDER_ID, PEER_MODEL_SECONDARY])}`)
    const advancedToggle = testId('model-advanced-toggle')
    if (
      Number(await control.command('getElementCount', primaryOption, { visible: true })) === 0 &&
      Number(await control.command('getElementCount', advancedToggle, { visible: true })) === 1
    ) {
      await control.command('clickWhenEnabled', advancedToggle)
    }
    await control.command('waitFor', primaryOption, { timeoutMs: workbenchReadyTimeoutMs })
    await control.command('scrollIntoView', primaryOption)
    await control.command('waitFor', primaryOption, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('waitFor', secondaryOption, { timeoutMs: uiTimeoutMs })
    await control.command('scrollIntoView', secondaryOption)
    await control.command('waitFor', secondaryOption, { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', testId('model-selector-empty-state'))),
      0,
      'Machine A must not render the local empty model state when Machine B models are available'
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `${testId('model-selector-menu')} [data-testid^="model-option-"]:not([data-model-provider-id="${PEER_PROVIDER_ID}"])`
        )
      ),
      0,
      'Machine A local Codex models must not leak into Machine B Antigravity model selector'
    )

    // 5. Switch to Machine B's second Antigravity model, send a follow-up from Machine A,
    //    and verify true same-thread ACP session continuation (same sessionId, single session/new).
    await control.command('clickWhenEnabled', secondaryOption, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', testId('model-switch-warning-dialog'), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', testId('model-switch-warning-confirm-button'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', testId('model-switch-warning-dialog'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    await closeModelMenu(control, trigger)
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PEER_FOLLOWUP_PROMPT })
    await control.command('clickWhenEnabled', testId('send-message-button'), {
      timeoutMs: uiTimeoutMs,
    })
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} ${testId('message-assistant')}`,
      {
        text: `PEER_ACP_REPLY[${PEER_MODEL_SECONDARY}]: ${PEER_FOLLOWUP_PROMPT}`,
        timeoutMs: workbenchReadyTimeoutMs,
      }
    )

    const debugAfterFollowup = JSON.parse(
      await control.command('getWorkbenchDebugSnapshot', 'body')
    )
    assert.equal(
      debugAfterFollowup.workbench?.currentRuntimeTask?.taskId,
      remoteTaskId,
      'Follow-up must remain on the original remote taskId'
    )
    const continuedHandle = readPersistedRuntimeWorkTask(peerHome, remoteTaskId)?.runtime_handle
    assert.equal(
      continuedHandle?.executorSession?.sessionId,
      initialSessionId,
      'Follow-up from Machine A must continue on Machine B original ACP sessionId'
    )
    assert.equal(
      continuedHandle?.executorSession?.modelId,
      PEER_MODEL_SECONDARY,
      'Machine B persisted ACP session must record the switched secondary model'
    )
    assert.equal(continuedHandle?.providerInstanceId, PEER_PROVIDER_ID)

    const conversationTrace = (await readAcpTrace(peerTracePath)).slice(
      traceCountBeforeConversation
    )
    const sessionNewEvents = conversationTrace.filter(entry => entry.method === 'session/new')
    assert.equal(
      sessionNewEvents.length,
      1,
      `Expected exactly one conversation session/new across both turns, got: ${JSON.stringify(conversationTrace)}`
    )
    assert.equal(sessionNewEvents[0].sessionId, initialSessionId)
    assert.ok(
      conversationTrace.some(
        entry =>
          entry.method === 'session/load' &&
          entry.sessionId === initialSessionId &&
          entry.found === true
      ),
      `Expected session/load on original ${initialSessionId}: ${JSON.stringify(conversationTrace)}`
    )
    assert.ok(
      conversationTrace.some(
        entry =>
          entry.method === 'session/set_model' &&
          entry.sessionId === initialSessionId &&
          entry.modelId === PEER_MODEL_SECONDARY &&
          entry.found === true
      ),
      `Expected session/set_model on ${initialSessionId} to ${PEER_MODEL_SECONDARY}: ${JSON.stringify(conversationTrace)}`
    )
    const promptEvents = conversationTrace.filter(entry => entry.method === 'session/prompt')
    assert.equal(
      promptEvents.length,
      2,
      `Expected exactly two session/prompt turns, got: ${JSON.stringify(conversationTrace)}`
    )
    assert.equal(promptEvents[0].sessionId, initialSessionId)
    assert.equal(promptEvents[0].modelId, PEER_MODEL_PRIMARY)
    assert.ok(promptEvents[0].promptText.includes(PEER_INITIAL_PROMPT))
    assert.equal(promptEvents[1].sessionId, initialSessionId)
    assert.equal(promptEvents[1].modelId, PEER_MODEL_SECONDARY)
    assert.ok(promptEvents[1].promptText.includes(PEER_FOLLOWUP_PROMPT))

    const continuedTranscriptAck = await rpc(
      'runtime.tasks.transcript',
      { taskId: remoteTaskId },
      peerRoute
    )
    assert.equal(continuedTranscriptAck.ok, true, JSON.stringify(continuedTranscriptAck.error))
    const continuedTranscript = JSON.stringify(decode(continuedTranscriptAck.result))
    assert.ok(continuedTranscript.includes(PEER_INITIAL_PROMPT))
    assert.ok(continuedTranscript.includes(`PEER_ACP_REPLY[${PEER_MODEL_PRIMARY}]`))
    assert.ok(continuedTranscript.includes(PEER_FOLLOWUP_PROMPT))
    assert.ok(
      continuedTranscript.includes(`PEER_ACP_REPLY[${PEER_MODEL_SECONDARY}]: ${PEER_FOLLOWUP_PROMPT}`)
    )

    // 6a. Remove Antigravity on Machine B while keeping remoteTaskAccess enabled:
    //     Machine A must render the device-scoped empty state with retry instead of
    //     misleadingly prompting local sign-in or leaking Machine A's local Codex models.
    await stopProcessGroup(peerExecutor)
    peerExecutor = null
    const removedProvider = await requestFixtureExecutor({
      binary: cloud.executorBinary,
      configPath: join(peerHome, 'peer-provider-remove.json'),
      env: {
        ...basePeerEnv,
        WEGENT_BACKEND_URL: '',
        WEGENT_SOCKET_URL: '',
        WEGENT_AUTH_TOKEN: '',
        WEGENT_EXECUTOR_LOG_FILE: `${label}-remove-runtime.log`,
      },
      logPath: peerSetupLogPath,
      method: 'runtime.runner.acp_provider.remove',
      params: { id: PEER_PROVIDER_ID },
      timeoutMs: workbenchReadyTimeoutMs,
    })
    assert.equal(removedProvider.removed, true, 'Machine B did not remove its Antigravity provider')
    peerExecutor = await spawnPeer()
    await until(
      async () =>
        (await cloud.devices()).find(
          device =>
            device.device_type === 'app' &&
            device.app_device_id === peerDeviceId &&
            device.status === 'online' &&
            device.runtime_features?.remoteTaskAccess?.enabled === true
        ),
      Boolean,
      'Machine B did not reconnect online after removing Antigravity',
      workbenchReadyTimeoutMs
    )
    await control.command('refreshRuntimeWork', 'body')
    const emptyTrigger = await openModelMenu(control, workbenchReadyTimeoutMs)
    await control.command('waitFor', testId('remote-model-catalog-empty-state'), {
      visible: true,
      timeoutMs: workbenchReadyTimeoutMs,
    })
    await control.command('waitFor', testId('remote-model-catalog-retry'), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', testId('model-selector-login-cloud'))),
      0,
      'Remote device model picker empty state must not show the local Wegent sign-in prompt'
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `${testId('model-selector-menu')} [data-testid^="model-option-"]`
        )
      ),
      0,
      'Machine A local models must not leak into an empty remote Antigravity model picker'
    )
    await closeModelMenu(control, emptyTrigger)

    // 6b. Revoke remoteTaskAccess on Machine B and verify RPC rejection (catalog + workspace read)
    //     and live UI composer disable.
    await stopProcessGroup(peerExecutor)
    peerExecutor = null
    await writeFile(join(peerHome, 'remote-task-access.json'), JSON.stringify({ enabled: false }))
    peerExecutor = await spawnPeer()
    await until(
      async () =>
        (await cloud.devices()).find(
          device =>
            device.device_type === 'app' &&
            device.app_device_id === peerDeviceId &&
            device.status === 'online' &&
            device.runtime_features?.remoteTaskAccess?.enabled === false
        ),
      Boolean,
      'Machine B did not advertise revoked remoteTaskAccess',
      workbenchReadyTimeoutMs
    )
    const revokedCatalog = await rpc('runtime.runner.catalog', { includeCodex: true }, peerRoute)
    assert.equal(revokedCatalog.ok, false, 'Revoked peer must reject runtime.runner.catalog')
    assert.equal(
      revokedCatalog.error?.code,
      'remote_control_disabled',
      'Revoked peer must return remote_control_disabled for runtime.runner.catalog'
    )
    const revokedWorkspaceRead = await rpc(
      'runtime.workspace.read',
      {
        root: remoteWorkspacePath,
        path: remoteWorkspacePath,
        taskId: remoteTaskId,
        commandKey: 'git_branch',
      },
      peerRoute
    )
    assert.equal(revokedWorkspaceRead.ok, false, 'Revoked peer must reject runtime.workspace.read')
    assert.equal(revokedWorkspaceRead.error?.code, 'remote_control_disabled')
    await control.command('refreshRuntimeWork', 'body')
    await control.command(
      'waitFor',
      `${ACTIVE_WORKBENCH_SELECTOR} ${testId('model-selector-button')}[disabled]`,
      { timeoutMs: workbenchReadyTimeoutMs }
    )

    // 7. Return to a local new chat on Machine A and verify Machine A's own models remain intact.
    await control.command('click', testId('new-chat-button'))
    await control.command('waitFor', ACTIVE_COMPOSER_SELECTOR, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const localTrigger = await openModelMenu(control, uiTimeoutMs)
    const anyModelOption = `${testId('model-selector-menu')} [data-testid^="model-option-"]`
    if (
      Number(await control.command('getElementCount', anyModelOption)) === 0 &&
      Number(await control.command('getElementCount', advancedToggle, { visible: true })) === 1
    ) {
      await control.command('clickWhenEnabled', advancedToggle)
    }
    await control.command('waitFor', anyModelOption, { timeoutMs: uiTimeoutMs })
    assert.equal(
      Number(await control.command('getElementCount', testId('remote-model-catalog-empty-state'))),
      0,
      'Returning to Machine A local chat must restore the local model catalog'
    )
    assert.ok(
      Number(await control.command('getElementCount', anyModelOption)) > 0,
      'Machine A local chat must still list local/cloud models after viewing a revoked remote device'
    )
    await closeModelMenu(control, localTrigger)
  } finally {
    if (peerExecutor) {
      await stopProcessGroup(peerExecutor).catch(() => undefined)
    }
  }
}
