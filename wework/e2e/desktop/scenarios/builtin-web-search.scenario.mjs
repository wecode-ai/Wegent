import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_MODEL_ID,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { wireDeclarations } from '../modules/model-wire-contract.mjs'
import { createSearchApiFixture } from '../modules/search-api-fixture.mjs'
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
  selectedToolCall,
  selectProgrammaticExec,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'

const PLUGIN = 'wework-web-search-builtin'
const PREFIX = 'WEWORK_BUILTIN_WEB_SEARCH'
const PROVIDER = 'desktop-unconfigured-search'
const ENDPOINT = 'https://search.example.invalid/never-requested'
const INVENTORY_CALL = 'builtin-search-inventory'
const COMPLETE_GOAL_CALL = 'builtin-search-complete-goal'
const CONFIG_CALL = 'builtin-search-configuration'
const SEARCH_CALL = 'builtin-search-unconfigured'
const SUCCESS_PROVIDER = 'desktop-search-fixture'
const SUCCESS_CALL = 'builtin-search-success'
const SOURCE_LABEL = 'Search source'

function readSearchOutput(body, callId) {
  try {
    const output = readMcpToolOutput(body, callId)
    return { output, result: JSON.parse(output) }
  } catch {
    throw new Error('Bundled search MCP output could not be decoded')
  }
}

