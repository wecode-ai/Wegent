import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, PLUGIN_MARKETPLACE_NAME } from './shared.mjs'

const NAME = 'desktop-e2e-interactive-configuration'
const OPEN = testId('plugin-configuration-open')
const ERROR = testId('plugin-detail-action-error')

/** A real package process whose owner controls reopening and explicit completion. */
async function interactiveConfigurationProcess() {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { createInterface } = await import('node:readline')
  const [evidence, gate, failure, exited] = process.argv.slice(2)
  let count = 0
  let closed = false
  let watcher
  const input = createInterface({ input: process.stdin })
  const publish = (target, value) => {
    const temporary = `${target}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(value))
    fs.renameSync(temporary, target)
  }
  const save = status =>
    publish(evidence, { pid: process.pid, count, cwd: fs.realpathSync(process.cwd()), status })
  const finish = status => {
    if (closed) return
    closed = true
    save(status)
    publish(exited, { pid: process.pid, status })
    process.stdout.write(`${JSON.stringify({ status })}\n`)
    process.exitCode = status === 'error' ? 1 : 0
    watcher?.close()
    input.close()
    process.stdin.destroy()
  }
  const open = () => {
    if (closed) return
    if (fs.existsSync(failure)) {
      process.stderr.write('private-interactive-configuration-fixture-detail')
      finish('error')
      return
    }
    count += 1
    save('opened')
    process.stdout.write('{"status":"opened"}\n')
  }
  watcher = fs.watch(path.dirname(gate), (_event, filename) => {
    if (filename?.toString() !== path.basename(gate)) return
    const action = JSON.parse(fs.readFileSync(gate, 'utf8'))
    if (action.pid === process.pid && ['configured', 'cancelled'].includes(action.status))
      finish(action.status)
  })
  input.on('line', line => {
    if (line === 'open') open()
    else finish('error')
  })
  input.on('close', () => finish('cancelled'))
  process.once('SIGTERM', () => finish('cancelled'))
  process.once('SIGINT', () => finish('cancelled'))
  assertManaged()
  open()

  function assertManaged() {
    if (process.env.WEWORK_PLUGIN_CONFIGURATION_SESSION !== '1') {
      finish('error')
      throw new Error('The interactive configuration process was not managed by its owner')
    }
  }
}

export async function prepareInteractivePluginConfiguration(marketplacePath, executorHome) {
  const root = join(marketplacePath, 'plugins', NAME)
  const evidence = join(executorHome, `${NAME}.json`)
  const gate = join(executorHome, `${NAME}-finish.json`)
  const failure = join(executorHome, `${NAME}-failure`)
  const exited = join(executorHome, `${NAME}-exited.json`)
  await mkdir(join(root, '.codex-plugin'), { recursive: true })
  await mkdir(join(root, 'scripts'), { recursive: true })
  await mkdir(join(root, 'skills', NAME), { recursive: true })
  await writeFile(
    join(root, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: NAME,
      version: '0.1.0',
      description: 'Managed interactive configuration fixture',
      skills: './skills/',
      interface: { displayName: NAME, shortDescription: 'Managed configuration fixture' },
    })
  )
  await writeFile(
    join(root, 'skills', NAME, 'SKILL.md'),
    `---\nname: ${NAME}\ndescription: Verify managed configuration lifecycle.\n---\n`
  )
  await writeFile(
    join(root, 'scripts/configuration-fixture.mjs'),
    `${interactiveConfigurationProcess.toString()}\nawait interactiveConfigurationProcess()\n`
  )
  await writeFile(
    join(root, 'wework.configuration.json'),
    JSON.stringify({
      title: 'Interactive fixture settings',
      description: 'Keep a managed configuration process available until explicitly finished.',
      command: [
        process.execPath,
        'scripts/configuration-fixture.mjs',
        evidence,
        gate,
        failure,
        exited,
      ],
      mode: 'interactive',
      timeoutSeconds: 5,
    })
  )
  return {
    name: NAME,
    evidence,
    gate,
    failure,
    exited,
    marketplaceEntry: {
      name: NAME,
      source: { source: 'local', path: `./plugins/${NAME}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_USE' },
      category: 'Developer Tools',
    },
  }
}

async function observed(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function openConfiguration(control, fixture, accept, description) {
  await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const state = await until(() => observed(fixture.evidence), accept, description)
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  return state
}

export async function beginInteractivePluginConfiguration({
  control,
  fixture,
  codexHome,
  manifestPath,
  selectPlugin,
}) {
  await requestExecutor(
    control,
    'codex.app_server_request',
    { method: 'plugin/install', params: { marketplacePath: manifestPath, pluginName: NAME } },
    DEFAULT_STEP_TIMEOUT_MS
  )
  await selectPlugin(NAME, true)
  const initial = await openConfiguration(
    control,
    fixture,
    value => value?.status === 'opened' && value.count === 1,
    'The managed configuration did not open its process'
  )
  assert.equal(
    initial.cwd,
    await realpath(join(codexHome, 'plugins/cache', PLUGIN_MARKETPLACE_NAME, NAME, '0.1.0'))
  )
  return initial
}

async function endConfiguration(fixture, state, status) {
  const temporary = `${fixture.gate}.tmp`
  await writeFile(temporary, JSON.stringify({ pid: state.pid, status }))
  await rename(temporary, fixture.gate)
  await until(
    () => observed(fixture.exited),
    value => value?.pid === state.pid && value.status === status,
    `The managed configuration did not acknowledge ${status}`
  )
  await until(
    async () => {
      try {
        process.kill(state.pid, 0)
        return false
      } catch (error) {
        if (error.code === 'ESRCH') return true
        throw error
      }
    },
    Boolean,
    `The ${status} configuration process did not exit`
  )
}

export async function completeInteractivePluginConfiguration({
  control,
  fixture,
  initial,
  selectPlugin,
}) {
  await selectPlugin(NAME)
  const reopened = await openConfiguration(
    control,
    fixture,
    value => value?.status === 'opened' && value.pid === initial.pid && value.count === 2,
    'Reopening managed settings did not reuse the active process'
  )
  await endConfiguration(fixture, reopened, 'configured')
  const next = await openConfiguration(
    control,
    fixture,
    value => value?.status === 'opened' && value.pid !== initial.pid && value.count === 1,
    'Completed managed settings did not allow a new configuration process'
  )
  await endConfiguration(fixture, next, 'cancelled')
  await writeFile(fixture.failure, 'fail the next managed configuration\n')
  await control.command('clickWhenEnabled', OPEN, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const failed = await until(
    () => observed(fixture.evidence),
    value => value?.status === 'error' && value.pid !== next.pid,
    'The failing managed configuration did not run'
  )
  await control.command('waitFor', ERROR, { timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  const error = await control.command('getText', ERROR)
  assert.ok(error.trim(), 'Managed configuration failure was not visible')
  assert.ok(
    !error.includes('private-interactive-configuration-fixture-detail'),
    'Managed configuration exposed private process output'
  )
  await control.command('waitFor', OPEN, { enabled: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await rm(fixture.failure)
  const recovered = await openConfiguration(
    control,
    fixture,
    value => value?.status === 'opened' && value.pid !== failed.pid && value.count === 1,
    'Failed managed settings did not allow a new configuration process'
  )
  await endConfiguration(fixture, recovered, 'cancelled')
}
