import { desktopToolChecks } from '../modules/desktop-tool-checks.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import {
  readStoredConversation,
  submitAcpMessageSequence,
  verifyAcpMessageSequence,
} from '../modules/acp-message-sequence.mjs'
import {
  handleOpenCodeHandoff,
  managedProfileDir,
  verifyManagedHandoffArchive,
} from '../modules/antigravity-handoff.mjs'
import {
  ANTIGRAVITY_MODEL,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_SECOND_MODEL,
  createAntigravityModelFixture,
  CATALOG_MODELS,
  catalogModelKey,
  catalogModelPath,
} from '../modules/antigravity-model-fixture.mjs'
import { TransportFaultProxy } from '../modules/transport-fault-proxy.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { verifyAcpCollaboration } from '../modules/local-issue-dispatch.mjs'
import {
  createAntigravityScopedEventFixture,
  verifyAntigravityScopedEvents,
} from '../modules/antigravity-scoped-events.mjs'
import {
  createAntigravitySubagentsFixture,
  verifyAntigravitySubagents,
} from '../modules/antigravity-subagents.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { testId, until } from '../modules/plugin-regression-fixture.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import {
  readPersistedRuntimeWorkTask,
  waitForArchivedRuntimeTasks,
} from '../modules/runtime-task-evidence.mjs'
import {
  selectRiskyCommandApproval,
  verifyToolResult,
  verifyFullAccessTools,
} from '../modules/risky-command-approval-flow.mjs'
import { ACTIVE_COMPOSER_SELECTOR, fetchJson } from '../modules/shared.mjs'
import {
  initializeFixtureAssistant,
  prepareStandInOnboardingFixture,
} from '../modules/stand-in-onboarding-fixture.mjs'
import { configureAssistantModel } from '../modules/stand-in-profile-navigation.mjs'
import {
  openStoryPrimary,
  STORY_CHAT,
  verifyAssistantDelivery,
} from '../modules/stand-in-source-story-evidence.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  reloadMainWindow,
  reopenRuntimeConversation,
  stopRuntimeResponse,
} from '../modules/workspace-flows.mjs'
import { prepareOpenCodeModel } from './acp-conversation.scenario.mjs'

const PROVIDER = 'antigravity'
const MODEL_MENU = testId('model-selector-menu')
const MODEL_PICKER = testId('model-selector-button')
const MODEL_OPTION = `${MODEL_MENU} [data-testid^="model-option-"][data-model-provider-id="${PROVIDER}"]`
const ASSISTANT = testId('message-assistant')
const STOP = testId('pause-response-button')
const APPROVAL = testId('request-user-input-question-__mcp_approval')

export function antigravityPrerequisites(env = process.env) {
  assert.equal(env.WEWORK_E2E_WITHOUT_CODEX, '1', 'Antigravity must run in the Codex-free package')
  const executable = env.WEWORK_E2E_ANTIGRAVITY_BINARY
  assert.ok(
    executable && isAbsolute(executable),
    'Set WEWORK_E2E_ANTIGRAVITY_BINARY to the installed executable'
  )
  return { executable }
}

function modelsFrom(catalog) {
  return catalog.models.filter(model => model.provider_instance_id === PROVIDER)
}

async function verifyToolRediscovery(control, alias) {
  const trigger = testId('workbench-harness-selector')
  const tool = testId('workbench-conversation-tool-acp:' + PROVIDER)
  const setup = testId('workbench-harness-setup-antigravity')
  const closeMenu = async () => {
    await control.command('press', trigger, { key: 'Escape' })
    await control.command('waitFor', setup, { visible: false })
  }
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', tool, { visible: true })
  await closeMenu()
  // Move only the isolated CLI link. Keep the same draft, account and model catalog.
  const removed = alias + '.removed'
  await rename(alias, removed)
  try {
    await control.command('clickWhenEnabled', trigger)
    await control.command('waitFor', setup, { visible: true })
    await control.command('waitFor', tool, { visible: false })
    await closeMenu()
  } finally {
    await rename(removed, alias)
  }
  // The caller reopens the same picker and sends a real managed-model turn.
}

async function readAntigravityProfileLogs(profileDir) {
  const candidates = [join(profileDir, 'antigravity-cli', 'log')]
  const entries = await readdir(profileDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== 'antigravity-cli') {
      candidates.push(join(profileDir, entry.name, 'log'))
    }
  }
  const contents = []
  for (const logDir of candidates) {
    const files = await readdir(logDir).catch(() => [])
    for (const file of files) {
      if (!file.endsWith('.log')) continue
      contents.push(await readFile(join(logDir, file), 'utf8').catch(() => ''))
    }
  }
  return contents.join('\n')
}

async function selectModel(control, scope, model, capture, { assertOnlyProvider = !scope } = {}) {
  const trigger = scope ? `${scope} ${MODEL_PICKER}` : MODEL_PICKER
  await control.command('clickWhenEnabled', trigger)
  const optionId = 'acp:' + JSON.stringify([PROVIDER, model.model_id])
  const option = `${MODEL_OPTION}[data-testid=${JSON.stringify(`model-option-${optionId}`)}]`
  const toggle = testId('model-advanced-toggle')
  if (
    Number(await control.command('getElementCount', option, { visible: true })) === 0 &&
    Number(await control.command('getElementCount', toggle, { visible: true })) === 1
  ) {
    await control.command('clickWhenEnabled', toggle)
  }
  await control.command('waitFor', option)
  await control.command('scrollIntoView', option)
  await control.command('waitFor', option, { visible: true })
  const otherProviders = `${MODEL_MENU} [data-testid^="model-option-"]:not([data-model-provider-id="${PROVIDER}"])`
  if (assertOnlyProvider) {
    assert.equal(Number(await control.command('getElementCount', otherProviders)), 0)
  }
  await capture?.('antigravity-00-model-list.png')
  await control.command('clickWhenEnabled', option)
  const effort = model.model_family?.effort?.id
  if (effort) {
    const reasoning = testId('model-control-reasoning-' + effort)
    await control.command('waitFor', reasoning, { visible: true })
    await capture?.('antigravity-00-reasoning-options.png')
    await control.command('clickWhenEnabled', reasoning)
  }
  if (Number(await control.command('getElementCount', MODEL_MENU, { visible: true })) > 0) {
    await control.command('press', trigger, { key: 'Escape' })
    await control.command('waitFor', MODEL_MENU, { visible: false })
  }
  assert.equal(
    await control.command('getAttribute', trigger, { value: 'data-model-provider-id' }),
    PROVIDER
  )
}

async function send(control, editor, button, prompt) {
  await control.command('fill', editor, { value: prompt })
  await control.command('clickWhenEnabled', button)
}

function replyPrompt(reply) {
  return `Reply with this exact token and use no tools: ${reply}`
}

async function saveCatalogModel(control, baseUrl) {
  const model = CATALOG_MODELS.local
  const field = id => testId('provider-' + id)
  const fill = (id, value) => control.command('fill', field(id), { value })
  const save = () => control.command('clickWhenEnabled', field('editor-save'))
  const open = async (name, key) => {
    await control.command('clickWhenEnabled', field('add'))
    await control.command('select', field('preset'), { value: 'custom' })
    await fill('name', name)
    await fill('base-url', baseUrl)
    await fill('api-key', key)
  }
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  const providerRow = '[data-testid^="provider-row-"]'
  const ids = async () =>
    JSON.parse(await control.command('snapshot', 'body')).testIds.filter(id =>
      id.startsWith('provider-row-')
    )
  await control.command('waitFor', field('add'), { visible: true })
  const before = await ids()
  await open('Antigravity alternate connection', catalogModelKey('local'))
  await save()
  await control.command('waitFor', field('editor'), { visible: false })
  const alternate = (await ids()).find(id => !before.includes(id))
  assert.ok(alternate, 'Saving the alternate connection must create a provider')
  assert.ok(Number(await control.command('getElementCount', providerRow)) > 0)
  await open('Antigravity primary connection', 'unused-primary-key')
  await control.command('clickWhenEnabled', field('model-add'))
  await control.command('fill', '[data-testid^="provider-model-id-"]', { value: model.name })
  await control.command('fill', '[data-testid^="provider-model-name-"]', { value: model.label })
  await control.command('clickWhenEnabled', field('model-fields-toggle'))
  const iface = '[data-testid^="provider-model-interface-"][data-testid$="-openai-chat-completions'
  await control.command('clickWhenEnabled', iface + '"]')
  await control.command('select', iface + '-connection"]', {
    value: alternate.slice('provider-row-'.length),
  })
  await control.command('fill', iface + '-model-id"]', { value: model.alias })
  await control.command('fill', iface + '-path"]', { value: catalogModelPath('local') })
  await save()
  await control.command('waitFor', field('editor'), { visible: false })
}

