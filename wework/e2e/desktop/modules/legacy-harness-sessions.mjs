import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { requestExecutor } from './executor-rpc.mjs'
import { KIMI_INITIAL, KIMI_REPLY, prepareKimiModel } from './kimi-conversation.mjs'
import { localHarnessCliPath, localHarnessCliVersion } from './local-harness-cli.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const storageKey = 'wework:electron-local-harness-sessions:v1'
const sessionId = id => `local-harness-legacy-${id}`
const sessionRow = id => testId(`local-harness-session-row-${sessionId(id)}`)

export async function resolveHarnessExecutables(binDirectory) {
  const executables = {
    openCodeExecutable: localHarnessCliPath(binDirectory, 'opencode'),
    claudeCodeExecutable: localHarnessCliPath(binDirectory, 'claude'),
    kimiCodeExecutable: localHarnessCliPath(binDirectory, 'kimi'),
  }
  await Promise.all(
    Object.values(executables).map(executablePath => access(executablePath, constants.X_OK))
  )
  const versions = await Promise.all(
    Object.values(executables).map(async executablePath => {
      const firstLine = await localHarnessCliVersion(executablePath)
      const match = firstLine.match(/\d+\.\d+\.\d+/)
      return match ? match[0] : firstLine
    })
  )
  return {
    ...executables,
    openCodeVersion: versions[0],
    claudeCodeVersion: versions[1],
    kimiCodeVersion: versions[2],
  }
}

export async function prepareLegacyKimi(
  control,
  { homePath, workspacePath, executable, timeoutMs }
) {
  const { env } = await requestExecutor(
    control,
    'executor.harnesses.prepare_launch',
    {
      harness_id: 'kimi_code',
      session_id: sessionId('kimi_code'),
      cwd: workspacePath,
      uses_wework_model: true,
    },
    timeoutMs
  )
  assert.ok(env.KIMI_CODE_HOME, 'The previous terminal must have its own Kimi session directory')
  await prepareKimiModel(control, env.KIMI_CODE_HOME)
  // Run the package entry point directly so Windows needs no batch shell.
  const root = join(dirname(executable), '..', '@moonshot-ai', 'kimi-code')
  const { bin } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const turn = promisify(execFile)(
    process.execPath,
    [join(root, bin.kimi), '--prompt', KIMI_INITIAL],
    {
      cwd: workspacePath,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: homePath,
        USERPROFILE: homePath,
        KIMI_CODE_HOME: env.KIMI_CODE_HOME,
      },
      timeout: timeoutMs,
    }
  )
  turn.child.stdin.end()
  const { stdout } = await turn
  assert.ok(stdout.includes(KIMI_REPLY), 'The real Kimi CLI did not complete the previous turn')
}

// Isolated pre-upgrade metadata for Desktop E2E Vision. The renderer must discover
// inactive rows on startup and re-register the model proxy when a row is opened.
export async function restoreLegacyHarnessSessions(control, workspacePath) {
  const rows = [
    ['opencode', 'OpenCode'],
    ['kimi_code', 'Kimi Code'],
  ].map(([id, title]) => ({
    session_id: sessionId(id),
    harness_id: id,
    title,
    cwd: workspacePath,
    created_at: Date.now(),
    is_primary: false,
    project_id: null,
    active: false,
    model_key: 'wework:runtime:::local-model%3Adesktop-e2e-vision',
  }))
  await control.command('setLocalStorageItem', 'body', {
    value: JSON.stringify({ key: storageKey, value: JSON.stringify(rows) }),
  })
  await reloadMainWindow(control, 'The workbench did not reload with previous terminal sessions')
  for (const row of rows) {
    await control.command('waitFor', sessionRow(row.harness_id), { visible: true, text: row.title })
  }
  const sessions = JSON.parse(await control.command('getLocalHarnessDiagnostics', 'body'))
  assert.deepEqual(
    sessions.map(({ sessionId, active }) => [sessionId, active]),
    rows.map(row => [row.session_id, false]),
    'Restoring the sidebar must not start any terminal processes'
  )
}

export async function openLegacyHarnessSession(control, id) {
  const row = sessionRow(id)
  await control.command('clickWhenEnabled', row, { visible: true })
  await control.command('waitFor', row + '[aria-current="page"]')
  await control.command('waitFor', testId('central-harness-terminal'), { visible: true })
}

export async function waitForHarnessExit(control, harnessId, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const sessions = JSON.parse(await control.command('getLocalHarnessDiagnostics', 'body'))
    const session = sessions.find(candidate => candidate.harnessId === harnessId)
    if (session?.history?.exit) {
      assert.equal(session.history.exit.code, 0, 'The local harness CLI did not exit successfully')
      assert.match(session.history.output, /Local harness CLI reply/u)
      return session.sessionId
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`The ${harnessId} CLI did not finish within ${timeoutMs}ms`)
}
