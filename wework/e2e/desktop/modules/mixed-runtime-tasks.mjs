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
      await control.command('clickWhenEnabled', testId('model-selector-button'))
      await control.command('clickWhenEnabled', testId('model-selector-parallel-toggle'))
      await control.command('clickWhenEnabled', testId('workbench-parallel-add'))
      await control.command('clickWhenEnabled', testId('workbench-harness-option-claude_code'))
      await control.command('clickWhenEnabled', testId('workbench-parallel-model-' + CLAUDE_MODEL))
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
    assert.equal(readPersistedRuntimeWorkTask(executorHome, id)?.runtime, runtime)
    ids.add(id)
  }
  assert.equal(ids.size, 2, 'Codex and Claude Code must own independent tasks')
  assert.equal(Number(await control.command('getElementCount', hosts)), 2)
}