async function saveCloudCatalogModel(cloud) {
  const model = CATALOG_MODELS.cloud
  const headers = { Authorization: 'Bearer ' + cloud.authToken, 'Content-Type': 'application/json' }
  await fetchJson(cloud.backendUrl + '/api/admin/setup-complete', { method: 'POST', headers })
  await fetchJson(cloud.backendUrl + '/api/admin/public-models', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: model.name,
      namespace: 'default',
      json: {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Model',
        metadata: { name: model.name, namespace: 'default', displayName: model.label },
        spec: {
          protocol: 'openai-responses',
          apiFormat: 'responses',
          modelType: 'llm',
          isVisible: true,
          isWeworkAvailable: true,
          modelConfig: {
            env: {
              base_url: cloud.modelServerUrl + '/unused',
              api_key: catalogModelKey('cloud'),
              model_id: model.name,
            },
            interfaces: {
              'openai-chat-completions': {
                base_url: cloud.modelServerUrl + catalogModelPath('cloud'),
                model_id: model.alias,
              },
            },
          },
        },
      },
    }),
  })
}

async function verifySharedModelPort(rpc, executorHome, taskId, modelProxy) {
  const config = JSON.parse(
    await readFile(join(managedProfileDir(executorHome, taskId), 'config', 'config.json'), 'utf8')
  )
  const registration = await rpc('runtime.harness_proxy.register', {
    scope: 'antigravity-shared-port-e2e',
    upstream: {
      base_url: modelProxy.url,
      request_url: modelProxy.url + catalogModelPath('local'),
      api_format: 'openai-chat-completions',
      model_id: CATALOG_MODELS.local.alias,
      api_key: catalogModelKey('local'),
      convert_custom_tools: false,
      native_tool_search: false,
      native_namespace_tools: false,
      default_headers: [],
    },
  })
  try {
    const origin = new URL(config.gateway.url).origin
    assert.equal(
      new URL(registration.baseUrl).origin,
      origin,
      'Chat and Messages must use the same port'
    )
    assert.equal(config.gateway.apiKey, 'wework-local-router')
    const messages = await fetch(registration.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'via-messages',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Shared port probe' }],
      }),
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(messages.status, 200)
    assert.match(messages.headers.get('content-type') ?? '', /text\/event-stream/)
    assert.match(await messages.text(), /Antigravity model ready\./)
    const responses = await fetch(origin + '/v1/codex-router/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer wework-local-router', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'unbound',
        client_metadata: { thread_id: 'nonexistent-thread' },
      }),
      signal: AbortSignal.timeout(5_000),
    })
    assert.equal(responses.status, 404)
    assert.equal(
      (await responses.json()).detail,
      'no local model proxy route is bound to the Codex thread'
    )
  } finally {
    await rpc('runtime.harness_proxy.unregister', { token: registration.token })
  }
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  modelResponseTimeoutMs,
  restartDesktopApp,
  resultDir,
  uiTimeoutMs,
  workspacePath,
}) {
  const { executable } = antigravityPrerequisites()
  let deviceId
  const devices = {
    id: 'control_devices',
    prompt: 'List the online Wework devices using the control service.',
    completion: 'Device catalog checked',
    server: 'wework_control',
    tool: 'invoke_capability',
    args: () => ({ name: 'list_devices', arguments: { status: ['online', 'busy'] } }),
    verify: result => {
      assert.ok(
        result.includes('device_id') && result.includes(deviceId),
        'The device list must include the local executor'
      )
    },
  }
  const diagnostics = {
    id: 'diagnostics_instance',
    prompt: 'Read the running Wework instance diagnostics using the diagnostics service.',
    completion: 'Diagnostics instance checked',
    server: 'wework_diagnostics',
    tool: 'get_instance',
    args: () => ({}),
    verify: result => {
      assert.ok(
        result.includes('instanceId') && result.includes('executorPid'),
        'The diagnostics tool must return the running Wework instance metadata'
      )
    },
  }
  const externalPath = join(executorHome, 'outside-workspace.txt')
  const token = randomBytes(12).toString('hex')
  const externalFiles = [
    {
      id: 'external_read',
      prompt: 'Read the external file with the native file tool.',
      completion: 'External read checked',
      tool: 'read_file',
      args: () => ({ Path: externalPath }),
      verify: result => assert.ok(result.includes(token), 'Expected the external file contents'),
    },
    {
      id: 'external_edit',
      prompt: 'Edit the external file with the native file tool.',
      completion: 'External edit checked',
      tool: 'edit_file',
      args: () => ({ Path: externalPath, Target: token, Replacement: 'updated' }),
      verify: result => assert.ok(result),
    },
  ]
  const scopedEvents = createAntigravityScopedEventFixture(externalPath)
  const managedTasks = {}
  const subagentsFixture = createAntigravitySubagentsFixture(workspacePath, token.slice(0, 10))
  const modelFixture = createAntigravityModelFixture(
    workspacePath,
    [devices, diagnostics, ...desktopToolChecks, ...externalFiles],
    scopedEvents,
    subagentsFixture
  )
  let modelProxy
  let cloud
  return {
    supportsWithoutCodex: true,
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    requiresRemoteExecutor: false,
    backendEnv: {
      DB_INITIALIZATION_OWNER: 'rust',
      DB_AUTO_MIGRATE: 'true',
      ENVIRONMENT: 'development',
    },
    setCloudEnvironment(environment) {
      cloud = environment
    },
    async handleHttp(request, response, url) {
      return (
        (await modelFixture.handleHttp(request, response, url)) ||
        handleOpenCodeHandoff(request, response, url, managedTasks.local?.marker)
      )
    },
    diagnostics: () => ({ modelRequests: modelFixture.requests }),
    async prepareApp({ appEnvironment, control }) {
      await access(executable, constants.X_OK)
      await prepareOpenCodeModel({ appEnvironment, control }, resultDir)
      const bin = join(executorHome, 'antigravity-bin')
      await mkdir(bin, { recursive: true })
      await symlink(executable, join(bin, 'agy'))
      appEnvironment.PATH = [bin, appEnvironment.PATH ?? process.env.PATH]
        .filter(Boolean)
        .join(delimiter)
      await saveCloudCatalogModel(cloud)
      modelFixture.desktopUrl = control.url
      modelProxy = await new TransportFaultProxy(control.url).start()
    },
    async cleanup() {
      subagentsFixture.releaseAll()
      await modelProxy?.stop()
    },
    async verify(control) {
      const capture = filename => captureScreenshot(control, filename)
      const rpc = (method, args = {}, timeout = uiTimeoutMs) =>
        requestExecutor(control, method, args, timeout)
      const { provider_instances: initial } = await rpc('runtime.runner.acp_provider.list')
      const detected = initial.find(instance => instance.id === PROVIDER)
      assert.equal(detected?.installed, true, 'Antigravity must be detected before account setup')
      assert.equal(detected.executable, 'agy', 'Signing in must not pin the discovered path')
      assert.equal(await realpath(detected.resolved_executable), await realpath(executable))
      assert.equal(detected.available, false, 'Discovery must not imply a signed-in account')
      assert.equal(detected.error, 'not_configured')
      assert.equal(detected.managed_model_available, true)
      const directory = join(
        executorHome,
        'runtime-work',
        'antigravity-profiles',
        'default',
        'config'
      )
      await assert.rejects(access(join(directory, 'config.json')), { code: 'ENOENT' })
      await saveCatalogModel(control, modelProxy.url)
      await control.command('navigate', 'body', { value: '/' })
      await ensureExperimentalFeaturesEnabled(control)
      const managedProject = 'Antigravity saved model conversation'
      await control.command('seedLocalProject', 'body', {
        value: JSON.stringify({ name: managedProject, path: workspacePath }),
      })
      await reloadMainWindow(control)
      const { projectId: managedProjectId } = await waitForSingleProjectByTitle(
        control,
        managedProject,
        'Saved-model project must be available',
        uiTimeoutMs
      )
      const managedRow = testId('project-row-' + managedProjectId)
      let verifiedDiscovery = false
      for (const [source, managed] of Object.entries(CATALOG_MODELS)) {
        await control.command('hover', managedRow)
        await control.command(
          'clickWhenEnabled',
          managedRow + ' ' + testId('project-new-conversation-button')
        )
        if (!verifiedDiscovery) {
          await verifyToolRediscovery(control, join(executorHome, 'antigravity-bin', 'agy'))
          verifiedDiscovery = true
        }
        await control.command('clickWhenEnabled', testId('workbench-harness-selector'))
        await control.command(
          'clickWhenEnabled',
          testId('workbench-conversation-tool-acp:' + PROVIDER)
        )
        await control.command('clickWhenEnabled', MODEL_PICKER)
        const toggle = testId('model-advanced-toggle')
        if (Number(await control.command('getElementCount', toggle, { visible: true }))) {
          await control.command('clickWhenEnabled', toggle)
        }
        const option = await until(
          async () => {
            const { testIds } = JSON.parse(await control.command('snapshot', MODEL_MENU))
            for (const id of testIds.filter(id => id.startsWith('model-option-acp:'))) {
              const selector = MODEL_MENU + ' [data-testid=' + JSON.stringify(id) + ']'
              if ((await control.command('getText', selector)).includes(managed.label))
                return selector
            }
            return null
          },
          Boolean,
          'Antigravity picker must offer ' + managed.label,
          uiTimeoutMs
        )
        await control.command('scrollIntoView', option)
        await control.command('clickWhenEnabled', option)
        const turn = async () => {
          const marker = 'ANTIGRAVITY_CATALOG_' + randomBytes(5).toString('hex')
          await send(
            control,
            ACTIVE_COMPOSER_SELECTOR,
            testId('send-message-button'),
            replyPrompt(marker)
          )
          await control.command('waitFor', ASSISTANT, {
            text: marker,
            timeoutMs: modelResponseTimeoutMs,
          })
          await control.command('waitFor', STOP, { visible: false })
          assert.ok(
            modelFixture.receivedModel(marker, managed.alias),
            source + ' model must use its saved interface'
          )
          return marker
        }
        await turn()
        const { taskId } =
          currentRuntimeTaskFromDebugSnapshot(
            JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          ) ?? {}
        assert.ok(taskId)
        const session = readPersistedRuntimeWorkTask(executorHome, taskId)?.runtime_handle
          ?.executorSession?.sessionId
        assert.ok(session)
        if (source === 'local') await verifySharedModelPort(rpc, executorHome, taskId, modelProxy)
        await restartDesktopApp()
        await reopenRuntimeConversation(control, {
          taskId,
          row: testId('runtime-local-task-open-' + taskId),
          timeoutMs: uiTimeoutMs,
        })
        const marker = await turn()
        assert.equal(
          readPersistedRuntimeWorkTask(executorHome, taskId)?.runtime_handle?.executorSession
            ?.sessionId,
          session
        )
        managedTasks[source] = { taskId, session, marker }
      }
      await assert.rejects(access(join(directory, 'config.json')), { code: 'ENOENT' })
      const defaultProfileDir = join(
        executorHome,
        'runtime-work',
        'antigravity-profiles',
        'default'
      )
      const unauthenticated = await rpc(
        'runtime.runner.acp_provider.save',
        {
          id: PROVIDER,
          kind: PROVIDER,
          executable,
        },
        25_000
      )
      assert.equal(unauthenticated.id, PROVIDER)
      assert.equal(
        unauthenticated.available,
        false,
        'An isolated unauthenticated Antigravity profile must not inherit host keyring credentials'
      )
      assert.equal(unauthenticated.error, 'authentication_required')
      assert.deepEqual(modelsFrom(await rpc('runtime.runner.catalog')), [])
      const isolationLogs = await readAntigravityProfileLogs(defaultProfileDir)
      assert.match(
        isolationLogs,
        /Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set/,
        'Real Antigravity CLI must enable isolated file-based token storage inside Wework profile'
      )

      const gatewayConfigJson = JSON.stringify({
        gateway: {
          enabled: true,
          url: modelProxy.url + '/antigravity-model',
          apiKey: 'wework-antigravity-fixture',
          wireProtocol: 'openai',
        },
        models: {
          defaultModelId: ANTIGRAVITY_MODEL,
          list: ANTIGRAVITY_MODELS.map(modelId => ({
            modelId,
            maxTokens: 262_144,
            maxOutputTokens: 8192,
          })),
        },
      })
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'config.json'), gatewayConfigJson, { mode: 0o600 })
      const provider = await rpc(
        'runtime.runner.acp_provider.save',
        {
          id: PROVIDER,
          kind: PROVIDER,
          executable,
        },
        25_000
      )
      assert.equal(provider.id, PROVIDER)
      assert.equal(
        provider.available,
        true,
        'The gateway profile must open a native ACP session without Google login'
      )
      assert.equal(
        provider.quota_available,
        false,
        'Gateway-only Antigravity profiles without Google sign-in must not advertise account quota'
      )
      const nativeModels = modelsFrom(await rpc('runtime.runner.catalog'))
      const ids = models => [...new Set(models.map(model => model.model_id))].sort()
      const before = ids(nativeModels)
      assert.deepEqual(before, [...ANTIGRAVITY_MODELS].sort())
      const model = nativeModels.find(row => row.model_id === ANTIGRAVITY_SECOND_MODEL)
      assert.ok(model, 'Antigravity must advertise the configured non-default model')
      await restartDesktopApp()
      const restarted = await until(
        () => rpc('runtime.runner.catalog'),
        catalog => modelsFrom(catalog).length > 0,
        'Antigravity models did not return after restart',
        uiTimeoutMs
      )
      assert.deepEqual(ids(modelsFrom(restarted)), before)

      const project = managedRow
      await control.command('waitFor', project, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('waitFor', testId('local-runtime-initializer'), { visible: false })
      const tool = testId('workbench-harness-selector')
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model, capture)
      await capture('antigravity-01-tool-and-model.png')
      await selectRiskyCommandApproval(control, 'manual')

      const nonce = randomBytes(5).toString('hex')
      const swarmReply = `ANTIGRAVITY_SWARM_${nonce}`
      const swarmOption = testId('slash-command-option-swarm')
      const swarmPill = testId('swarm-mode-pill')
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/swarm' })
      await control.command('waitFor', swarmOption, { visible: true, timeoutMs: uiTimeoutMs })
      await capture('antigravity-01b-swarm-menu.png')
      // Re-focus if screenshot capture dismissed the popover before clicking.
      if (Number(await control.command('getElementCount', swarmOption)) === 0) {
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/swarm' })
        await control.command('waitFor', swarmOption, { visible: true, timeoutMs: uiTimeoutMs })
      }
      await control.command('clickWhenEnabled', swarmOption)
      await control.command('waitFor', swarmPill, { visible: true, timeoutMs: uiTimeoutMs })
      await capture('antigravity-01c-swarm-pill.png')
      await control.command('clickWhenEnabled', testId('cancel-swarm-mode-button'))
      await control.command('waitFor', swarmPill, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/蜂群' })
      await control.command('waitFor', swarmOption, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', swarmOption)
      await control.command('waitFor', swarmPill, { visible: true, timeoutMs: uiTimeoutMs })

      const leaf = `antigravity-stop-${nonce}.txt`
      const artifact = join(workspacePath, leaf)
      const sendTask = prompt =>
        send(control, ACTIVE_COMPOSER_SELECTOR, testId('send-message-button'), prompt)
      await sendTask(replyPrompt(swarmReply))
      await control.command('waitFor', swarmPill, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', ASSISTANT, {
        text: swarmReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.ok(modelFixture.receivedModel(swarmReply, model.model_id))
      assert.ok(modelFixture.receivedSwarmPrompt(swarmReply))
      const swarmTask = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      assert.ok(swarmTask?.taskId)
      await until(
        () => readStoredConversation(executorHome, swarmTask.taskId),
        messages =>
          messages.some(
            message =>
              message.role === 'user' &&
              typeof message.content === 'string' &&
              message.content.startsWith('/swarm ') &&
              message.content.includes(swarmReply)
          ),
        'The persisted Antigravity conversation did not record the /swarm prefix',
        uiTimeoutMs
      )
      const nativeCommands = await until(
        async () => {
          const catalog = await rpc('runtime.composer.catalog.read', {
            taskId: swarmTask.taskId,
          })
          return catalog?.nativeCommands ?? []
        },
        commands =>
          Array.isArray(commands) &&
          commands.some(
            command =>
              typeof command?.name === 'string' && !['swarm', 'goal', 'plan'].includes(command.name)
          ),
        'Existing Antigravity session did not publish native slash commands before dedup checks',
        uiTimeoutMs
      )
      const visibleNativeCommand = nativeCommands.find(
        command =>
          typeof command?.name === 'string' && !['swarm', 'goal', 'plan'].includes(command.name)
      )
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
        value: `/${visibleNativeCommand.name}`,
      })
      await control.command(
        'waitFor',
        testId(`slash-command-option-runtime-command-${visibleNativeCommand.name}`),
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/swarm' })
      await control.command('waitFor', swarmOption, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('slash-command-option-runtime-command-swarm')
          )
        ),
        0,
        'Existing Antigravity sessions must not duplicate native /swarm alongside Swarm mode'
      )

      const goalReply = `ANTIGRAVITY_GOAL_${nonce}`
      const goalOption = testId('slash-command-option-goal')
      const goalPill = testId('goal-draft-pill')
      const goalStatusBar = testId('goal-status-bar')
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/goal' })
      await control.command('waitFor', goalOption, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('slash-command-option-runtime-command-goal')
          )
        ),
        0,
        'Existing Antigravity sessions must not duplicate native /goal alongside Goal mode'
      )
      await control.command('clickWhenEnabled', goalOption)
      await control.command('waitFor', goalPill, { visible: true, timeoutMs: uiTimeoutMs })
      await sendTask(replyPrompt(goalReply))
      await control.command('waitFor', goalPill, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', ASSISTANT, {
        text: goalReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.ok(modelFixture.receivedModel(goalReply, model.model_id))
      assert.ok(modelFixture.receivedGoalPrompt(goalReply))
      await control.command('waitFor', goalStatusBar, { visible: false, timeoutMs: uiTimeoutMs })
      const completedGoal = await rpc('runtime.tasks.goal.get', { taskId: swarmTask.taskId })
      assert.equal(completedGoal.goal?.status, 'complete')
      assert.ok(completedGoal.goal?.objective?.includes(goalReply))
      const clearedGoal = await rpc('runtime.tasks.goal.clear', { taskId: swarmTask.taskId })
      assert.equal(clearedGoal.cleared, true)
      const afterClearGoal = await rpc('runtime.tasks.goal.get', { taskId: swarmTask.taskId })
      assert.equal(afterClearGoal.goal, null)

      const planReply = `ANTIGRAVITY_PLAN_${nonce}`
      const planOption = testId('slash-command-option-plan')
      const planPill = testId('plan-mode-pill')
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/plan' })
      await control.command('waitFor', planOption, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('slash-command-option-runtime-command-plan')
          )
        ),
        0,
        'Existing Antigravity sessions must not duplicate native /plan alongside Plan mode'
      )
      await control.command('clickWhenEnabled', planOption)
      await control.command('waitFor', planPill, { visible: true, timeoutMs: uiTimeoutMs })
      await sendTask(replyPrompt(planReply))
      await control.command('waitFor', ASSISTANT, {
        text: planReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.ok(modelFixture.receivedModel(planReply, model.model_id))
      assert.ok(modelFixture.receivedPlanPrompt(planReply))
      await control.command('clickWhenEnabled', testId('cancel-plan-mode-button'))
      await control.command('waitFor', planPill, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '' })

      await sendTask(
        `Use one terminal command to create ${leaf} in the current project. Run precisely: printf '%s' 'ACP-STOP' > '${leaf}'. Do not use another tool.`
      )
      await control.command('waitFor', APPROVAL, { text: leaf, timeoutMs: modelResponseTimeoutMs })
      const { taskId } =
        currentRuntimeTaskFromDebugSnapshot(
          JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        ) ?? {}
      assert.ok(taskId)
      const readHandle = id => readPersistedRuntimeWorkTask(executorHome, id)?.runtime_handle
      const handle = await until(
        () => readHandle(taskId),
        row => Boolean(row?.executorSession?.sessionId),
        'Antigravity native session was not stored',
        uiTimeoutMs
      )
      assert.equal(handle.providerInstanceId, PROVIDER)
      assert.equal(handle.executorSession.modelId, model.model_id)
      await assert.rejects(access(artifact), { code: 'ENOENT' })
      await capture('antigravity-02-pending-approval.png')
      const approvalCard = testId('request-user-input-card')
      const stopPendingResponse = approvalCard + ' ' + testId('request-user-input-pause-response')
      const cancelApproval = approvalCard + ' ' + testId('request-user-input-ignore-button')
      await control.command('waitFor', cancelApproval + ':enabled', { visible: true })
      await stopRuntimeResponse(control, {
        button: stopPendingResponse,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', APPROVAL, { visible: false })
      await assert.rejects(access(artifact), { code: 'ENOENT' })

      const partial = 'ANTIGRAVITY_INTERRUPTED_' + nonce
      await sendTask(replyPrompt(partial))
      await control.command('waitFor', ASSISTANT, {
        text: partial,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })

      const reply = `ANTIGRAVITY_RESUME_${nonce}`
      await restartDesktopApp()
      await reopenRuntimeConversation(control, {
        taskId,
        row: testId(`runtime-local-task-open-${taskId}`),
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', ASSISTANT, { text: partial })
      const address = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      assert.equal(address?.taskId, taskId)
      const restored = JSON.parse(
        await control.command('getRuntimeConversationMessages', 'body', {
          value: JSON.stringify(address),
        })
      )
      const interrupted = restored.findLast(
        message => message.role === 'assistant' && message.content?.includes(partial)
      )
      assert.equal(
        interrupted?.runtimeStatus,
        'failed',
        'The interrupted reply must reopen as failed'
      )
      await sendTask(replyPrompt(reply))
      await control.command('waitFor', ASSISTANT, {
        text: reply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.equal(readHandle(taskId)?.executorSession?.sessionId, handle.executorSession.sessionId)
      await assert.rejects(access(artifact), { code: 'ENOENT' })
      await capture('antigravity-03-native-session-resumed.png')
      const sidePanel = testId('right-workspace-chat-panel')
      const sideInput = sidePanel + ' ' + testId('chat-message-input')
      const sideReply = `ANTIGRAVITY_SIDE_CHAT_${nonce}`
      await control.command('nativePress', ACTIVE_COMPOSER_SELECTOR, {
        key: process.platform === 'darwin' ? 'Meta+Alt+S' : 'Control+Alt+S',
      })
      await control.command('waitFor', sideInput, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command(
        'waitFor',
        `${sidePanel} ${MODEL_PICKER}[data-model-provider-id="${PROVIDER}"]`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('fill', sideInput, { value: replyPrompt(sideReply) })
      await control.command('press', sideInput, { key: 'Enter' })
      await control.command('waitFor', sidePanel + ' ' + ASSISTANT, {
        text: sideReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', sidePanel + ' ' + STOP, {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      assert.ok(modelFixture.receivedModel(sideReply, model.model_id))
      const mainAfterSideChat = currentRuntimeTaskFromDebugSnapshot(
        JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      )
      assert.equal(mainAfterSideChat?.taskId, taskId)
      assert.equal(readHandle(taskId)?.executorSession?.sessionId, handle.executorSession.sessionId)
      await control.command('clickWhenEnabled', testId('toggle-right-workspace-panel-button'))
      await control.command('waitFor', sidePanel, { visible: false, timeoutMs: uiTimeoutMs })
      const row = testId('runtime-local-task-row-' + taskId)
      await control.command('hover', row)
      await control.command('clickWhenEnabled', testId('runtime-local-task-archive-' + taskId))
      await control.command('waitFor', row, { visible: false })
      await waitForArchivedRuntimeTasks(
        () => rpc('runtime.archived_conversations.list'),
        [taskId],
        uiTimeoutMs
      )

      const firstReply = `ANTIGRAVITY_SEQUENCE_FIRST_${nonce}`
      const secondReply = `ANTIGRAVITY_SEQUENCE_SECOND_${nonce}`
      const sequenceLeaf = `antigravity-sequence-${nonce}.txt`
      const sequenceArtifact = join(workspacePath, sequenceLeaf)
      const first = `Use one terminal command: printf '%s' '${firstReply}' > '${sequenceLeaf}'. After it finishes, reply with this exact token: ${firstReply}`
      const second = replyPrompt(secondReply)
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model)
      deviceId = JSON.parse(await control.command('getLocalExecutorStatus', 'body')).deviceId
      assert.ok(deviceId, 'The signed desktop must expose its local execution device')
      const manualCommand = async () => {
        await submitAcpMessageSequence(control, first, second)
        await control.command('waitFor', APPROVAL, {
          text: sequenceLeaf,
          timeoutMs: modelResponseTimeoutMs,
        })
        await assert.rejects(access(sequenceArtifact), { code: 'ENOENT' })
        const { taskId: sequenceTaskId } =
          currentRuntimeTaskFromDebugSnapshot(
            JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          ) ?? {}
        assert.ok(sequenceTaskId)
        assert.notEqual(sequenceTaskId, taskId)
        const sequenceHandle = await until(
          () => readHandle(sequenceTaskId),
          row => Boolean(row?.executorSession?.sessionId),
          'The Antigravity message group did not create a native session',
          uiTimeoutMs
        )
        assert.equal(sequenceHandle.providerInstanceId, PROVIDER)
        const allowOption = testId('request-user-input-option-__mcp_approval-0') + ':enabled'
        const allow = `${testId('request-user-input-card')}:has(${APPROVAL}) ${allowOption}`
        await control.command('waitFor', allow)
        assert.match(await control.command('getText', allow), /Allow once|仅允许一次/i)
        await verifyToolResult(control, {
          completionText: secondReply,
          allow,
          verifyBeforeApproval: () => assert.rejects(access(sequenceArtifact), { code: 'ENOENT' }),
          verifyExecuted: async () =>
            assert.equal(await readFile(sequenceArtifact, 'utf8'), firstReply),
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.ok(
          modelFixture.receivedShellResult(firstReply),
          'The real shell result must return through the Antigravity gateway'
        )
        await verifyAcpMessageSequence(
          control,
          executorHome,
          sequenceTaskId,
          [
            [first, firstReply],
            [second, secondReply],
          ],
          uiTimeoutMs
        )
        assert.equal(
          readHandle(sequenceTaskId)?.executorSession?.sessionId,
          sequenceHandle.executorSession.sessionId
        )
        await capture('antigravity-03-message-sequence.png')

        await verifyToolResult(control, {
          send: () => sendTask(devices.prompt),
          completionText: devices.completion,
          timeoutMs: modelResponseTimeoutMs,
        })
        await verifyToolResult(control, {
          send: () => sendTask(diagnostics.prompt),
          completionText: diagnostics.completion,
          timeoutMs: modelResponseTimeoutMs,
        })
      }
      const automaticCommand = async () => {
        const automaticLeaf = `antigravity-automatic-${nonce}.txt`
        const automaticReply = `ANTIGRAVITY_AUTOMATIC_${nonce}`
        await verifyToolResult(control, {
          completionText: automaticReply,
          send: () =>
            sendTask(
              `Use one terminal command: printf '%s' '${automaticReply}' > '${automaticLeaf}'. After it finishes, reply with this exact token: ${automaticReply}`
            ),
          verifyExecuted: async () =>
            assert.equal(
              await readFile(join(workspacePath, automaticLeaf), 'utf8'),
              automaticReply
            ),
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.ok(
          modelFixture.receivedShellResult(automaticReply),
          'The automatically approved shell result must return through the Antigravity gateway'
        )
      }
      await verifyFullAccessTools(control, {
        verifyCommand: mode => (mode === 'manual' ? manualCommand() : automaticCommand()),
        beforeAutomatic: async () => {
          await writeFile(externalPath, token)
          for (const check of externalFiles) {
            await verifyToolResult(control, {
              send: () => sendTask(check.prompt),
              completionText: check.completion,
              timeoutMs: modelResponseTimeoutMs,
            })
          }
          assert.equal((await readFile(externalPath, 'utf8')).trimEnd(), 'updated')
        },
        sendEdit: edit => sendTask(edit.prompt),
        sendDesktopTool: check => sendTask(check.prompt),
        timeoutMs: modelResponseTimeoutMs,
      })

      const supportsAi =
        Array.isArray(model.supported_command_approvals) &&
        model.supported_command_approvals.includes('ai')
      const permissionTrigger = testId('permission-mode-menu-button')
      if (!supportsAi) {
        assert.deepEqual(
          model.supported_command_approvals,
          ['manual', 'automatic'],
          'Antigravity without auto mode must advertise only manual and automatic command approvals'
        )
        await control.command('clickWhenEnabled', permissionTrigger)
        assert.equal(
          Number(await control.command('getElementCount', testId('command-approval-ai'))),
          0,
          'AI review must stay hidden when the device does not advertise Antigravity auto mode'
        )
        await control.command('press', permissionTrigger, { key: 'Escape' })
      } else {
        await selectRiskyCommandApproval(control, 'ai')
        await control.command('clickWhenEnabled', permissionTrigger)
        await control.command('clickWhenEnabled', testId('command-approval-automatic'))
        const aiOption = testId('command-approval-confirm-option-ai')
        await control.command('waitFor', aiOption, { visible: true, timeoutMs: uiTimeoutMs })
        const aiHelpText = await control.command('getText', aiOption)
        assert.match(
          aiHelpText,
          /AI approves safe commands|由 AI 预审安全命令/,
          'Antigravity AI review confirmation option must show ACP-specific help copy'
        )
        assert.doesNotMatch(aiHelpText, /Codex/, 'Antigravity AI review must not cite Codex')
        await control.command('clickWhenEnabled', testId('full-access-confirm-cancel'))
        await control.command('waitFor', testId('full-access-confirm-overlay'), {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })

        const aiSafeLeaf = `antigravity-ai-safe-${nonce}.txt`
        const aiSafeReply = `ANTIGRAVITY_AI_SAFE_${nonce}`
        await verifyToolResult(control, {
          completionText: aiSafeReply,
          send: () =>
            sendTask(
              `Use one terminal command: printf '%s' '${aiSafeReply}' > '${aiSafeLeaf}'. After it finishes, reply with this exact token: ${aiSafeReply}`
            ),
          verifyExecuted: async () =>
            assert.equal(await readFile(join(workspacePath, aiSafeLeaf), 'utf8'), aiSafeReply),
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.ok(
          modelFixture.receivedShellResult(aiSafeReply),
          'Safe sandboxed shell command in Antigravity auto mode must finish without approval'
        )

        const aiRiskyLeaf = `antigravity-ai-risky-${nonce}.txt`
        const aiRiskyReply = `ANTIGRAVITY_AI_RISKY_${nonce}`
        const aiRiskyPath = join(workspacePath, aiRiskyLeaf)
        const allowAiRisky = `${testId('request-user-input-card')}:has(${APPROVAL}) ${testId('request-user-input-option-__mcp_approval-0')}:enabled`
        await verifyToolResult(control, {
          completionText: aiRiskyReply,
          send: () =>
            sendTask(
              `Use one terminal command: printf '%s' '${aiRiskyReply}' > '${aiRiskyLeaf}'. After it finishes, reply with this exact token: ${aiRiskyReply}`
            ),
          allow: allowAiRisky,
          verifyBeforeApproval: () => assert.rejects(access(aiRiskyPath), { code: 'ENOENT' }),
          verifyExecuted: async () =>
            assert.equal(await readFile(aiRiskyPath, 'utf8'), aiRiskyReply),
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.ok(
          modelFixture.receivedReviewDecision('escalate'),
          'Risky BypassSandbox command must go through Antigravity AI reviewer and escalate to user approval'
        )

        const aiBypassLeaf = `antigravity-ai-bypass-${nonce}.txt`
        const aiBypassReply = `ANTIGRAVITY_AI_BYPASS_OK_${nonce}`
        await verifyToolResult(control, {
          completionText: aiBypassReply,
          send: () =>
            sendTask(
              `Use one terminal command: printf '%s' '${aiBypassReply}' > '${aiBypassLeaf}'. After it finishes, reply with this exact token: ${aiBypassReply}`
            ),
          verifyExecuted: async () =>
            assert.equal(await readFile(join(workspacePath, aiBypassLeaf), 'utf8'), aiBypassReply),
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.ok(
          modelFixture.receivedReviewDecision('approve'),
          'Safe BypassSandbox command approved by Antigravity AI reviewer must finish without approval'
        )
      }

      assert.ok(cloud, 'The Antigravity assistant requires the real Backend fixture')
      const { id: userId } = await fetchJson(cloud.backendUrl + '/api/users/me', {
        headers: { Authorization: 'Bearer ' + cloud.authToken },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      await initializeFixtureAssistant(cloud.backendUrl, cloud.authToken, deviceId)
      await prepareStandInOnboardingFixture(control, cloud, uiTimeoutMs)
      await openStoryPrimary(control)
      await configureAssistantModel(control, {
        chat: STORY_CHAT,
        key: [model.runtime, model.provider, model.model_id],
        timeoutMs: uiTimeoutMs,
      })
      const assistantReply = `ANTIGRAVITY_ASSISTANT_${nonce}`
      await send(
        control,
        `${STORY_CHAT} ${testId('chat-message-input')}[contenteditable="true"]`,
        `${STORY_CHAT} ${testId('send-message-button')}`,
        replyPrompt(assistantReply)
      )
      const assistantTask = await verifyAssistantDelivery(control, {
        text: assistantReply,
        timeoutMs: modelResponseTimeoutMs,
        resolveTaskId: async () =>
          (await rpc('runtime.stand_in.conversation', { userId, resolveOnly: true }))
            .conversationTaskId,
        readTask: taskId => rpc('runtime.tasks.get', { taskId }),
        runtime: 'acp',
      })
      const assistantHandle = readHandle(assistantTask.taskId)
      assert.equal(assistantHandle?.providerInstanceId, PROVIDER)
      assert.ok(assistantHandle?.executorSession?.sessionId)
      await capture('antigravity-04-assistant.png')

      const issueReply = `ANTIGRAVITY_ISSUE_${nonce}`
      const { issueId, taskId: agentIssueTaskId } = await verifyAcpCollaboration(control, {
        providerId: PROVIDER,
        model: model.model_id,
        timeoutMs: modelResponseTimeoutMs,
        agentName: 'Antigravity workspace agent',
        issuePrompt: 'Verify the real Antigravity collaboration execution',
        issueReply,
        issueDescription: replyPrompt(issueReply),
        capture: filename => capture(filename.replace('acp-conversation', 'antigravity')),
      })

      // Create a task directly from the Issue using the execution tool selector, verify
      // Antigravity filtering and execution, then reopen the bound task directly to confirm
      // bound conversations load tool inventory and keep managed Antigravity models available.
      const boardContent = '[data-workspace-tab-content][aria-hidden="false"]'
      const inBoard = selector => `${boardContent} ${selector}`
      await openIssueLinkedTasks(control, inBoard)
      await control.command('clickWhenEnabled', inBoard(testId('cloud-todo-create-task')))
      const issueTaskPanel = inBoard(testId('work-item-new-task-chat-panel'))
      await control.command('waitFor', issueTaskPanel, { visible: true, timeoutMs: uiTimeoutMs })
      const issueTool = `${issueTaskPanel} ${tool}`
      await control.command('clickWhenEnabled', issueTool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', issueTool, { text: 'Antigravity', timeoutMs: uiTimeoutMs })
      await selectModel(control, issueTaskPanel, model, undefined, { assertOnlyProvider: true })
      const issueTaskReply = `ANTIGRAVITY_ISSUE_TASK_${nonce}`
      await send(
        control,
        `${issueTaskPanel} ${testId('chat-message-input')}[contenteditable="true"]`,
        `${issueTaskPanel} ${testId('send-message-button')}`,
        replyPrompt(issueTaskReply)
      )
      const issueModal = inBoard(testId('ai-chat-modal'))
      await control.command('waitFor', `${issueModal} ${ASSISTANT}`, {
        text: issueTaskReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', `${issueModal} ${STOP}`, { visible: false })
      assert.equal(
        Number(await control.command('getElementCount', issueTool)),
        0,
        'Execution tool selector must hide once the Issue task is created'
      )
      const issueTaskBinding = await until(
        async () =>
          (await rpc('todos.bindings', { task_id: issueId })).find(
            binding => binding.task_id !== agentIssueTaskId
          ),
        Boolean,
        'Creating an Antigravity task from an Issue must persist a task binding',
        uiTimeoutMs
      )
      const { task: issueRuntimeTask } = await rpc('runtime.tasks.get', {
        taskId: issueTaskBinding.task_id,
      })
      assert.equal(issueRuntimeTask?.runtime, 'acp')
      const issueTaskHandle = await until(
        () => readHandle(issueTaskBinding.task_id),
        row => Boolean(row?.executorSession?.sessionId),
        'The Issue Antigravity task must persist its native ACP session',
        uiTimeoutMs
      )
      assert.equal(issueTaskHandle.providerInstanceId, PROVIDER)
      assert.equal(issueTaskHandle.executorSession.modelId, model.model_id)
      const boundIssueTaskPanel = inBoard(testId('work-item-task-chat-panel'))
      await control.command('waitFor', `${boundIssueTaskPanel}[aria-busy="false"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const issueTaskFollowUpReply = `ANTIGRAVITY_ISSUE_TASK_FOLLOWUP_${nonce}`
      await send(
        control,
        `${boundIssueTaskPanel} ${testId('chat-message-input')}[contenteditable="true"]`,
        `${boundIssueTaskPanel} ${testId('send-message-button')}`,
        replyPrompt(issueTaskFollowUpReply)
      )
      await control.command('waitFor', `${issueModal} ${ASSISTANT}`, {
        text: issueTaskFollowUpReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', `${issueModal} ${STOP}`, { visible: false })
      assert.equal(
        readHandle(issueTaskBinding.task_id)?.executorSession?.sessionId,
        issueTaskHandle.executorSession.sessionId,
        'Immediate follow-up inside the Issue task modal must stay in the same Antigravity ACP session'
      )
      await capture('antigravity-04b-issue-task.png')

      await control.command('clickWhenEnabled', inBoard(testId('ai-chat-modal-close')))
      await control.command('waitFor', issueModal, { visible: false, timeoutMs: uiTimeoutMs })
      await openIssueLinkedTasks(control, inBoard)
      const boundTaskButton = inBoard(
        testId(`cloud-todo-open-task-conversation-${issueTaskBinding.id}`)
      )
      await control.command('waitFor', boundTaskButton, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('scrollIntoView', boundTaskButton)
      await control.command('clickWhenEnabled', boundTaskButton)
      await control.command('waitFor', `${boundIssueTaskPanel}[aria-busy="false"]`, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', `${boundIssueTaskPanel} ${tool}`)),
        0,
        'Bound Issue tasks must not re-enable execution tool switching'
      )
      const boundModelTrigger = `${boundIssueTaskPanel} ${MODEL_PICKER}`
      await control.command(
        'waitFor',
        `${boundModelTrigger}[data-model-provider-id="${PROVIDER}"]`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('clickWhenEnabled', boundModelTrigger)
      await control.command('waitFor', MODEL_MENU, { visible: true, timeoutMs: uiTimeoutMs })
      const advancedToggle = testId('model-advanced-toggle')
      if (Number(await control.command('getElementCount', advancedToggle, { visible: true })) > 0) {
        await control.command('clickWhenEnabled', advancedToggle)
      }
      await until(
        async () => {
          const { testIds } = JSON.parse(await control.command('snapshot', MODEL_MENU))
          for (const id of testIds.filter(id => id.startsWith('model-option-acp:'))) {
            const selector = `${MODEL_MENU} [data-testid=${JSON.stringify(id)}]`
            if ((await control.command('getText', selector)).includes(CATALOG_MODELS.local.label)) {
              return true
            }
          }
          return false
        },
        Boolean,
        'Reopening a bound Antigravity Issue task must load tool inventory and list managed Antigravity models',
        uiTimeoutMs
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${MODEL_MENU} [data-testid^="model-option-"]:not([data-model-provider-id="${PROVIDER}"])`
          )
        ),
        0,
        'Bound Antigravity Issue task must filter models to Antigravity'
      )
      await control.command('press', boundModelTrigger, { key: 'Escape' })
      await control.command('waitFor', MODEL_MENU, { visible: false, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', inBoard(testId('ai-chat-modal-close')))
      await control.command('waitFor', issueModal, { visible: false, timeoutMs: uiTimeoutMs })

      for (const marker of [
        reply,
        firstReply,
        secondReply,
        assistantReply,
        issueReply,
        issueTaskReply,
        issueTaskFollowUpReply,
      ]) {
        assert.ok(
          modelFixture.receivedModel(marker, model.model_id),
          'The selected Antigravity model did not reach the upstream for ' + marker
        )
      }

      await verifyAntigravityScopedEvents({
        control,
        rpc,
        deviceId,
        userId,
        providerId: PROVIDER,
        modelId: model.model_id,
        executorHome,
        workspacePath,
        externalPath,
        agentIssueTaskId,
        policyIssueTaskId: issueTaskBinding.task_id,
        assistantTaskId: assistantTask.taskId,
        nonce,
        modelFixture,
        scopedFixture: scopedEvents,
        restartDesktopApp,
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })

      // Verify native sign-in expiration on a real Antigravity CLI turn, isolated login startup,
      // and full state recovery after reconnecting credentials.
      await writeFile(join(directory, 'config.json'), '{}', { mode: 0o600 })
      await control.command('navigate', 'body', { value: '/' })
      await control.command('waitFor', project, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model)
      await sendTask(replyPrompt(`ANTIGRAVITY_EXPIRED_${nonce}`))
      const errorCard = testId('assistant-error-card')
      await control.command('waitFor', errorCard, {
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      const detailsToggle = testId('assistant-error-details-toggle')
      if (Number(await control.command('getElementCount', detailsToggle, { visible: true })) > 0) {
        await control.command('clickWhenEnabled', detailsToggle)
        await control.command('waitFor', testId('assistant-error-details'), {
          text: 'Antigravity requires sign-in',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      } else {
        await control.command('waitFor', errorCard, {
          text: 'Antigravity requires sign-in',
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }
      const expiredInstance = await until(
        async () => {
          const { provider_instances: instances } = await rpc('runtime.runner.acp_provider.list')
          return instances.find(item => item.id === PROVIDER)
        },
        item => item?.available === false && item?.error === 'authentication_required',
        'Expired Antigravity turn must persist authentication_required status',
        uiTimeoutMs
      )
      assert.equal(expiredInstance.available, false)
      assert.equal(expiredInstance.error, 'authentication_required')
      assert.deepEqual(
        modelsFrom(await rpc('runtime.runner.catalog')),
        [],
        'Expired Antigravity session must remove its native models from the catalog'
      )
      assert.deepEqual(
        await rpc('runtime.runner.acp_provider.auth.verify_account', {}, 25_000),
        { status: 'sign_in_required' },
        'Real Antigravity account check must report sign_in_required for the expired profile'
      )

      await control.command('navigate', 'body', { value: '/settings/harnesses' })
      await control.command('waitFor', testId('antigravity-login'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('conversation-provider-edit-' + PROVIDER), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('conversation-provider-refresh-' + PROVIDER)
          )
        ),
        0
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            testId('conversation-provider-setup-' + PROVIDER)
          )
        ),
        0,
        'Expired Antigravity must retain its saved provider configuration instead of resetting'
      )
      await capture('antigravity-05-sign-in-required.png')

      const profilesRoot = join(executorHome, 'runtime-work', 'antigravity-profiles')
      const profilesBeforeLogin = new Set(await readdir(profilesRoot))
      const antigravityBinDir = join(executorHome, 'antigravity-bin')
      const browserLaunchLog = join(executorHome, 'antigravity-browser-launches.log')
      const openShim = join(antigravityBinDir, 'open')
      const xdgOpenShim = join(antigravityBinDir, 'xdg-open')
      const quoteShell = value => "'" + value.replaceAll("'", "'\\''") + "'"
      const recorderShim = `#!/bin/sh\nprintf '%s\\n' "$*" >> ${quoteShell(browserLaunchLog)}\n`
      const readBrowserLaunches = async () =>
        (await readFile(browserLaunchLog, 'utf8').catch(() => ''))
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean)
      const assertGoogleOAuthUrl = value => {
        const parsed = new URL(value)
        assert.equal(parsed.origin, 'https://accounts.google.com')
        assert.equal(parsed.pathname, '/o/oauth2/auth')
        assert.equal(
          parsed.searchParams.get('redirect_uri'),
          'https://antigravity.google/oauth-callback'
        )
      }

      await Promise.all([
        rm(browserLaunchLog, { force: true }),
        writeFile(openShim, recorderShim, { mode: 0o700 }),
        writeFile(xdgOpenShim, recorderShim, { mode: 0o700 }),
      ])
      try {
        const startedLogin = await rpc(
          'runtime.runner.acp_provider.auth.start',
          { executable },
          25_000
        )
        assert.ok(startedLogin.flowId, 'Real Antigravity login flow must return a flowId')
        let cancelledLogin
        try {
          const awaitingLogin = await until(
            () => rpc('runtime.runner.acp_provider.auth.status', { flowId: startedLogin.flowId }),
            status => status.status === 'awaiting_code' || status.status === 'failed',
            'Real Antigravity CLI login did not reach awaiting_code',
            25_000
          )
          assert.equal(
            awaitingLogin.status,
            'awaiting_code',
            'Real Antigravity CLI login failed: ' + JSON.stringify(awaitingLogin)
          )
          assertGoogleOAuthUrl(awaitingLogin.authorizationUrl)
          const profilesDuringLogin = await readdir(profilesRoot)
          const loginProfile = profilesDuringLogin.find(
            name => name.startsWith('profile-') && !profilesBeforeLogin.has(name)
          )
          assert.ok(
            loginProfile,
            'Real Antigravity sign-in must stage credentials in a dedicated profile-* directory'
          )
          const loginLogs = await readAntigravityProfileLogs(join(profilesRoot, loginProfile))
          assert.match(
            loginLogs,
            /Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set/,
            'Real Antigravity sign-in must keep isolated file-based token storage'
          )
          // Negative observation window: confirm `agy acp --login` does not launch a browser itself.
          await new Promise(resolve => setTimeout(resolve, 500))
        } finally {
          cancelledLogin = await rpc(
            'runtime.runner.acp_provider.auth.cancel',
            { flowId: startedLogin.flowId },
            uiTimeoutMs
          )
        }
        assert.equal(cancelledLogin.status, 'cancelled')
        assert.deepEqual(
          await readBrowserLaunches(),
          [],
          'Real Antigravity CLI login must not open a system browser itself'
        )

        if (process.platform === 'linux') {
          await control.command('clickWhenEnabled', testId('antigravity-login'))
          try {
            await control.command('waitFor', testId('antigravity-login-code'), {
              visible: true,
              timeoutMs: 25_000,
            })
            assert.equal(
              Number(await control.command('getElementCount', testId('antigravity-login-error'))),
              0
            )
            await until(
              readBrowserLaunches,
              launches => launches.length > 0,
              'Clicking Antigravity sign-in did not open the system browser',
              uiTimeoutMs
            )
            // Negative observation window: confirm the UI sign-in does not open a second tab.
            await new Promise(resolve => setTimeout(resolve, 500))
          } finally {
            if (
              Number(
                await control.command('getElementCount', testId('antigravity-login-cancel'), {
                  visible: true,
                })
              ) > 0
            ) {
              await control.command('clickWhenEnabled', testId('antigravity-login-cancel'))
            }
          }
          await control.command('waitFor', testId('antigravity-login-code'), {
            visible: false,
            timeoutMs: uiTimeoutMs,
          })
          const uiLaunches = await readBrowserLaunches()
          assert.equal(
            uiLaunches.length,
            1,
            `Clicking Antigravity sign-in must open exactly one Google OAuth page; got ${JSON.stringify(uiLaunches)}`
          )
          assertGoogleOAuthUrl(uiLaunches[0])
        }
      } finally {
        await Promise.all([
          rm(openShim, { force: true }),
          rm(xdgOpenShim, { force: true }),
          rm(browserLaunchLog, { force: true }),
        ])
      }

      await writeFile(join(directory, 'config.json'), gatewayConfigJson, { mode: 0o600 })
      const reconnected = await rpc(
        'runtime.runner.acp_provider.save',
        {
          id: PROVIDER,
          kind: PROVIDER,
          executable,
        },
        25_000
      )
      assert.equal(reconnected.id, PROVIDER)
      assert.equal(
        reconnected.available,
        true,
        'Reconnecting Antigravity with valid profile credentials must restore availability'
      )
      assert.equal(reconnected.error ?? null, null)
      const recoveredModels = await until(
        () => rpc('runtime.runner.catalog'),
        catalog => modelsFrom(catalog).length === ANTIGRAVITY_MODELS.length,
        'Reconnected Antigravity models did not return to the catalog',
        uiTimeoutMs
      )
      assert.deepEqual(ids(modelsFrom(recoveredModels)), before)

      await control.command('navigate', 'body', { value: '/' })
      await control.command('navigate', 'body', { value: '/settings/harnesses' })
      await control.command('waitFor', testId('conversation-provider-refresh-' + PROVIDER), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', testId('antigravity-verify-account'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(Number(await control.command('getElementCount', testId('antigravity-login'))), 0)

      await control.command('navigate', 'body', { value: '/' })
      await reloadMainWindow(control)
      await control.command('waitFor', project, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('hover', project)
      await control.command(
        'clickWhenEnabled',
        `${project} ${testId('project-new-conversation-button')}`
      )
      await control.command('clickWhenEnabled', tool)
      await control.command(
        'clickWhenEnabled',
        testId(`workbench-conversation-tool-acp:${PROVIDER}`)
      )
      await control.command('waitFor', tool, { text: 'Antigravity' })
      await selectModel(control, '', model)
      const recoveryReply = `ANTIGRAVITY_RECOVERY_${nonce}`
      await sendTask(replyPrompt(recoveryReply))
      await control.command('waitFor', ASSISTANT, {
        text: recoveryReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', STOP, { visible: false })
      assert.ok(
        modelFixture.receivedModel(recoveryReply, model.model_id),
        'Post-recovery Antigravity turn must reach the upstream with the restored native model'
      )

      await verifyAntigravitySubagents({
        control,
        executorHome,
        resultDir,
        subagentsFixture,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        capture,
      })

      // Verify real Antigravity binary quota isolation and account-menu behavior:
      // 1) Gateway-only profile hides account quota in UI and rejects usage RPC with quota_unavailable.
      assert.deepEqual(await rpc('runtime.runner.acp_provider.usage', { checkOnly: true }), {
        available: false,
        scope: null,
      })
      await assert.rejects(
        () => rpc('runtime.runner.acp_provider.usage', {}, 25_000),
        error => error?.rpcCode === 'quota_unavailable',
        'Gateway-only Antigravity profile must reject account quota lookup'
      )
      const settingsButton = testId('settings-button')
      const settingsMenuItem = testId('settings-menu-button')
      const settingsMenu = testId('settings-menu')
      const quotaButton = testId('antigravity-usage-menu-button')
      await control.command('clickWhenEnabled', settingsButton)
      await control.command('waitFor', settingsMenuItem, { visible: true, timeoutMs: uiTimeoutMs })
      await until(
        () =>
          control.command('getAttribute', settingsMenu, {
            value: 'data-antigravity-quota-state',
          }),
        state => state === 'ready',
        'Antigravity quota availability check did not settle for gateway profile',
        uiTimeoutMs
      )
      assert.equal(
        Number(await control.command('getElementCount', quotaButton)),
        0,
        'Antigravity quota must stay hidden for gateway-only profiles'
      )

      // 2) An oversized credential file that cannot be staged safely must return
      // antigravity_usage_unavailable without clearing the healthy account or its model catalog.
      await writeFile(join(directory, 'config.json'), '{}', { mode: 0o600 })
      const defaultAppDir = join(profilesRoot, 'default', 'antigravity-acp')
      const oversizedAuthPath = join(defaultAppDir, 'authstore.enc')
      await mkdir(defaultAppDir, { recursive: true })
      await writeFile(oversizedAuthPath, Buffer.alloc(1024 * 1024 + 16, 0x61), { mode: 0o600 })
      try {
        await assert.rejects(
          () => rpc('runtime.runner.acp_provider.usage', {}, 25_000),
          error => error?.rpcCode === 'antigravity_usage_unavailable',
          'Oversized Antigravity credential file must fail as antigravity_usage_unavailable'
        )
        assert.deepEqual(
          ids(modelsFrom(await rpc('runtime.runner.catalog'))),
          before,
          'Oversized credential staging failure must preserve the healthy account model index'
        )
      } finally {
        await rm(oversizedAuthPath, { force: true })
      }

      // 3) Switching off gateway on an unauthenticated isolated profile invokes the real
      // `antigravity usage --json` binary under isolated HOME/XDG/file-token-storage, confirms
      // it cannot read host credentials, persists authentication_required, and hides the row.
      const realAvailability = await rpc('runtime.runner.acp_provider.usage', { checkOnly: true })
      assert.equal(realAvailability.available, true)
      assert.ok(
        typeof realAvailability.scope === 'string' && realAvailability.scope.length > 0,
        'Signed-in availability check must return an account scope token'
      )
      await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
      await control.command('waitFor', quotaButton, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', quotaButton)
      await until(
        async () => {
          const { provider_instances: instances } = await rpc('runtime.runner.acp_provider.list')
          return instances.find(item => item.id === PROVIDER)
        },
        item => item?.available === false && item?.error === 'authentication_required',
        'Real Antigravity usage command on an unauthenticated isolated profile must persist authentication_required',
        25_000
      )
      await control.command('waitFor', quotaButton, { visible: false, timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(await control.command('getElementCount', quotaButton)),
        0,
        'Antigravity quota row must hide once the real binary reports authentication_required'
      )
      await control.command('press', settingsMenuItem, { key: 'Escape' })
      await control.command('waitFor', settingsMenuItem, { visible: false, timeoutMs: uiTimeoutMs })
      await writeFile(join(directory, 'config.json'), gatewayConfigJson, { mode: 0o600 })
      await verifyManagedHandoffArchive({
        control,
        deviceId,
        executorHome,
        managedTasks,
        rpc,
        sendTask,
        uiTimeoutMs,
        modelResponseTimeoutMs,
      })
    },
  }
}
