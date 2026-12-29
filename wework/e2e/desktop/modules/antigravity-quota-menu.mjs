import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from './shared.mjs'
import { currentRuntimeTaskFromDebugSnapshot } from './workspace-flows.mjs'

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const windowsQuote = value => `"${value.replaceAll('%', '%%')}"`

// Protocol integration test: simulates only the external Google quota API responses via a test
// CLI because CI has no Google OAuth account, while keeping Electron, React, IPC, Executor
// SQLite storage, isolated profile staging, account switching, and GroupedChild execution real.
// Real Antigravity binary isolation and `usage --json` execution are verified separately in
// `antigravity-runtime.scenario.mjs`.
const cliScript = mode => `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const mode = ${JSON.stringify(mode)}
const args = process.argv.slice(2)
if (args[0] === 'usage' && args.includes('--json')) {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const tokenPath = join(home, '.gemini', 'antigravity-cli', 'authstore.enc')
  let marker = ''
  try {
    marker = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    process.stderr.write('Error: Please sign in to view account usage.\\n')
    process.exit(1)
  }
  if (marker !== 'wework-antigravity-e2e-signed-in') {
    process.stderr.write('Error: Please sign in to view account usage.\\n')
    process.exit(1)
  }
  const groupsByMode = {
    'account-a': [
      {
        name: 'Gemini Models',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: 0.86,
            reset_time: '2026-12-19T21:59:31Z'
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remaining_fraction: 0.64,
            reset_time: '2026-12-14T07:30:21Z'
          }
        ]
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: 0.92
          },
          {
            id: '3p-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remaining_fraction: 1
          }
        ]
      }
    ],
    'account-b': [
      {
        name: 'Gemini Models',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: 0.40,
            reset_time: '2026-12-20T12:00:00Z'
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remaining_fraction: 0.25,
            reset_time: '2026-12-15T09:00:00Z'
          }
        ]
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: 0.80
          },
          {
            id: '3p-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remaining_fraction: 0.70
          }
        ]
      }
    ],
    empty: []
  }
  const groups = groupsByMode[mode]
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: { groups }
    }
  }) + '\\n')
  process.exit(0)
}

if (args[0] === 'acp') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const req = JSON.parse(trimmed)
    if (req.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }
        }
      }) + '\\n')
      return
    }
    if (req.method === 'session/new') {
      const enterprise = mode !== 'account-a'
      const modelOptions = [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        ...(enterprise ? [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] : []),
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
        { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }
      ]
      const availableModels = [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
        { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
        { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
        { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
        { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
        { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
        ...(enterprise
          ? [
              { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
              { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
              { modelId: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' }
            ]
          : []),
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
        { modelId: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
        { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
        { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        { modelId: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
        { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
        { modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' }
      ]
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          sessionId: 'antigravity-quota-e2e-session',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: modelOptions
            },
            {
              id: 'thought_level',
              name: 'Thinking Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' }
              ]
            }
          ],
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels
          }
        }
      }) + '\\n')
      return
    }
    if (req.method === 'session/prompt') {
      const sessionId = req.params?.sessionId || 'antigravity-quota-e2e-session'
      const notify = update =>
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update }
          }) + '\\n'
        )
      // Antigravity ACP search_web sends no rawOutput/content on completion.
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_web_search_e2e',
        name: 'search_web',
        kind: 'search',
        status: 'in_progress',
        title: '"antigravity.google plans" on Web',
        rawInput: { domain: 'antigravity.google', query: 'antigravity.google plans' }
      })
      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_web_search_e2e',
        name: 'search_web',
        kind: 'search',
        status: 'completed',
        title: '"antigravity.google plans" on Web',
        rawInput: { domain: 'antigravity.google', query: 'antigravity.google plans' }
      })
      notify({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_json_output_e2e',
        name: 'inspect_quota',
        kind: 'other',
        status: 'in_progress',
        title: 'Inspect quota',
        rawInput: { scope: 'weekly' }
      })
      notify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_json_output_e2e',
        name: 'inspect_quota',
        kind: 'other',
        status: 'completed',
        title: 'Inspect quota',
        rawInput: { scope: 'weekly' },
        rawOutput: { matches: ['plans.md'] }
      })
      notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Antigravity ACP search completed.' }
      })
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { stopReason: 'end_turn' }
        }) + '\\n'
      )
      return
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n')
  })
}
`

