import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, PLUGIN_MARKETPLACE_NAME, PLUGIN_NAME } from './shared.mjs'
import {
  beginInteractivePluginConfiguration,
  completeInteractivePluginConfiguration,
  prepareInteractivePluginConfiguration,
} from './plugin-configuration-interactive.mjs'

const SECONDARY = 'desktop-e2e-configuration-ready'
const PLAIN = 'desktop-e2e-without-configuration'
const SECTION = testId('plugin-configuration-section')
const OPEN = testId('plugin-configuration-open')
const ERROR = testId('plugin-detail-action-error')

export async function preparePluginConfigurationFixture(marketplacePath, executorHome) {
  const evidence = name => join(executorHome, `${name}-configuration.json`)
  const failure = join(executorHome, 'desktop-e2e-configuration-failure')
  const script = [
    "import { readFile, writeFile, realpath, rename } from 'node:fs/promises'",
    "import { existsSync } from 'node:fs'",
    'const [counter, failure] = process.argv.slice(2)',
    'let count = 0',
    "try { count = JSON.parse(await readFile(counter, 'utf8')).count } catch (error) { if (error.code !== 'ENOENT') throw error }",
    'const temporary = counter + "." + process.pid + ".tmp"',
    'await writeFile(temporary, JSON.stringify({ count: count + 1, cwd: await realpath(process.cwd()) }))',
    'await rename(temporary, counter)',
    "if (existsSync(failure)) { process.stderr.write('private-configuration-fixture-detail'); process.exitCode = 1 }",
    "else process.stdout.write(JSON.stringify({ status: 'configured' }) + '\\n')",
    '',
  ].join('\n')
  for (const name of [PLUGIN_NAME, SECONDARY, PLAIN]) {
    const root = join(marketplacePath, 'plugins', name)
    await mkdir(join(root, '.codex-plugin'), { recursive: true })
    if (name !== PLUGIN_NAME) {
      await mkdir(join(root, 'skills', name), { recursive: true })
      await writeFile(
        join(root, '.codex-plugin/plugin.json'),
        JSON.stringify({
          name,
          version: '0.1.0',
          description: 'Configuration isolation fixture',
          skills: './skills/',
          interface: { displayName: name, shortDescription: 'Configuration isolation fixture' },
        })
      )
      await writeFile(
        join(root, 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Verify local configuration isolation.\n---\n`
      )
    }
    if (name === PLAIN) continue
    await mkdir(join(root, 'scripts'), { recursive: true })
    await writeFile(join(root, 'scripts/configuration-fixture.mjs'), script)
    await writeFile(
      join(root, 'wework.configuration.json'),
      JSON.stringify({
        title: 'Local fixture defaults',
        description: 'Open independent plugin settings without changing application authorization.',
        command: [
          process.execPath,
          'scripts/configuration-fixture.mjs',
          evidence(name),
          name === PLUGIN_NAME ? failure : `${failure}-unused`,
        ],
        timeoutSeconds: 15,
      })
    )
  }
  const manifestPath = join(marketplacePath, '.agents/plugins/marketplace.json')
  const marketplace = JSON.parse(await readFile(manifestPath, 'utf8'))
  const interactive = await prepareInteractivePluginConfiguration(marketplacePath, executorHome)
  marketplace.plugins.push(
    ...[SECONDARY, PLAIN].map(name => ({
      name,
      source: { source: 'local', path: `./plugins/${name}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_USE' },
      category: 'Developer Tools',
    })),
    interactive.marketplaceEntry
  )
  await writeFile(manifestPath, JSON.stringify(marketplace))
  return { evidence, failure, manifestPath, interactive }
}

