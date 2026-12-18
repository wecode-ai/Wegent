import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { requestFixtureExecutor } from './fixture-executor-stdio.mjs'
import { until } from './plugin-regression-fixture.mjs'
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

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const windowsQuote = value => `"${value.replaceAll('%', '%%')}"`

// Lightweight ACP protocol test CLI: simulates only the external model response while keeping
// Executor ACP transport, runner catalog, Socket.IO routing, Backend continuation, and Electron UI real.
const ACP_CLI_SCRIPT = `import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args[0] === 'acp') {
  const models = [
    { modelId: ${JSON.stringify(PEER_MODEL_PRIMARY)}, name: 'Gemini 4 Hydrogen (High)' },
    { modelId: ${JSON.stringify(PEER_MODEL_SECONDARY)}, name: 'Gemini 4 Carbon' },
  ]
  const sessionModels = new Map()
  let nextSession = 1
  const send = payload => process.stdout.write(JSON.stringify(payload) + '\\n')
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const req = JSON.parse(trimmed)
    if (req.method === 'initialize') {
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
      const sessionId = 'remote-antigravity-session-' + nextSession++
      const currentModelId = req.params?.modelId || models[0].modelId
      sessionModels.set(sessionId, currentModelId)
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
      const sessionId = req.params?.sessionId || 'remote-antigravity-session-1'
      const currentModelId = sessionModels.get(sessionId) || models[0].modelId
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          models: { currentModelId, availableModels: models },
        },
      })
      return
    }
    if (req.method === 'session/set_model') {
      const sessionId = req.params?.sessionId
      const modelId = req.params?.modelId
      if (sessionId && modelId) sessionModels.set(sessionId, modelId)
      send({ jsonrpc: '2.0', id: req.id, result: {} })
      return
    }
    if (req.method === 'session/prompt') {
      const sessionId = req.params?.sessionId || 'remote-antigravity-session-1'
      const activeModel = sessionModels.get(sessionId) || models[0].modelId
      const promptBlocks = Array.isArray(req.params?.prompt) ? req.params.prompt : []
      const text = promptBlocks
        .map(block => (typeof block?.text === 'string' ? block.text : ''))
        .join(' ')
      const reply = 'PEER_ACP_REPLY[' + activeModel + ']: ' + text.trim()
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

async function writeRemoteAcpLauncher(dir) {
  await mkdir(dir, { recursive: true })
  const scriptPath = join(dir, 'remote-antigravity-cli.mjs')
  await writeFile(scriptPath, ACP_CLI_SCRIPT, 'utf8')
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
 * Verify Machine A (without Antigravity login) viewing, switching models on, and continuing
 * an Antigravity conversation owned by Machine B (peer App installation with remoteTaskAccess),
 * plus clean remote_control_disabled degradation and local-device catalog isolation.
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
  const peerLogPath = join(resultDir, `${label}.log`)
  const peerSetupLogPath = join(resultDir, `${label}-setup.log`)
  const peerDeviceId = `wework-e2e-peer-antigravity-${process.pid}`
  const peerRuntimeInstanceId = `wework-e2e-peer-antigravity-inst-${process.pid}`

  await Promise.all([
    mkdir(peerCodexHome, { recursive: true }),
    mkdir(peerClaudeHome, { recursive: true }),
  ])
  const executable = await writeRemoteAcpLauncher(peerBinDir)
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

    // 2. Create a real Antigravity conversation on Machine B.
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
    assert.equal(createRes.ok, true, `Peer Antigravity create failed: ${await createRes.text()}`)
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

    // 3. On Machine A's real Electron UI (with NO local Antigravity login), open Machine B's conversation.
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

    // 5. Switch to Machine B's second Antigravity model and send a follow-up message from Machine A!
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

    // 6b. Revoke remoteTaskAccess on Machine B and verify both RPC rejection and live UI disable.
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
      await stopProcessGroup(peerExecutor)
    }
  }
}