async function closeSettingsMenu(control) {
  const settingsMenuItem = testId('settings-menu-button')
  if (Number(await control.command('getElementCount', settingsMenuItem, { visible: true })) > 0) {
    await control.command('press', settingsMenuItem, { key: 'Escape' })
    await control.command('waitFor', settingsMenuItem, { visible: false })
  }
}

async function waitForQuotaAvailabilitySettled(control, timeoutMs) {
  const settingsMenu = testId('settings-menu')
  await until(
    () =>
      control.command('getAttribute', settingsMenu, {
        value: 'data-antigravity-quota-state',
      }),
    state => state === 'ready',
    'Antigravity quota availability check did not settle',
    timeoutMs
  )
}

const ANTIGRAVITY_PROVIDER = 'antigravity'
const ANTIGRAVITY_OPTION_PREFIX = 'model-option-acp:["antigravity",'
const CONSUMER_VISIBLE_MODELS = [
  'Claude Opus 5.5',
  'Claude Sonnet 5.5',
  'Gemini 4 Carbon',
  'Gemini 4 Hydrogen',
  'Gemini 4 Neon',
  'Orchestrator (Carbon)',
  'Orchestrator (Neon)',
]
const ENTERPRISE_VISIBLE_MODELS = [
  ...CONSUMER_VISIBLE_MODELS,
  'Gemini 4 Argon',
  'Orchestrator (Argon)',
].sort()

