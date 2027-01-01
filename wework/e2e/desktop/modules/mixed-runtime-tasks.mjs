import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chooseTaskHarness } from './composer-picker.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { latestModelInputText, readRequestBody } from './response-protocol.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_MODEL_ID,
  selectE2EModel,
} from './shared.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const PROMPT = 'Compare this draft in Codex and Claude Code.'
const CLAUDE_MODEL = 'claude-sonnet-4-6'
const CODEX_REPLY = 'Codex processed the shared draft.'
const CLAUDE_REPLY = 'Claude Code processed the shared draft.'

async function chooseClaudeFromDirectory(control, captureScreenshot) {
  const directory = testId('workbench-model-directory')
  const option = testId('workbench-tool-model-claude_code-' + CLAUDE_MODEL)
  await control.command('waitFor', directory, { visible: true, timeoutMs: 5000 })
  await control.command('scrollToRatioAsUser', directory, { value: '1' })
  await control.command('scrollIntoView', option, { visible: true, timeoutMs: 5000 })
  await control.command(
    'waitFor',
    testId('workbench-harness-option-codex') + '[aria-pressed="true"]',
    {
      visible: true,
      timeoutMs: 3000,
    }
  )
  await captureScreenshot?.(control, 'mixed-runtime-directory.png', testId('model-selector-menu'))
  await control.command('clickWhenEnabled', option, { timeoutMs: 5000 })
}

async function verifyRestrictedToolSwitch(control, captureScreenshot) {
  const permission = testId('permission-mode-menu-button')
  await control.command('clickWhenEnabled', permission)
  await control.command('clickWhenEnabled', testId('permission-mode-read-only'))
  await control.command('clickWhenEnabled', testId('model-selector-button'))
  await chooseClaudeFromDirectory(control, captureScreenshot)
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('waitFor', testId('send-message-button') + ':disabled', { visible: true })
  await control.command('clickWhenEnabled', permission)
  await control.command('waitFor', testId('permission-mode-read-only') + '[aria-disabled="true"]', {
    visible: true,
  })
  await captureScreenshot(control, 'mixed-runtime-restricted.png', 'body')
  await control.command('clickWhenEnabled', testId('permission-mode-full-access'))
  await control.command('clickWhenEnabled', testId('command-approval-confirm-option-manual'))
  await control.command('clickWhenEnabled', testId('full-access-confirm-submit'))
  await control.command('waitFor', testId('send-message-button'), { enabled: true, visible: true })
  assert.equal(await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR), PROMPT)
}

export function mixedRuntimeTasks({ executorHome, captureScreenshot, modelResponseTimeoutMs }) {
  const claudeHome = join(executorHome, 'mixed-runtime-claude')
  let server
  return {
    appEnvironment: { WEGENT_CLAUDE_HOME: claudeHome },
    async handleHttp(request, response, url, writeText) {
      if (!server || request.method !== 'POST') return false
      const messages = url.pathname === '/v1/messages'
      if (!messages && !['/v1/responses', '/responses'].includes(url.pathname)) return false
      const body = await readRequestBody(request)
      if (!latestModelInputText(body).includes(PROMPT)) return false
      assert.equal(body.model, messages ? CLAUDE_MODEL : DEFAULT_MODEL_ID)
      if (messages) server.writeAnthropicMessage(response, CLAUDE_REPLY)
      else writeText(response, 'mixed-runtime-codex', CODEX_REPLY)
      return true
    },
    async verify(control) {
      // The preceding proxy story needs an empty native catalog. Now add a real
      // Claude settings profile to the isolated home and let both pickers discover it.
      server = control
      await mkdir(claudeHome, { recursive: true })
      await writeFile(
        join(claudeHome, 'settings.json'),
        JSON.stringify({
          model: CLAUDE_MODEL,
          env: { ANTHROPIC_BASE_URL: control.url, ANTHROPIC_AUTH_TOKEN: 'synthetic-claude-token' },
        })
      )
      await reloadMainWindow(control, 'The desktop did not reload the new Claude model catalog')
      await control.command('clickWhenEnabled', testId('new-chat-button'))
      await chooseTaskHarness(control, ACTIVE_WORKBENCH_SELECTOR, 'codex')
      await selectE2EModel(control)
      await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PROMPT })
      await verifyRestrictedToolSwitch(control, captureScreenshot)
      await chooseTaskHarness(control, ACTIVE_WORKBENCH_SELECTOR, 'codex')
      await selectE2EModel(control)
      await control.command('clickWhenEnabled', testId('model-selector-button'))
      await control.command('clickWhenEnabled', testId('model-selector-parallel-toggle'))
      await control.command('clickWhenEnabled', testId('workbench-parallel-add'))
      await captureScreenshot(control, 'mixed-runtime-add.png', testId('model-selector-menu'))
      await chooseClaudeFromDirectory(control)
      for (const [index, model] of [DEFAULT_MODEL_ID, CLAUDE_MODEL].entries()) {
        await control.command(
          'waitFor',
          testId('workbench-parallel-task-' + index) + `[data-model-id="${model}"]`,
          { visible: true }
        )
      }
      await captureScreenshot(control, 'mixed-runtime-list.png', 'body')
      await control.command('clickWhenEnabled', testId('workbench-parallel-done'))
      assert.equal(await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR), PROMPT)
      await control.command('clickWhenEnabled', testId('send-message-button'))
      await verifyReplies(control, executorHome, modelResponseTimeoutMs)
      await captureScreenshot(control, 'mixed-runtime-replies.png', 'body')
    },
  }
}

async function verifyReplies(control, executorHome, timeoutMs) {
  const split = testId('workbench-split-layout')
  const hosts = `${split} [data-workbench-pane-host^="runtime:"]`
  const ids = new Set()
  for (const [runtime, reply] of [
    ['codex', CODEX_REPLY],
    ['claude_code', CLAUDE_REPLY],
  ]) {
    const pane = `${split} section[data-focused="${runtime === 'codex'}"] [data-workbench-pane-host^="runtime:"]`
    await control.command('waitFor', pane + ' ' + testId('message-assistant'), {
      text: reply,
      visible: true,
      timeoutMs,
    })
    const key = await control.command('getAttribute', pane, { value: 'data-workbench-pane-host' })
    const id = key.split(':').at(-1)
    assert.ok(id)
    const task = readPersistedRuntimeWorkTask(executorHome, id)
    assert.equal(task?.runtime, runtime)
    assert.equal(task.runtime_handle.executionRequest.runtime_command_approval, 'manual')
    ids.add(id)
  }
  assert.equal(ids.size, 2, 'Codex and Claude Code must own independent tasks')
  assert.equal(Number(await control.command('getElementCount', hosts)), 2)
}
