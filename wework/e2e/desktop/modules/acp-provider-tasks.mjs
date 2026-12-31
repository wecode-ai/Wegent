import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readStoredConversation, storedConversationContains } from './acp-message-sequence.mjs'
import { TASK_PICKER } from './composer-picker.mjs'
import { testId, until } from './plugin-regression-fixture.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from './shared.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

export const OPENCODE_PRESET = 'acp-opencode'
export const MODEL = 'acp-test/e2e'
export const MODEL_LABEL = 'ACP E2E Model'
export const SOURCE = 'Start a conversation with the custom ACP instance.'
export const SOURCE_REPLY = 'Custom ACP recorded the source turn.'
export const PARALLEL_PROMPT = 'Compare the same model on both ACP connections.'
export const PARALLEL_REPLY = 'The ACP connection received the parallel draft.'

const ASSISTANT = testId('message-assistant')
const trigger = testId('model-selector-button')
export const providerPicker = id => `${trigger}[data-model-provider-id="${id}"]`
const preset = testId(`workbench-conversation-tool-acp:${OPENCODE_PRESET}`)
const enterParallel =
  testId('workbench-tool-heading') + ' ' + testId('model-selector-parallel-toggle')
const taskRow = index => `${testId('workbench-parallel-task-' + index)}[data-model-id="${MODEL}"]`

// Both connections use the real CLI and model catalog. Give the custom instance
// its own database so independent processes never race to migrate the same file.
export async function isolatedOpenCode(executable, resultDir) {
  const windows = process.platform === 'win32'
  const launcher = join(resultDir, windows ? 'custom-opencode.cmd' : 'custom-opencode')
  const script = windows
    ? `@echo off\r\nset "XDG_DATA_HOME=%XDG_DATA_HOME%\\custom"\r\n"${executable.replaceAll('%', '%%')}" %*\r\n`
    : `#!/bin/sh\nexport XDG_DATA_HOME="$XDG_DATA_HOME/custom"\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`
  await writeFile(launcher, script, { mode: 0o755 })
  return launcher
}

async function waitForPair(control) {
  for (const index of [0, 1]) {
    await control.command('waitFor', taskRow(index), { visible: true, text: MODEL_LABEL })
  }
  assert.match(
    await control.command('getText', trigger),
    /2 (?:个执行器|tools)\s*·\s*2 (?:个模型|models)/
  )
}

// The two providers advertise the identical native model. Only the selected instance is a duplicate.
async function rememberProviderPair(control) {
  const option = testId('workbench-parallel-model-' + MODEL)
  await control.command('clickWhenEnabled', enterParallel)
  await control.command('waitFor', taskRow(0), { visible: true, text: MODEL_LABEL })
  await control.command('clickWhenEnabled', testId('workbench-parallel-add'))
  await control.command('waitFor', option + '[aria-pressed="true"]:disabled', { visible: true })
  await control.command('clickWhenEnabled', preset)
  await control.command('waitFor', preset + '[aria-pressed="true"]', { visible: true })
  await control.command('clickWhenEnabled', option + '[aria-pressed="false"]')
  await waitForPair(control)

  // Choose single mode for the handoff. Recall the pair after the scenario's real app restart.
  await control.command('clickWhenEnabled', testId('workbench-parallel-single'))
  await control.command('waitFor', enterParallel, { visible: true })
  await control.command('waitFor', trigger, { text: MODEL_LABEL })
}

export async function send(control, prompt) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
  await control.command('clickWhenEnabled', testId('send-message-button'))
}

export async function prepareAcpHandoff(
  control,
  { customProviderId, executorHome, modelResponseTimeoutMs, claudePath }
) {
  // Both instances expose the same native model. The tool ID must select the session.
  const custom = testId(`workbench-conversation-tool-acp:${customProviderId}`)
  await control.command('setLocalHarnessExecutablePaths', 'body', {
    value: JSON.stringify({ claude_code: claudePath }),
  })
  await control.command('clickWhenEnabled', TASK_PICKER)
  await control.command('clickWhenEnabled', custom)
  await control.command('waitFor', providerPicker(customProviderId), {
    text: MODEL_LABEL,
  })
  await rememberProviderPair(control)
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await send(control, SOURCE)
  await control.command('waitFor', ASSISTANT, {
    text: SOURCE_REPLY,
    timeoutMs: modelResponseTimeoutMs,
  })
  const snapshot = await waitForWorkbenchDebugState(
    control,
    value => value.pane?.status?.canSendQueuedMessage === true,
    'Custom ACP must finish before switching execution tools'
  )
  const { taskId } = currentRuntimeTaskFromDebugSnapshot(snapshot)
  const readHandle = () => readPersistedRuntimeWorkTask(executorHome, taskId).runtime_handle
  const source = readHandle()
  assert.equal(source.providerInstanceId, customProviderId)
  const sessionId = source.executorSession?.sessionId
  assert.ok(sessionId, 'The custom ACP turn must have its own session')

  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', `${custom}[aria-pressed="true"]`)
  assert.equal(
    Number(await control.command('getElementCount', testId('model-selector-parallel-toggle'))),
    0,
    'Existing sessions must not offer parallel creation'
  )
  const claude = testId('workbench-harness-option-claude_code')
  const goalDraft = 'Keep this objective as a Goal.'
  await control.command('clickWhenEnabled', claude)
  await control.command('waitFor', `${claude}[aria-pressed="true"]`)
  await control.command('setExpanded', TASK_PICKER, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('clickWhenEnabled', testId('add-context-button'))
  await control.command('clickWhenEnabled', testId('set-goal-button'))
  await control.command('waitFor', testId('goal-draft-pill'))
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: goalDraft })
  await control.command('clickWhenEnabled', TASK_PICKER, { visible: true })
  await control.command('clickWhenEnabled', preset)
  await control.command('waitFor', `${preset}[aria-pressed="true"]`)
  await control.command('setExpanded', trigger, { value: 'false', visible: true })
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  await control.command('waitFor', testId('pending-handoff-banner'), { text: MODEL_LABEL })
  await control.command('clickWhenEnabled', testId('send-message-button'))
  await control.command('waitFor', testId('chat-input-error'))
  assert.match(
    await control.command('getText', testId('chat-input-error')),
    /does not support continuing a goal|暂不支持持续完成目标/
  )
  assert.equal(await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR), goalDraft)
  await control.command('waitFor', testId('goal-draft-pill'))
  await control.command('waitFor', testId('pending-handoff-banner'), { text: MODEL_LABEL })
  assert.equal(readHandle().executorSession?.sessionId, sessionId)
  await control.command('clickWhenEnabled', testId('cancel-goal-draft-button'))
  await control.command('waitFor', testId('goal-draft-pill'), { visible: false })
  return { taskId, sessionId, readHandle }
}

