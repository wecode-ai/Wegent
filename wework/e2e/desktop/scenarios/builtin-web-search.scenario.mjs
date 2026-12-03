import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  handleEmptyReplyPrediction,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const PLUGIN = 'wework-web-search-builtin'
const PREFIX = 'WEWORK_BUILTIN_WEB_SEARCH'
const PROVIDER = 'desktop-unconfigured-search'
const ENDPOINT = 'https://search.example.invalid/never-requested'
const CONFIG_CALL = 'builtin-search-configuration'
const SEARCH_CALL = 'builtin-search-unconfigured'

/** Use the bundled MCP with isolated settings; only the model service is simulated. */
export function createDesktopScenario({
  workspacePath,
  resultDir,
  codexHome,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let configFile
  let missingCredential
  let displayName
  let active = false
  let phase = 'configuration'
  let modelFailure
  let reportModelFailure
  const modelFailed = new Promise(resolve => {
    reportModelFailure = resolve
  })
  let configurationObserved = false
  let searchFailureObserved = false
  const completed = new Set()
  const completion = () => `${PREFIX}_${phase}_COMPLETE`

  function inspectConfiguration(body) {
    const output = readMcpToolOutput(body, CONFIG_CALL)
    const configuration = JSON.parse(output)
    assert.equal(configuration.default_provider, PROVIDER)
    assert.equal(configuration.providers.length, 1)
    assert.equal(configuration.providers[0].id, PROVIDER)
    assert.equal(configuration.providers[0].configured, false)
    assert.equal(configuration.providers[0].error.code, 'configuration_required')
    for (const privateValue of [configFile, missingCredential, ENDPOINT]) {
      assert.equal(
        output.includes(privateValue),
        false,
        'Configuration inspection leaked private data'
      )
    }
    configurationObserved = true
  }

  function inspectFailure(body) {
    const output = readMcpToolOutput(body, SEARCH_CALL)
    const failure = JSON.parse(output)
    assert.equal(failure.status, 'failed')
    assert.equal(failure.error.code, 'configuration_required')
    assert.deepEqual(failure.results, [])
    for (const privateValue of [configFile, missingCredential, ENDPOINT]) {
      assert.equal(output.includes(privateValue), false, 'Search failure leaked private data')
    }
    searchFailureObserved = true
  }

  async function send(control, next, expectedTask) {
    phase = next
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
      value: `${PREFIX}_${phase} [$${displayName}](plugin://${PLUGIN}@wework-personal)`,
    })
    await control.command('clickWhenEnabled', ACTIVE_SEND_BUTTON_SELECTOR)
    await Promise.race([
      control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`, {
        text: completion(),
        timeoutMs: uiTimeoutMs,
      }),
      modelFailed.then(error => {
        throw error
      }),
    ])
    if (modelFailure) throw modelFailure
    const address = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body')).workbench
      .currentRuntimeTask
    assert.ok(address.taskId, 'Search verification did not open a real local task')
    const task = await waitForValue(
      async () =>
        (
          await requestExecutor(
            control,
            'runtime.tasks.get',
            { taskId: address.taskId },
            uiTimeoutMs
          )
        ).task,
      value =>
        completed.has(phase) && value?.status === 'done' && typeof value.threadId === 'string',
      `The bundled search conversation did not finish ${phase}`,
      uiTimeoutMs
    )
    if (expectedTask) {
      assert.equal(address.taskId, expectedTask.taskId, 'Search failure replaced the current task')
      assert.equal(
        task.threadId,
        expectedTask.threadId,
        'Search failure replaced the native conversation'
      )
    }
    return { taskId: address.taskId, threadId: task.threadId }
  }

  return {
    async prepareApp({ appEnvironment }) {
      assert.ok(appEnvironment.HOME, 'The desktop runner must provide an isolated HOME')
      // Node uses USERPROFILE for homedir on Windows; keep both paths inside the runner's home.
      appEnvironment.USERPROFILE = appEnvironment.HOME
      configFile = join(appEnvironment.HOME, '.config', 'wework-web-search', 'config.json')
      missingCredential = join(resultDir, 'web-search-missing-credential')
      await assert.rejects(readFile(missingCredential), { code: 'ENOENT' })
      await mkdir(dirname(configFile), { recursive: true, mode: 0o700 })
      await writeFile(
        configFile,
        JSON.stringify({
          version: 1,
          default_provider: PROVIDER,
          providers: {
            [PROVIDER]: {
              adapter: 'generic_json',
              base_url: ENDPOINT,
              auth: { mode: 'bearer', value_file: missingCredential },
            },
          },
        }),
        { mode: 0o600 }
      )
      appEnvironment.WEWORK_SEARCH_CONFIG = configFile
    },

    async verify(control) {
      const bundled = await waitForValue(
        async () => JSON.parse(await control.command('getBundledPluginUpdates', 'body')),
        value => value.states?.[PLUGIN]?.status === 'ready',
        'The bundled search plugin did not finish its default installation',
        workbenchReadyTimeoutMs
      )
      assert.ok(bundled.marketplace?.defaultPluginNames.includes(PLUGIN))
      const source = join(bundled.marketplace.path, 'plugins', PLUGIN)
      const manifest = JSON.parse(await readFile(join(source, '.codex-plugin/plugin.json'), 'utf8'))
      const installed = join(codexHome, 'plugins/cache/wework-personal', PLUGIN, manifest.version)
      const installedManifest = JSON.parse(
        await readFile(join(installed, '.codex-plugin/plugin.json'), 'utf8')
      )
      assert.equal(installedManifest.name, PLUGIN)
      assert.equal(installedManifest.version, manifest.version)
      displayName = installedManifest.interface.displayName
      assert.ok(displayName)
      const preferences = JSON.parse(
        await control.command('setAppPreferences', 'body', {
          value: JSON.stringify({ replyPredictionsEnabled: false }),
        })
      )
      assert.equal(preferences.replyPredictionsEnabled, false)
      await createSingleRootLocalProject(control, workspacePath, 'builtin-web-search', uiTimeoutMs)
      await selectE2EModel(control)
      active = true
      const original = await send(control, 'configuration')
      assert.equal(configurationObserved, true)
      await send(control, 'unconfigured', original)
      assert.equal(searchFailureObserved, true)
      await send(control, 'continuation', original)
      assert.deepEqual([...completed], ['configuration', 'unconfigured', 'continuation'])
    },

    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (!JSON.stringify(body.input ?? []).includes(PREFIX)) return false
      try {
        const id = `${PREFIX}_${phase}`
        let events
        if (codexRequestKind(body) === 'prewarm') {
          events = [assistantMessage('Ready')]
        } else if (phase === 'continuation') {
          assert.equal(searchFailureObserved, true)
          completed.add(phase)
          events = [assistantMessage(completion())]
        } else {
          const isConfiguration = phase === 'configuration'
          const callId = isConfiguration ? CONFIG_CALL : SEARCH_CALL
          if (requestContainsToolOutput(body, callId)) {
            if (isConfiguration) inspectConfiguration(body)
            else inspectFailure(body)
            completed.add(phase)
            events = [assistantMessage(completion())]
          } else {
            if (!isConfiguration)
              assert.equal(
                configurationObserved,
                true,
                'Verify isolated settings before invoking search'
              )
            events = mcpToolRequestEvents(body, {
              toolName: isConfiguration ? 'get_search_configuration' : 'web_search',
              argumentsValue: isConfiguration
                ? {}
                : { query: PREFIX, provider: PROVIDER, max_results: 3 },
              searchCallId: `${callId}-discovery`,
              toolCallId: callId,
              pluginDisplayName: displayName,
            }).events
          }
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      } catch (error) {
        modelFailure = error
        reportModelFailure(error)
        response.writeHead(500)
        response.end('Bundled web search model fixture failed')
      }
      return true
    },

    async cleanup() {
      if (configFile) await rm(configFile, { force: true })
    },

    diagnostics: () => ({
      phase,
      configurationObserved,
      searchFailureObserved,
      completed: [...completed],
      failure: modelFailure?.message,
    }),
  }
}
