import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
const windowsQuote = value => `"${value.replaceAll('%', '%%')}"`

// Simulates the external Antigravity account/quota service while keeping Electron, React,
// IPC, Executor SQLite storage, isolated profile staging, and GroupedChild execution real.
const CLI_SCRIPT = `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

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
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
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
        ]
      }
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
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
      }) + '\\n')
      return
    }
    if (req.method === 'session/new') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          sessionId: 'antigravity-quota-e2e-session',
          models: {
            currentModelId: 'gemini-4-carbon',
            availableModels: [{ modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }]
          }
        }
      }) + '\\n')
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

export async function verifyAntigravityAccountMenuQuota({
  control,
  executorHome,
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
  const scriptPath = join(binDir, 'antigravity-quota-cli.mjs')
  await writeFile(scriptPath, CLI_SCRIPT, 'utf8')
  const executable = join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  const launcher =
    process.platform === 'win32'
      ? `@echo off\r\n${[process.execPath, scriptPath].map(windowsQuote).join(' ')} %*\r\n`
      : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`
  await writeFile(executable, launcher, { mode: 0o755 })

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
      { id: 'antigravity', kind: 'antigravity', executable },
      probeTimeoutMs
    )
    assert.equal(saved.available, true)
    assert.equal(saved.quota_available, true)
    await control.command('dispatchLocalModelSettingsChangedThenMacrotask', 'body')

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
    await closeSettingsMenu(control)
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