async function verifyProviderPane(control, pane, providerId, executorHome, timeoutMs) {
  await control.command('waitFor', pane, { visible: true })
  const key = await control.command('getAttribute', pane, { value: 'data-workbench-pane-host' })
  const taskId = key.split(':').at(-1)
  assert.ok(taskId, 'Each parallel pane must identify its own task')
  const task = await until(
    () => readPersistedRuntimeWorkTask(executorHome, taskId),
    value =>
      value?.local_execution?.status === 'failed' ||
      storedConversationContains(
        readStoredConversation(executorHome, taskId),
        PARALLEL_PROMPT,
        PARALLEL_REPLY
      ),
    'The owning executor did not store both sides of the parallel turn for ' + taskId,
    timeoutMs
  )
  if (task?.local_execution?.status === 'failed') {
    await control.command('setExpanded', pane + ' ' + testId('assistant-error-details-toggle'), {
      value: 'true',
      visible: true,
    })
    const details = await control.command('getText', pane + ' ' + testId('assistant-error-details'))
    assert.fail('Parallel ACP turn failed for ' + providerId + ': ' + details)
  }
  const handle = task.runtime_handle
  assert.ok(handle?.executorSession?.sessionId, 'Missing ACP session for ' + taskId)
  assert.equal(
    handle.providerInstanceId,
    providerId,
    'The executor must use the provider chosen for each pane'
  )
  await control.command('waitFor', pane + ' ' + ASSISTANT, {
    visible: true,
    text: PARALLEL_REPLY,
    timeoutMs,
  })
  await control.command('waitFor', pane + ' ' + providerPicker(providerId), {
    visible: true,
    text: MODEL_LABEL,
  })
  return { taskId, sessionId: handle.executorSession.sessionId }
}

export async function verifyRememberedProviders(
  control,
  { customProviderId, executorHome, modelResponseTimeoutMs, capture }
) {
  await control.command('clickWhenEnabled', testId('new-chat-button'))
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: PARALLEL_PROMPT })
  await control.command('clickWhenEnabled', trigger)
  // Start from the other provider. Only explicit entry into multi-select should restore the primary.
  await control.command('clickWhenEnabled', preset)
  await control.command('waitFor', providerPicker(OPENCODE_PRESET), {
    text: MODEL_LABEL,
  })
  await control.command('clickWhenEnabled', enterParallel)
  await waitForPair(control)
  await control.command('waitFor', providerPicker(customProviderId), { visible: true })
  await capture('acp-conversation-13-restored-providers.png')
  await control.command('clickWhenEnabled', testId('workbench-parallel-done'))
  await control.command('waitFor', testId('model-selector-menu'), { visible: false })
  assert.equal(
    await control.command('getValueWhenReady', ACTIVE_COMPOSER_SELECTOR),
    PARALLEL_PROMPT
  )
  await control.command('clickWhenEnabled', testId('send-message-button'))

  const split = testId('workbench-split-layout')
  const host = '[data-workbench-pane-host^="runtime:"]'
  await control.command('waitFor', split, { visible: true })
  const [left, right] = await Promise.all(
    [customProviderId, OPENCODE_PRESET].map((id, index) => {
      const pane = `${split} section[data-focused="${index === 0}"] ${host}`
      return verifyProviderPane(control, pane, id, executorHome, modelResponseTimeoutMs)
    })
  )
  assert.equal(Number(await control.command('getElementCount', `${split} ${host}`)), 2)
  assert.notEqual(left.taskId, right.taskId)
  assert.notEqual(left.sessionId, right.sessionId)
  await capture('acp-conversation-14-independent-providers.png')
}