const visibleText = value => value.replace(/\s+/gu, ' ').trim()
const literalMarkdown = value => value.replace(/[\\`*_[\]{}()#+\-.!|<>$~&]/g, '\\$&')

/** Protocol integration: simulate the model and search API; keep the desktop and MCP real. */
export function createDesktopScenario({
  workspacePath,
  codexHome,
  executorHome,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let configFile
  let ownsConfigDirectory = false
  let missingCredential
  let displayName
  let active = false
  let phase = 'native'
  let modelFailure
  let reportModelFailure
  const modelFailed = new Promise(resolve => {
    reportModelFailure = resolve
  })
  let configurationObserved = false
  let searchFailureObserved = false
  let searchSuccessObserved = false
  let successfulAnswerObserved = false
  let searchApi
  let successfulResult
  let beforeSuccessInput
  let searchResultCount = 0
  const completed = new Set()
  const completion = () => `${PREFIX}_${phase}_COMPLETE`

  function assertPublicOutput(output) {
    for (const value of [configFile, missingCredential, ENDPOINT, searchApi.provider.base_url])
      assert.equal(output.includes(value), false, 'Search output disclosed private configuration')
  }

  function nativeSearchEvents(body) {
    if (phase === 'goal' && requestContainsToolOutput(body, COMPLETE_GOAL_CALL)) {
      completed.add(phase)
      return [assistantMessage(completion())]
    }
    const output = toolOutputText(body, INVENTORY_CALL)
    if (output === null) {
      assert.ok(
        !modelRequestTexts(body).includes(`${PLUGIN}:web-search`),
        `The untagged ${phase} task advertised the bundled search skill`
      )
      // Inspect actual tools without issuing a search to a native service.
      const code = `text(ALL_TOOLS.filter(t => t.name === 'web__run' || t.name.includes('${PLUGIN.replaceAll('-', '_')}__')).map(t => t.name))`
      return selectedToolCall(INVENTORY_CALL, { codeMode: selectProgrammaticExec(body, code) })
    }
    const names = JSON.parse(output)
    const hosted = wireDeclarations(body, 'responses').some(tool => tool.type === 'web_search')
    assert.ok(hosted || names.includes('web__run'), 'The model lost native web search')
    assert.deepEqual(
      names.filter(name => name !== 'web__run'),
      [],
      'The untagged task exposed the bundled search plugin alongside native search'
    )
    if (phase === 'goal') {
      return selectedToolCall(
        COMPLETE_GOAL_CALL,
        selectTool(body, 'update_goal', { status: 'complete' })
      )
    }
    completed.add(phase)
    return [assistantMessage(completion())]
  }

  function inspectConfiguration(body) {
    const { output, result: configuration } = readSearchOutput(body, CONFIG_CALL)
    assertPublicOutput(output)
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
    const { output, result: failure } = readSearchOutput(body, SEARCH_CALL)
    assertPublicOutput(output)
    assert.equal(failure.status, 'failed')
    assert.equal(failure.error.code, 'configuration_required')
    assert.deepEqual(failure.results, [])
    for (const privateValue of [configFile, missingCredential, ENDPOINT]) {
      assert.equal(output.includes(privateValue), false, 'Search failure leaked private data')
    }
    searchFailureObserved = true
  }

  function inspectSuccess(body) {
    const { output, result } = readSearchOutput(body, SUCCESS_CALL)
    assertPublicOutput(output)
    assert.equal(result?.error === undefined, true, 'Search protocol returned a tool error')
    assert.equal(
      result?.provider === SUCCESS_PROVIDER,
      true,
      'Search protocol used another provider'
    )
    assert.equal(result?.query === searchApi.query, true, 'Search protocol used another query')
    assert.ok(
      typeof result?.retrieved_at === 'string' && Number.isFinite(Date.parse(result.retrieved_at)),
      'Search protocol did not include a valid retrieval timestamp'
    )
    assert.ok(
      isDeepStrictEqual(result.results, [searchApi.expectedResult]),
      'MCP search results did not preserve the synthetic API source and content'
    )
    assert.equal(typeof beforeSuccessInput, 'string', 'Search was not requested by the model')
    successfulResult = result.results[0]
    for (const value of [successfulResult.snippet, successfulResult.url])
      assert.equal(
        beforeSuccessInput.includes(value),
        false,
        'Search result entered context before the MCP call'
      )
    assert.equal(
      searchApi.diagnostics().requestCount,
      1,
      'MCP did not issue exactly one API request'
    )
    searchResultCount = result.results.length
    searchSuccessObserved = true
    return `${literalMarkdown(successfulResult.title)}\n\n${literalMarkdown(successfulResult.snippet)}\n\n[${SOURCE_LABEL}](<${successfulResult.url}>)\n\n${completion()}`
  }

  async function verifySuccessfulAnswer(control) {
    assert.equal(searchSuccessObserved, true)
    const content = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-message-content"]`
    await waitForValue(
      async () => {
        const text = visibleText(await control.command('getText', content, { visible: true }))
        const links = Number(await control.command('getElementCount', `${content} a`))
        const href = links
          ? await control.command('getAttribute', `${content} a`, {
              text: SOURCE_LABEL,
              value: 'href',
            })
          : ''
        return {
          titlePresent: text.includes(successfulResult.title),
          snippetPresent: text.includes(successfulResult.snippet),
          markerPresent: text.includes(completion()),
          linkPresent: href === successfulResult.url,
        }
      },
      value => Object.values(value).every(Boolean),
      'The assistant did not visibly answer from the real MCP result with its source link',
      uiTimeoutMs
    )
    successfulAnswerObserved = true
  }

  async function send(control, next, expectedTask) {
    phase = next
    const mention =
      phase === 'native' || phase === 'goal'
        ? ''
        : ` [$${displayName}](plugin://${PLUGIN}@wework-personal)`
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
      value: `${PREFIX}_${phase}${phase === 'success' ? ` ${searchApi.query}` : ''}${mention}`,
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
    if (phase === 'success') await verifySuccessfulAnswer(control)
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
        completed.has(phase) &&
        value?.status === 'done' &&
        typeof value.threadId === 'string' &&
        (phase !== 'goal' || value.goalStatus === 'complete'),
      `The bundled search conversation did not finish ${phase}`,
      uiTimeoutMs
    )
    if (expectedTask) {
      assert.equal(
        address.taskId,
        expectedTask.taskId,
        'Search verification replaced the current task'
      )
      assert.equal(
        task.threadId,
        expectedTask.threadId,
        'Search verification replaced the native conversation'
      )
    }
    return { taskId: address.taskId, threadId: task.threadId }
  }

  async function verifyInitialGoal(control, projectId, original) {
    // A fresh Goal must select tools before its first turn, without inherited exclusions.
    await rm(configFile)
    const row = `[data-testid="project-row-${projectId}"]`
    await control.command('hover', row)
    await control.command(
      'clickWhenEnabled',
      `${row} [data-testid="project-new-conversation-button"]`
    )
    await selectE2EModel(control)
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="add-context-button"]`
    )
    await control.command('clickWhenEnabled', '[data-testid="set-goal-button"]')
    const task = await send(control, 'goal')
    assert.notEqual(task.taskId, original.taskId)
    assert.notEqual(task.threadId, original.threadId)
    assert.equal(searchApi.diagnostics().requestCount, 1, 'The Goal issued a plugin search')
  }

  return {
    codexConfigToml: 'web_search = "cached"',

    async prepareApp({ appEnvironment, control }) {
      assert.ok(appEnvironment.HOME, 'The desktop runner must provide an isolated HOME')
      // This custom provider has no standalone endpoint. Hosted search needs full Responses.
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify([{ slug: DEFAULT_MODEL_ID, fields: { use_responses_lite: false } }])
      )
      searchApi = createSearchApiFixture(control.url)
      configFile = join(appEnvironment.HOME, '.config', 'wework-web-search', 'config.json')
      appEnvironment.WEWORK_SEARCH_CONFIG = configFile
      missingCredential = join(dirname(configFile), 'missing-credential')
      await mkdir(dirname(dirname(configFile)), { recursive: true, mode: 0o700 })
      await mkdir(dirname(configFile), { mode: 0o700 })
      ownsConfigDirectory = true
      try {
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
      } catch {
        await rm(dirname(configFile), { recursive: true, force: true })
        throw new Error('Isolated search failure configuration could not be prepared')
      }
    },

    async verify(control) {
      // A hidden Electron window may never get an idle callback. Use the
      // normal on-demand installation path before inspecting the real cache.
      const bundled = JSON.parse(
        await control.command('ensureBundledPluginUpdated', 'body', {
          value: PLUGIN,
          timeoutMs: workbenchReadyTimeoutMs,
        })
      )
      assert.equal(bundled.state?.status, 'ready', 'The default search plugin must be ready')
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
      const projectId = await createSingleRootLocalProject(
        control,
        workspacePath,
        'builtin-web-search',
        uiTimeoutMs
      )
      await selectE2EModel(control)
      active = true
      const original = await send(control, 'native')
      await send(control, 'configuration', original)
      assert.equal(configurationObserved, true)
      await send(control, 'unconfigured', original)
      assert.equal(searchFailureObserved, true)
      const configuration = JSON.parse(await readFile(configFile, 'utf8'))
      configuration.providers[SUCCESS_PROVIDER] = searchApi.provider
      configuration.default_provider = SUCCESS_PROVIDER
      await writeFile(configFile, JSON.stringify(configuration), { mode: 0o600 })
      await send(control, 'success', original)
      assert.equal(searchSuccessObserved, true)
      await send(control, 'continuation', original)
      await verifyInitialGoal(control, projectId, original)
      assert.deepEqual(
        [...completed],
        ['native', 'configuration', 'unconfigured', 'success', 'continuation', 'goal']
      )
      assert.equal(successfulAnswerObserved, true)
      console.log(
        '[builtin-web-search-success]',
        JSON.stringify({
          configurationObserved,
          verification: 'protocol-integration',
          searchApiMocked: true,
          searchRequestCount: searchApi.diagnostics().requestCount,
          searchFailureObserved,
          searchSuccessObserved,
          successfulAnswerObserved,
          searchResultCount,
          continuedSameTaskAndThread: true,
          completed: [...completed],
          searchApi: searchApi.diagnostics(),
        })
      )
    },

    async handleHttp(request, response, url) {
      if (searchApi?.handleHttp(request, response, url)) return true
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body.input ?? [])
      if (!input.includes(PREFIX)) return false
      try {
        assertPublicOutput(input)
        const id = `${PREFIX}_${phase}`
        let events
        if (codexRequestKind(body) === 'prewarm') {
          events = [assistantMessage('Ready')]
        } else if (phase === 'native' || phase === 'goal') {
          events = nativeSearchEvents(body)
        } else if (phase === 'continuation') {
          assert.equal(searchFailureObserved, true)
          assert.equal(searchSuccessObserved, true)
          completed.add(phase)
          events = [assistantMessage(completion())]
        } else {
          const isConfiguration = phase === 'configuration'
          const isSuccess = phase === 'success'
          const callId = isConfiguration ? CONFIG_CALL : isSuccess ? SUCCESS_CALL : SEARCH_CALL
          if (requestContainsToolOutput(body, callId)) {
            let answer = completion()
            if (isConfiguration) inspectConfiguration(body)
            else if (isSuccess) answer = inspectSuccess(body)
            else inspectFailure(body)
            completed.add(phase)
            events = [assistantMessage(answer)]
          } else {
            if (!isConfiguration)
              assert.equal(
                configurationObserved,
                true,
                'Verify isolated settings before invoking search'
              )
            if (isSuccess) {
              assert.equal(searchFailureObserved, true)
              beforeSuccessInput ??= visibleText(modelRequestTexts(body))
              for (const value of [searchApi.expectedResult.snippet, searchApi.expectedResult.url])
                assert.equal(
                  input.includes(value),
                  false,
                  'Search results were supplied before MCP'
                )
            }
            events = mcpToolRequestEvents(body, {
              toolName: isConfiguration ? 'get_search_configuration' : 'web_search',
              argumentsValue: isConfiguration
                ? {}
                : {
                    query: isSuccess ? searchApi.query : PREFIX,
                    provider: isSuccess ? SUCCESS_PROVIDER : PROVIDER,
                    max_results: 3,
                  },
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
      if (ownsConfigDirectory) await rm(dirname(configFile), { recursive: true, force: true })
    },

    diagnostics: () => ({
      phase,
      configurationObserved,
      searchFailureObserved,
      searchSuccessObserved,
      successfulAnswerObserved,
      searchResultCount,
      verification: 'protocol-integration',
      searchApiMocked: true,
      searchApi: searchApi?.diagnostics(),
      completed: [...completed],
      failure: modelFailure?.message,
    }),
  }
}