async function openAntigravityModelMenu(control, projectRow, uiTimeoutMs) {
  if (projectRow) {
    // Remount the workbench pane so useConversationToolCatalog refreshes provider availability
    // after saving Antigravity via executor RPC (matching the real Settings -> Back flow).
    await control.command('navigate', 'body', { value: '/settings/harnesses' })
    await control.command('waitFor', testId('settings-back-button'), {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', testId('settings-back-button'))
    await control.command('waitFor', projectRow, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('hover', projectRow)
    await control.command(
      'clickWhenEnabled',
      `${projectRow} ${testId('project-new-conversation-button')}`
    )
    const tool = testId('workbench-harness-selector')
    await control.command('waitFor', tool, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
    const antigravityTool = testId(`workbench-conversation-tool-acp:${ANTIGRAVITY_PROVIDER}`)
    await control.command('clickWhenEnabled', tool)
    await control.command('waitFor', antigravityTool, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', antigravityTool)
    await control.command('waitFor', tool, { text: 'Antigravity', timeoutMs: uiTimeoutMs })
  }
  const trigger = testId('model-selector-button')
  const menu = testId('model-selector-menu')
  const toggle = testId('model-advanced-toggle')
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', menu, { visible: true, timeoutMs: uiTimeoutMs })
  if (Number(await control.command('getElementCount', toggle, { visible: true })) === 1) {
    await control.command('clickWhenEnabled', toggle)
  }
  return { trigger, menu }
}

function isNativeAntigravityOptionId(testIdValue) {
  if (!testIdValue.startsWith(ANTIGRAVITY_OPTION_PREFIX)) return false
  try {
    const [, nativeModelId] = JSON.parse(testIdValue.slice('model-option-acp:'.length))
    // Managed local/cloud catalog models delegated to Antigravity encode a JSON tuple
    // key starting with `[` (see antigravityCatalogModels.ts).
    return typeof nativeModelId === 'string' && !nativeModelId.startsWith('[')
  } catch {
    return false
  }
}

async function readVisibleAntigravityModelOptions(control, menu, expectedCount) {
  const { testIds } = JSON.parse(await control.command('snapshot', menu))
  const optionIds = testIds.filter(isNativeAntigravityOptionId)
  if (optionIds.length !== expectedCount) {
    return { optionIds, labels: [] }
  }
  const labels = []
  for (const id of optionIds) {
    const text = await control.command('getText', `${menu} [data-testid=${JSON.stringify(id)}]`)
    labels.push(text.trim())
  }
  return { optionIds, labels }
}

async function verifyAntigravityModelSelectionList({
  control,
  projectRow,
  expectedModels,
  forbiddenModels,
  uiTimeoutMs,
  captureName,
  capture,
}) {
  const { trigger, menu } = await openAntigravityModelMenu(control, projectRow, uiTimeoutMs)
  try {
    const observed = await until(
      () => readVisibleAntigravityModelOptions(control, menu, expectedModels.length),
      ({ labels }) =>
        labels.length === expectedModels.length &&
        expectedModels.every(label => labels.some(text => text.includes(label))) &&
        forbiddenModels.every(label => labels.every(text => !text.includes(label))),
      `Antigravity model selector did not render expected list: ${expectedModels.join(', ')}`,
      uiTimeoutMs
    )
    assert.equal(
      observed.optionIds.length,
      expectedModels.length,
      'Antigravity model selector must list only available model families and orchestrators'
    )
    for (const forbidden of forbiddenModels) {
      assert.ok(
        observed.labels.every(text => !text.includes(forbidden)),
        `Antigravity model selector must hide unavailable model ${forbidden}`
      )
    }
    const argonOption = `${menu} [data-testid=${JSON.stringify('model-option-acp:["antigravity","gemini-pro-orchestrator-argon"]')}]`
    assert.equal(
      Number(await control.command('getElementCount', argonOption)),
      forbiddenModels.includes('Orchestrator (Argon)') ? 0 : 1
    )
    if (captureName) {
      await capture?.(captureName)
    }
  } finally {
    if (Number(await control.command('getElementCount', menu, { visible: true })) > 0) {
      await control.command('setExpanded', trigger, { value: 'false', visible: true })
      await control.command('waitFor', menu, { visible: false, timeoutMs: uiTimeoutMs })
    }
  }
}

async function verifyAntigravityWebSearchRendering({ control, uiTimeoutMs, capture }) {
  const assistant = testId('message-assistant')
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
    value: 'Verify Antigravity search_web rendering',
  })
  await control.command('clickWhenEnabled', testId('send-message-button'))
  await control.command('waitFor', assistant, {
    text: 'Antigravity ACP search completed.',
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('pause-response-button'), {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('waitFor', testId('web-search-sources-chip'), {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', testId('final-processing-toggle'))
  await control.command('clickWhenEnabled', testId('processing-summary-toggle'))
  await control.command(
    'clickWhenEnabled',
    '[data-processing-block-id="call_web_search_e2e"] [data-tool-detail-toggle]'
  )
  const webSearchResults = testId('web-search-activity-results')
  await control.command('waitFor', webSearchResults, {
    visible: true,
    text: 'antigravity.google plans | antigravity.google',
    timeoutMs: uiTimeoutMs,
  })
  assert.ok(
    Number(await control.command('getElementCount', testId('web-search-source-icon'))) >= 1,
    'Domain-scoped ACP web_search must render its source icon'
  )
  await control.command(
    'clickWhenEnabled',
    '[data-processing-block-id="call_json_output_e2e"] [data-tool-detail-toggle]'
  )
  await control.command('waitFor', testId('generic-tool-output'), {
    visible: true,
    text: 'plans.md',
    timeoutMs: uiTimeoutMs,
  })
  const assistantText = await control.command('getText', assistant)
  assert.doesNotMatch(
    assistantText,
    /Tool returned no content|工具未返回内容|on Web/,
    'ACP web_search must render as a web search activity without missing-output copy'
  )
  await capture?.('acp-conversation-12-antigravity-web-search.png')

  const task = currentRuntimeTaskFromDebugSnapshot(
    JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  )
  assert.ok(task?.taskId, 'Antigravity web search turn must create a runtime task')
  const transcript = await until(
    () =>
      requestExecutor(control, 'runtime.tasks.transcript', { taskId: task.taskId }, uiTimeoutMs),
    response =>
      Array.isArray(response?.messages) &&
      response.messages.some(
        message =>
          message.role === 'assistant' &&
          Array.isArray(message.blocks) &&
          message.blocks.some(block => block.id === 'call_web_search_e2e')
      ),
    'Executor transcript must persist the normalized ACP web_search and structured tool output blocks',
    uiTimeoutMs
  )
  const assistantRecord = transcript.messages.find(
    message =>
      message.role === 'assistant' &&
      Array.isArray(message.blocks) &&
      message.blocks.some(block => block.id === 'call_web_search_e2e')
  )
  const webBlock = assistantRecord.blocks.find(block => block.id === 'call_web_search_e2e')
  assert.equal(webBlock.tool_name, 'web_search')
  assert.deepEqual(webBlock.tool_input, {
    domain: 'antigravity.google',
    query: 'antigravity.google plans',
  })
  const jsonOutputBlock = assistantRecord.blocks.find(block => block.id === 'call_json_output_e2e')
  assert.equal(jsonOutputBlock.tool_name, 'Inspect quota')
  assert.deepEqual(JSON.parse(jsonOutputBlock.tool_output), { matches: ['plans.md'] })
}

export async function verifyAntigravityAccountMenuQuota({
  control,
  executorHome,
  projectRow,
  resultDir,
  probeTimeoutMs,
  uiTimeoutMs,
  capture,
}) {
  const settingsButton = testId('settings-button')
  const settingsMenuItem = testId('settings-menu-button')
  const quotaButton = testId('antigravity-usage-menu-button')
  const quotaPanel = testId('antigravity-usage-detail-panel')

  await control.command('clickWhenEnabled', settingsButton)
  await control.command('waitFor', settingsMenuItem, { visible: true })
  await waitForQuotaAvailabilitySettled(control, uiTimeoutMs)
  assert.equal(
    Number(await control.command('getElementCount', quotaButton)),
    0,
    'Antigravity quota must stay hidden before an Antigravity account is signed in'
  )
  await closeSettingsMenu(control)

  const binDir = join(resultDir, 'antigravity-quota-bin')
  await mkdir(binDir, { recursive: true })
  const writeLauncher = async mode => {
    // Native shim resolution can launch Node directly, without the wrapper environment.
    const name = `agy-${mode}`
    const scriptPath = join(binDir, `${name}.mjs`)
    await writeFile(scriptPath, cliScript(mode), 'utf8')
    const file = join(binDir, process.platform === 'win32' ? `${name}.cmd` : name)
    const content =
      process.platform === 'win32'
        ? `@echo off\r\n${[process.execPath, scriptPath].map(windowsQuote).join(' ')} %*\r\n`
        : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`
    await writeFile(file, content, { mode: 0o755 })
    return file
  }
  const executableA = await writeLauncher('account-a')
  const executableB = await writeLauncher('account-b')
  const executableEmpty = await writeLauncher('empty')

  const profileAppDir = join(
    executorHome,
    'runtime-work',
    'antigravity-profiles',
    'default',
    'antigravity-acp'
  )
  const tokenFile = join(profileAppDir, 'authstore.enc')
  await mkdir(profileAppDir, { recursive: true })
  await writeFile(tokenFile, 'wework-antigravity-e2e-signed-in', { mode: 0o600 })

  try {
    const saved = await requestExecutor(
      control,
      'runtime.runner.acp_provider.save',
      { id: 'antigravity', kind: 'antigravity', executable: executableA },
      probeTimeoutMs
    )
    assert.equal(saved.available, true)
    assert.equal(saved.quota_available, true)
    const consumerCatalog = (
      await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
    ).models.filter(model => model.provider_instance_id === ANTIGRAVITY_PROVIDER)
    assert.ok(
      consumerCatalog.every(
        model =>
          model.model_id !== 'gemini-pro-orchestrator-argon' &&
          !(model.provider_model_aliases ?? []).includes('gemini-pro-orchestrator-argon')
      ),
      'Consumer Antigravity catalog must drop stale Orchestrator (Argon) and its alias'
    )
    assert.ok(
      consumerCatalog.some(model => model.model_id === 'gemini-pro-orchestrator-neon') &&
        consumerCatalog.some(model => model.model_id === 'gemini-pro-orchestrator'),
      'Consumer Antigravity catalog must keep Orchestrator entries backed by available models'
    )
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
    await verifyAntigravityModelSelectionList({
      control,
      projectRow,
      expectedModels: CONSUMER_VISIBLE_MODELS,
      forbiddenModels: ['Orchestrator (Argon)', 'Gemini 4 Argon'],
      uiTimeoutMs,
      captureName: 'acp-conversation-11-antigravity-model-list.png',
      capture,
    })

    await control.command('clickWhenEnabled', settingsButton)
    await control.command('waitFor', quotaButton, { visible: true })
    await control.command('clickWhenEnabled', quotaButton)
    await control.command('waitFor', quotaPanel, { visible: true })
    const panelText = await until(
      () => control.command('getText', quotaPanel),
      text =>
        typeof text === 'string' &&
        text.includes('Gemini') &&
        text.includes('Claude / GPT') &&
        text.includes('64%') &&
        text.includes('86%') &&
        text.includes('100%') &&
        text.includes('92%'),
      'Antigravity grouped quota rows did not render in the account menu',
      uiTimeoutMs
    )
    assert.ok(panelText.includes('Gemini') && panelText.includes('Claude / GPT'))
    await capture?.('acp-conversation-10-antigravity-quota.png')

    // Switching to another Antigravity account while the menu stays expanded must replace
    // Account A's quota immediately rather than continuing to display stale numbers.
    const savedB = await requestExecutor(
      control,
      'runtime.runner.acp_provider.save',
      { id: 'antigravity', kind: 'antigravity', executable: executableB },
      probeTimeoutMs
    )
    assert.equal(savedB.available, true)
    assert.equal(savedB.quota_available, true)
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
    await until(
      () => control.command('getText', quotaPanel),
      text =>
        typeof text === 'string' &&
        text.includes('25%') &&
        text.includes('40%') &&
        text.includes('70%') &&
        text.includes('80%') &&
        !text.includes('64%') &&
        !text.includes('86%'),
      'Switching Antigravity accounts did not replace previous account quota in the open menu',
      uiTimeoutMs
    )

    // An empty quota payload must render the unavailable fallback instead of a blank panel.
    const savedEmpty = await requestExecutor(
      control,
      'runtime.runner.acp_provider.save',
      { id: 'antigravity', kind: 'antigravity', executable: executableEmpty },
      probeTimeoutMs
    )
    assert.equal(savedEmpty.available, true)
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
    await until(
      () => control.command('getText', quotaPanel),
      text =>
        typeof text === 'string' &&
        (text.includes('暂无数据') || text.includes('Unavailable')) &&
        !text.includes('25%'),
      'Empty Antigravity quota payload left the detail panel blank',
      uiTimeoutMs
    )
    await closeSettingsMenu(control)
    const enterpriseCatalog = (
      await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
    ).models.filter(model => model.provider_instance_id === ANTIGRAVITY_PROVIDER)
    assert.ok(
      enterpriseCatalog.some(model => model.model_id === 'gemini-4-argon-high') &&
        enterpriseCatalog.some(model => model.model_id === 'gemini-pro-orchestrator-argon'),
      'Enterprise Antigravity catalog must keep Orchestrator (Argon) when Gemini 4 Argon is available'
    )
    await verifyAntigravityModelSelectionList({
      control,
      projectRow: null,
      expectedModels: ENTERPRISE_VISIBLE_MODELS,
      forbiddenModels: [],
      uiTimeoutMs,
      capture,
    })
    await verifyAntigravityWebSearchRendering({
      control,
      uiTimeoutMs,
      capture,
    })
  } finally {
    await requestExecutor(
      control,
      'runtime.runner.acp_provider.remove',
      { id: 'antigravity' },
      uiTimeoutMs
    )
    await rm(tokenFile, { force: true })
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')
  }

  await control.command('clickWhenEnabled', settingsButton)
  await control.command('waitFor', settingsMenuItem, { visible: true })
  await waitForQuotaAvailabilitySettled(control, uiTimeoutMs)
  await control.command('waitFor', quotaButton, { visible: false })
  assert.equal(
    Number(await control.command('getElementCount', quotaButton)),
    0,
    'Antigravity quota must hide again after removing the signed-in Antigravity provider'
  )
  await closeSettingsMenu(control)
}
