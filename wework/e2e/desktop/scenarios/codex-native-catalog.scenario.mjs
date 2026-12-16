import { fetchLocalRuntimeJson } from '../modules/runtime-request.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { waitForSnapshot } from '../modules/conversation-layout.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { ACTIVE_COMPOSER_SELECTOR, DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'
import { createCodexProtocolGate } from '../modules/codex-protocol-gate.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { startModelRequestCapture } from '../modules/model-request-capture.mjs'
import { assertNativeModelContext } from '../modules/model-context-audit.mjs'
import { verifyLargeNativeCatalog } from '../modules/native-catalog-size.mjs'
import {
  createCatalogContextVerification,
  saveCatalogAndWaitForRestart,
  waitForCatalogRestart,
} from './codex-catalog-context.mjs'

const MODEL_ID = 'gpt-5.5'
const EDIT = `[data-testid="codex-catalog-edit-openai-${MODEL_ID}"]`
const ROW = `[data-testid="codex-official-model-row-openai-${MODEL_ID}"]`
const RESTORE = `[data-testid="codex-catalog-restore-openai-${MODEL_ID}"]`

export async function verifyLocalCodexSubscriptionRestartFocus(control) {
  const toggle = '[data-testid="local-codex-subscription-toggle"]'
  const confirm = 'local-codex-subscription-restart-confirm'
  const cancel = `${confirm}-cancel-button`
  const readyCount = control.readyCount
  await control.command('navigate', 'body', { value: '/settings/personal/models' })
  await control.command('waitFor', toggle, { enabled: true, timeoutMs: 5_000 })
  const initial = await control.command('getAttribute', toggle, { value: 'aria-checked' })
  assert.ok(['true', 'false'].includes(initial))
  await control.command('click', toggle)
  await control.command('waitFor', `${toggle}[aria-checked="${initial === 'false'}"]`, {
    timeoutMs: 5_000,
  })
  const focused = await waitForValue(
    () => control.command('getActiveElementTestId', 'body'),
    id => id === confirm || id === cancel,
    'The local subscription restart dialog did not focus an action',
    5_000
  )
  await control.command('nativePress', `[data-testid="${focused}"]`, { key: 'Escape' })
  await waitForSnapshot(
    control,
    snapshot => !snapshot.testIds.includes(confirm),
    'Escape did not dismiss the subscription restart dialog',
    5_000
  )
  await control.command('waitFor', `${toggle}[aria-checked="${initial}"]`, { timeoutMs: 5_000 })
  const preferences = JSON.parse(await control.command('getAppPreferences', 'body'))
  assert.equal(preferences.localCodexSubscriptionEnabled, initial === 'true')
  assert.equal(control.readyCount, readyCount, 'Cancelling restarted the desktop renderer')
  assert.equal(focused, cancel, 'The subscription restart dialog must initially focus Cancel')
}

async function verifyNewSkillInOpenConversation(control, codexHome) {
  const menu = '[data-testid="local-skill-autocomplete"]'
  const baseline = 'hot-install-baseline'
  const installed = 'hot-install-new'
  const install = async name => {
    const directory = join(codexHome, 'skills', name)
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Verify local skill discovery.\n---\nReturn a short summary.\n`
    )
  }
  const query = value => control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value })
  const option = name => `${menu} [data-testid="local-skill-option-${name}"]`

  try {
    await install(baseline)
    await query('$' + baseline)
    await control.command('waitFor', option(baseline))
    await query('')
    await control.command('waitFor', menu, { visible: false })

    await install(installed)
    await query('$' + installed)
    await control.command('waitFor', option(installed))
  } finally {
    await query('')
    await Promise.all(
      [baseline, installed].map(name =>
        rm(join(codexHome, 'skills', name), { recursive: true, force: true })
      )
    )
  }
}

async function enablePersistentModePreference(control) {
  const toggle = '[data-testid="general-persistent-mode-toggle"]'
  const timeoutMs = DEFAULT_STEP_TIMEOUT_MS
  await control.command('navigate', 'body', { value: '/settings/general' })
  await control.command('waitFor', `${toggle}[aria-checked="false"]`, { enabled: true, timeoutMs })
  await control.command('scrollIntoView', toggle)
  await control.command('clickWhenEnabled', toggle, { timeoutMs })
  await control.command('waitFor', `${toggle}[aria-checked="true"]`, { enabled: true, timeoutMs })
  await waitForValue(
    async () => JSON.parse(await control.command('getAppPreferences', 'body')),
    preferences => preferences.persistentModeEnabled === true,
    'Persistent mode was not saved in desktop preferences',
    timeoutMs
  )
  await control.command('navigate', 'body', { value: '/' })
}

async function verifyProjectAstraFixedModel(control) {
  const { workbench } = JSON.parse(await control.command('getWorkbenchDebugSnapshot'))
  const projectId = workbench?.currentProject?.id
  assert.ok(projectId, 'The native Catalog project must be active')
  const row = `[data-testid="project-row-${projectId}"]`
  const model = '[data-testid="local-project-model-select"]'
  const reasoning = '[data-testid="local-project-reasoning-select"]'
  const astra = 'runtime:gpt-6.3-astra'
  const timeoutMs = DEFAULT_STEP_TIMEOUT_MS

  await control.command('hover', row)
  await control.command('clickWhenEnabled', `[data-testid="project-menu-${projectId}"]`, {
    timeoutMs,
  })
  await control.command('clickWhenEnabled', `[data-testid="edit-project-${projectId}"]`, {
    timeoutMs,
  })
  await control.command('clickWhenEnabled', '[data-testid="local-project-settings-ai-tab"]', {
    timeoutMs,
  })
  await control.command('waitFor', model, { enabled: true, timeoutMs })
  await control.command('select', model, { value: astra })
  await control.command('waitFor', reasoning, { enabled: true, timeoutMs })
  await control.command('select', reasoning, { value: 'high' })
  await waitForValue(
    () => control.command('getValue', reasoning),
    value => value === 'high',
    'Project settings did not select Astra High',
    timeoutMs
  )
  await control.command('clickWhenEnabled', '[data-testid="save-local-project-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="local-project-edit-dialog"]', {
    visible: false,
    timeoutMs,
  })
  const picker = '[data-testid="model-selector-button"]'
  async function openAstraConversation() {
    await control.command('waitFor', row, { timeoutMs })
    await control.command('hover', row)
    await control.command(
      'clickWhenEnabled',
      `${row} [data-testid="project-new-conversation-button"]`,
      { timeoutMs }
    )
    await control.command('waitFor', picker, { enabled: true, timeoutMs })
    await waitForValue(
      () => control.command('getText', picker),
      label => /gpt[ -]6\.3[ -]astra/i.test(label),
      'The new conversation did not restore the project Astra model',
      timeoutMs
    )
  }
  await openAstraConversation()
  await control.command('clickWhenEnabled', picker, { timeoutMs })
  await control.command('waitFor', '[data-testid="model-reset-default-button"]', { timeoutMs })
  await control.command('waitFor', '[data-testid="model-selection-mode"]', {
    text: '固定模型',
    timeoutMs,
  })
  assert.equal(
    await control.command('getAttribute', '[data-testid="model-control-reasoning-track"]', {
      value: 'aria-valuetext',
    }),
    '高'
  )
  await control.command('waitFor', '[data-testid="model-persistent-mode-toggle"]', {
    visible: false,
    timeoutMs,
  })
  await control.command('press', 'body', { key: 'Escape' })

  const selectGoal = async () => {
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: '/goal' })
    await control.command('clickWhenEnabled', '[data-testid="slash-command-option-goal"]', {
      timeoutMs,
    })
  }
  const draft = '[data-testid="goal-draft-pill"]'
  await selectGoal()
  await control.command('waitFor', draft, { timeoutMs })
  await control.command('hover', draft)
  await control.command('clickWhenEnabled', '[data-testid="cancel-goal-draft-button"]', {
    timeoutMs,
  })
  await control.command('waitFor', draft, { visible: false, timeoutMs })

  await enablePersistentModePreference(control)
  await openAstraConversation()
  await selectGoal()
  await control.command('waitFor', picker, { text: '持续', timeoutMs })
  await control.command('waitFor', draft, { visible: false, timeoutMs })
  await control.command('clickWhenEnabled', picker, { timeoutMs })
  await control.command(
    'clickWhenEnabled',
    '[data-testid="model-persistent-mode-toggle"][aria-pressed="true"]',
    { timeoutMs }
  )
  await control.command(
    'waitFor',
    '[data-testid="model-control-reasoning-track"][aria-valuetext="高"]',
    { timeoutMs }
  )
  await control.command('press', 'body', { key: 'Escape' })
}

export function createDesktopScenario(options) {
  const context = createCatalogContextVerification({ ...options, modelId: MODEL_ID })
  const discoveryGate = createCodexProtocolGate(options)
  let bundledModels
  let overridePath
  let capture
  let unusedSkillBodies
  const captureDirectory = options.resultDir

  return {
    modelProviderId: 'openai',
    modelId: MODEL_ID,
    handleHttp: context.handleHttp,
    attachServer: context.attachServer,
    close: () => capture?.close(),
    async prepareApp({ appEnvironment, codexHome, control }) {
      const { stdout } = await promisify(execFile)(
        appEnvironment.CODEX_BINARY_PATH,
        ['debug', 'models', '--bundled'],
        { env: appEnvironment, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }
      )
      bundledModels = JSON.parse(stdout).models
      assert.ok(bundledModels.some(model => model.slug === MODEL_ID))
      capture = await startModelRequestCapture({ target: control.url, resultDir: captureDirectory })
      const skillRoot = new URL(
        '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/',
        import.meta.url
      )
      unusedSkillBodies = await Promise.all(
        (await readdir(skillRoot)).map(async name =>
          (await readFile(new URL(`${name}/SKILL.md`, skillRoot), 'utf8'))
            .replace(/^---[\s\S]*?---\s*/, '')
            .trim()
        )
      )
      // Reproduce the default OpenAI provider selected without a config override.
      const configPath = join(codexHome, 'config.toml')
      const config = await readFile(configPath, 'utf8')
      // Route only the model service to the fixture; keep the default provider selection.
      await writeFile(
        configPath,
        `openai_base_url = "${capture.url}/v1"\n${config.replace(/^model_provider = .*\n/m, '')}`
      )
      overridePath = join(
        appEnvironment.WEGENT_EXECUTOR_HOME,
        'capabilities',
        'model-catalog-overrides.json'
      )
      await discoveryGate.prepareApp({ appEnvironment })
    },
    async verify(control) {
      const origin = await control.command('getLocationOrigin', 'body')
      const readCatalog = async () => {
        const result = await fetchLocalRuntimeJson(control, `${origin}/wework/executor/v1/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'native-catalog',
            method: 'runtime.codex.catalog.overrides.read',
            params: { slugs: bundledModels.map(model => model.slug) },
          }),
        })
        assert.equal(result.ok, true, JSON.stringify(result.error))
        return result.result.models
      }
      const entries = await readCatalog()
      for (const model of bundledModels) {
        const entry = entries.find(entry => entry.slug === model.slug)
        assert.ok(entry, `Missing native Catalog: ${model.slug}`)
        assert.deepEqual(entry.baseline, model, `Native Catalog changed: ${model.slug}`)
      }
      const baseline = entries.find(entry => entry.slug === MODEL_ID).baseline
      await control.command('navigate', 'body', { value: '/settings/personal/models' })
      await control.command('clickWhenEnabled', '[data-testid="codex-models-details-toggle"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="codex-model-provider-toggle-openai"]'
      )
      await control.command('waitFor', `${EDIT}:not(:disabled)`)
      for (const { slug } of bundledModels) {
        const selector = `[data-testid="codex-catalog-edit-openai-${slug}"]`
        if (Number(await control.command('getElementCount', selector)) > 0) {
          assert.equal(Number(await control.command('getElementCount', `${selector}:disabled`)), 0)
        }
      }
      await control.command('clickWhenEnabled', EDIT)
      await control.command('waitFor', '[data-testid="codex-catalog-editor-dialog"]')
      await control.command('fill', '[data-testid="local-model-context-window-input"]', {
        value: '300001',
      })
      const executorLogPath = join(options.resultDir, 'executor.log')
      await saveCatalogAndWaitForRestart(control, executorLogPath)
      await control.command('waitFor', ROW, { text: '已自定义' })
      const persisted = JSON.parse(await readFile(overridePath, 'utf8'))
      assert.deepEqual(persisted, [
        {
          slug: MODEL_ID,
          fields: { context_window: 300001, max_context_window: 300001 },
        },
      ])
      const saved = (await readCatalog()).find(entry => entry.slug === MODEL_ID)
      assert.deepEqual(saved.baseline, baseline)
      assert.deepEqual(saved.effective, {
        ...baseline,
        context_window: 300001,
        max_context_window: 300001,
      })
      const concurrentEntry = {
        ...saved.effective,
        display_name: 'WEWORK_E2E_CONCURRENT_CATALOG',
        context_window: 300003,
        max_context_window: 300003,
      }
      await requestExecutor(
        control,
        'runtime.codex.catalog.overrides.write',
        { slug: MODEL_ID, entry: concurrentEntry },
        options.uiTimeoutMs
      )
      await discoveryGate.verifyOverlap(control)
      const refreshed = (await readCatalog()).find(entry => entry.slug === MODEL_ID)
      assert.deepEqual(
        refreshed.effective,
        concurrentEntry,
        'The concurrent idle restart lost the new Catalog'
      )
      const discovered = await requestExecutor(
        control,
        'runtime.codex.models.list',
        { includeHidden: true },
        options.uiTimeoutMs
      )
      assert.equal(
        discovered.data.find(model => model.id === MODEL_ID)?.displayName,
        concurrentEntry.display_name,
        'The restarted real Codex did not discover the updated Catalog'
      )
      await control.command('navigate', 'body', { value: '/' })
      await control.command('navigate', 'body', { value: '/settings/personal/models' })
      await control.command('clickWhenEnabled', '[data-testid="codex-models-details-toggle"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="codex-model-provider-toggle-openai"]'
      )
      await control.command('waitFor', ROW, { text: '已自定义' })
      const restoreLogOffset = (await readFile(executorLogPath, 'utf8')).length
      await control.command('clickWhenEnabled', RESTORE)
      await waitForCatalogRestart(control, executorLogPath, restoreLogOffset)
      await waitForSnapshot(
        control,
        snapshot =>
          snapshot.testIds.includes(`codex-official-model-row-openai-${MODEL_ID}`) &&
          !snapshot.text.includes('已自定义'),
        'Restoring the native Catalog did not restore its row without customization'
      )
      const restored = (await readCatalog()).find(entry => entry.slug === MODEL_ID)
      assert.deepEqual(restored.effective, baseline)
      assert.equal(restored.overridden, false)
      assert.deepEqual(JSON.parse(await readFile(overridePath, 'utf8')), [])
      await context.verify(control, baseline.display_name)
      await context.verifyActiveRestartProtection(control)
      await verifyNewSkillInOpenConversation(control, options.codexHome)
      await verifyProjectAstraFixedModel(control)
      await context.verifyPersistentMode(control)
      const requests = (await readFile(join(captureDirectory, 'model-requests.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map(JSON.parse)
        .filter(
          body =>
            body.model === MODEL_ID && JSON.stringify(body).includes('WEWORK_CATALOG_CONTEXT_500K')
        )
      assert.ok(requests.length >= 3, 'The independent model service missed the real conversation')
      const audits = requests.map(body =>
        assertNativeModelContext(body, baseline.base_instructions, unusedSkillBodies)
      )
      await writeFile(
        join(captureDirectory, 'model-context-audit.json'),
        JSON.stringify(
          { model: MODEL_ID, mockProcessId: capture.pid, requests: requests.length, audits },
          null,
          2
        )
      )
      await verifyLargeNativeCatalog(
        control,
        [baseline, entries.find(entry => entry.slug !== MODEL_ID).baseline],
        options.uiTimeoutMs
      )
      await verifyLocalCodexSubscriptionRestartFocus(control)
    },
  }
}