async function counter(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function openFixture(control, name, refresh = false) {
  await control.command('click', testId('plugin-detail-back-button'))
  await control.command('waitFor', testId('plugins-search-input'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  if (refresh) {
    await control.command('clickWhenEnabled', testId('plugins-refresh-button'), {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', testId('plugins-refresh-button'), {
      enabled: true,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await control.command('fill', testId('plugins-search-input'), { value: name })
  await control.command(
    'clickWhenEnabled',
    testId(`plugin-marketplace-row-${PLUGIN_MARKETPLACE_NAME}:${name}@${PLUGIN_MARKETPLACE_NAME}`),
    { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
  )
  await control.command('waitFor', testId('plugin-detail-capabilities'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
}

export async function verifyPluginConfiguration({ control, fixture, codexHome, authMarker }) {
  for (const name of [SECONDARY, PLAIN]) {
    await requestExecutor(
      control,
      'codex.app_server_request',
      {
        method: 'plugin/install',
        params: { marketplacePath: fixture.manifestPath, pluginName: name },
      },
      DEFAULT_STEP_TIMEOUT_MS
    )
    const installedManifest = JSON.parse(
      await readFile(
        join(
          codexHome,
          'plugins/cache',
          PLUGIN_MARKETPLACE_NAME,
          name,
          '0.1.0',
          '.codex-plugin/plugin.json'
        ),
        'utf8'
      )
    )
    assert.equal(installedManifest.name, name, 'Configuration fixture cache has the wrong identity')
    assert.equal(
      installedManifest.version,
      '0.1.0',
      'Configuration fixture cache has the wrong version'
    )
  }
  const installed = await requestExecutor(
    control,
    'codex.app_server_request',
    { method: 'config/read', params: { includeLayers: false } },
    DEFAULT_STEP_TIMEOUT_MS
  )
  for (const name of [SECONDARY, PLAIN]) {
    assert.equal(
      Object.hasOwn(installed.config?.plugins ?? {}, `${name}@${PLUGIN_MARKETPLACE_NAME}`),
      true,
      `Configuration isolation requires the installed ${name} plugin configuration`
    )
  }
  await control.command('waitFor', SECTION, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('waitFor', testId('plugin-connector-section'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', testId('plugin-detail-capabilities'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const metrics = JSON.parse(
    await control.command(
      'getElementMetrics',
      `${testId('plugin-connector-section')}, ${SECTION}, ${testId('plugin-detail-capabilities')}`
    )
  )
  assert.equal(metrics.length, 3, 'Expected authorization, configuration, and capability sections')
  const [auth, configuration, capabilities] = metrics
  assert.ok(
    auth.bottom <= configuration.top && configuration.bottom <= capabilities.top,
    'Plugin configuration must appear after application authorization and before capabilities'
  )
  const sectionText = await control.command('getText', SECTION)
  assert.ok(sectionText.includes('Local fixture defaults'))
  assert.ok(
    !sectionText.includes('configuration-fixture.mjs'),
    'Configuration metadata exposed its command'
  )
  // Seed only this isolated fixture's authorization marker to observe unwanted logout.
  const authorization = 'configuration-must-preserve-authorization\n'
  await writeFile(authMarker, authorization)
  const initialInteractive = await beginInteractivePluginConfiguration({
    control,
    fixture: fixture.interactive,
    codexHome,
    manifestPath: fixture.manifestPath,
    selectPlugin: (name, refresh) => openFixture(control, name, refresh),
  })
  await openFixture(control, PLUGIN_NAME)
  for (const expected of [1, 2]) {
    await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
    const state = await until(
      () => counter(fixture.evidence(PLUGIN_NAME)),
      value => value?.count === expected,
      `Configuration click ${expected} did not execute its process`
    )
    assert.equal(
      state.cwd,
      await realpath(
        join(codexHome, 'plugins/cache', PLUGIN_MARKETPLACE_NAME, PLUGIN_NAME, '0.1.0')
      )
    )
    await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
    assert.equal(
      await readFile(authMarker, 'utf8'),
      authorization,
      'Configuration invoked application logout'
    )
  }
  await writeFile(fixture.failure, 'fail this configuration process\n')
  await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await until(
    () => counter(fixture.evidence(PLUGIN_NAME)),
    value => value?.count === 3,
    'The failing configuration command did not run'
  )
  await control.command('waitFor', ERROR, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.ok(
    (await control.command('getText', ERROR)).trim(),
    'Configuration failure was not visible'
  )
  assert.ok(
    !(await control.command('getText', ERROR)).includes('private-configuration-fixture-detail')
  )
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.equal(
    await readFile(authMarker, 'utf8'),
    authorization,
    'Failed configuration removed authorization'
  )

  await control.command('click', testId('plugin-detail-back-button'))
  await control.command('clickWhenEnabled', testId('plugins-refresh-button'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', testId('plugins-refresh-button'), {
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('fill', testId('plugins-search-input'), { value: SECONDARY })
  await control.command(
    'clickWhenEnabled',
    testId(
      `plugin-marketplace-row-${PLUGIN_MARKETPLACE_NAME}:${SECONDARY}@${PLUGIN_MARKETPLACE_NAME}`
    )
  )
  await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await until(
    () => counter(fixture.evidence(SECONDARY)),
    value => value?.count === 1,
    'One plugin configuration failure blocked another plugin'
  )
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.equal(
    Number(await control.command('getElementCount', ERROR)),
    0,
    'The first plugin configuration error leaked into another plugin detail'
  )
  await openFixture(control, PLAIN)
  assert.equal(
    Number(await control.command('getElementCount', SECTION)),
    0,
    'A plugin without a configuration descriptor displayed the configuration section'
  )
  await control.command('waitFor', '[data-testid^="plugin-detail-toggle-"]', {
    enabled: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await rm(fixture.failure)
  await openFixture(control, PLUGIN_NAME)
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await completeInteractivePluginConfiguration({
    control,
    fixture: fixture.interactive,
    initial: initialInteractive,
    selectPlugin: name => openFixture(control, name),
  })
  await openFixture(control, PLUGIN_NAME)
  await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await until(
    () => counter(fixture.evidence(PLUGIN_NAME)),
    value => value?.count === 4,
    'An interactive configuration failure blocked a command configuration'
  )
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  assert.equal(Number(await control.command('getElementCount', ERROR)), 0)
  assert.equal(await readFile(authMarker, 'utf8'), authorization)
}
