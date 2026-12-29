import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { testId, until } from './plugin-regression-fixture.mjs'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'
import { ACTIVE_COMPOSER_SELECTOR } from './shared.mjs'
import { currentRuntimeTaskFromDebugSnapshot, stopRuntimeResponse } from './workspace-flows.mjs'

const ASSISTANT = testId('message-assistant')
const STOP = testId('pause-response-button')
const SUBAGENT_CHIP = testId('subagent-activity-chip')
const SUBAGENT_OVERVIEW_PANEL = testId('subagent-overview-panel')
const SUBAGENT_OVERVIEW_ITEM = testId('subagent-overview-item')
const SUBAGENT_PANEL = testId('subagent-conversation-panel')
const SUBAGENT_SCROLL = testId('subagent-conversation-scroll')
const SUBAGENT_BACK = testId('subagent-conversation-back')
const SUBAGENT_TAB = testId('right-workspace-subagents-tab')
const SUBAGENT_TAB_CLOSE = testId('right-workspace-subagents-tab-close-button')

const COORDINATION_TOOL_PATTERN =
  /^(?:run\s+|running\s+)?(?:invoke_subagent|swarm|swarm_wait|read_board|post_message|manage_subagents|send_message)\b/i

function promptText(message) {
  if (typeof message?.content === 'string') return message.content
  return (message?.content ?? []).map(part => part?.text ?? '').join('\n')
}

function writeToolCall(writeCompletion, response, body, id, name, args) {
  writeCompletion(
    response,
    body,
    {
      tool_calls: [
        {
          index: 0,
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    'tool_calls'
  )
}

function hasText(messages, needle) {
  return messages.some(message => promptText(message).includes(needle))
}

function lastTurnIndex(messages, promptMarker) {
  return messages.findLastIndex(
    message => message?.role === 'user' && promptText(message).includes(promptMarker)
  )
}

export function createAntigravitySubagentsFixture(workspacePath, nonce) {
  const probeFile = join(workspacePath, `antigravity-subagent-probe-${nonce}.txt`)
  const probeContent = `CHILD_FILE_CONTENT_${nonce}`
  const markers = {
    donePrompt: `AG_SUBAGENT_DONE_${nonce}`,
    doneChildTask: `CHILD_DONE_TASK_${nonce}`,
    doneChildOutput: `CHILD_DONE_OUTPUT_${nonce}`,
    doneParentReply: `PARENT_SUBAGENT_DONE_${nonce}`,
    turn2Prompt: `AG_SUBAGENT_TURN2_${nonce}`,
    turn2ChildTask: `CHILD_TURN2_TASK_${nonce}`,
    turn2ChildOutput: `CHILD_TURN2_OUTPUT_${nonce}`,
    turn2ParentReply: `PARENT_SUBAGENT_TURN2_${nonce}`,
    cancelPrompt: `AG_SUBAGENT_CANCEL_${nonce}`,
    cancelChildTask: `CHILD_CANCEL_TASK_${nonce}`,
    failPrompt: `AG_SUBAGENT_FAIL_${nonce}`,
    failChildTask: `CHILD_FAIL_TASK_${nonce}`,
  }

  let releaseDoneChild
  const doneChildGate = new Promise(resolve => {
    releaseDoneChild = resolve
  })
  let releaseCancelChild
  const cancelChildGate = new Promise(resolve => {
    releaseCancelChild = resolve
  })
  let releaseFailParent
  const failParentGate = new Promise(resolve => {
    releaseFailParent = resolve
  })
  let releaseFailChild
  const failChildGate = new Promise(resolve => {
    releaseFailChild = resolve
  })
  const heldResponses = new Set()

  const holdUntil = async (response, gate) => {
    heldResponses.add(response)
    try {
      await Promise.race([gate, new Promise(resolve => response.once('close', resolve))])
    } finally {
      heldResponses.delete(response)
    }
  }

  const releaseAll = () => {
    releaseDoneChild?.()
    releaseCancelChild?.()
    releaseFailParent?.()
    releaseFailChild?.()
    for (const response of heldResponses) {
      if (!response.writableEnded) response.destroy()
    }
    heldResponses.clear()
  }

  return {
    probeFile,
    probeContent,
    markers,
    releaseDoneChild: () => releaseDoneChild(),
    releaseCancelChild: () => releaseCancelChild(),
    releaseFailParent: () => releaseFailParent(),
    releaseAll,
    async handle(body, response, writeCompletion) {
      const messages = body.messages ?? []
      const tools = body.tools ?? []
      if (!tools.length) return false

      const isParentTurn = hasText(messages, `AG_SUBAGENT_`)

      // Child subagent requests never contain the parent's AG_SUBAGENT_* turn marker.
      if (!isParentTurn) {
        if (hasText(messages, markers.doneChildTask)) {
          const toolResult = messages.find(message => message.role === 'tool')
          if (!toolResult) {
            assert.ok(
              tools.some(tool => tool.function?.name === 'read_file'),
              'Antigravity child subagent must advertise read_file'
            )
            writeToolCall(writeCompletion, response, body, 'call_child_read_1', 'read_file', {
              Path: probeFile,
            })
            return true
          }
          assert.ok(
            promptText(toolResult).includes(probeContent),
            'Child read_file tool must return the workspace probe file contents'
          )
          await holdUntil(response, doneChildGate)
          if (!response.writableEnded) {
            writeCompletion(response, body, { content: markers.doneChildOutput }, 'stop')
          }
          return true
        }
        if (hasText(messages, markers.turn2ChildTask)) {
          writeCompletion(response, body, { content: markers.turn2ChildOutput }, 'stop')
          return true
        }
        if (hasText(messages, markers.cancelChildTask)) {
          await holdUntil(response, cancelChildGate)
          if (!response.writableEnded) {
            writeCompletion(response, body, { content: 'cancelled child' }, 'stop')
          }
          return true
        }
        if (hasText(messages, markers.failChildTask)) {
          await holdUntil(response, failChildGate)
          if (!response.writableEnded) {
            writeCompletion(response, body, { content: 'failed turn child' }, 'stop')
          }
          return true
        }
        return false
      }

      const activeTurn = [
        {
          prompt: markers.failPrompt,
          role: 'Delta Fail',
          childTask: markers.failChildTask,
          kind: 'fail',
        },
        {
          prompt: markers.cancelPrompt,
          role: 'Gamma Cancel',
          childTask: markers.cancelChildTask,
          kind: 'cancel',
        },
        {
          prompt: markers.turn2Prompt,
          role: 'Beta Subagent',
          childTask: markers.turn2ChildTask,
          childOutput: markers.turn2ChildOutput,
          parentReply: markers.turn2ParentReply,
          kind: 'done',
        },
        {
          prompt: markers.donePrompt,
          role: 'Alpha Subagent',
          childTask: markers.doneChildTask,
          childOutput: markers.doneChildOutput,
          parentReply: markers.doneParentReply,
          kind: 'done',
        },
      ]
        .map(item => ({ ...item, index: lastTurnIndex(messages, item.prompt) }))
        .filter(item => item.index >= 0)
        .sort((left, right) => right.index - left.index)[0]

      if (!activeTurn) return false
      const tail = messages.slice(activeTurn.index + 1)
      const spawned = tail.some(message => message.role === 'tool')
      if (!spawned) {
        assert.ok(
          tools.some(tool => tool.function?.name === 'invoke_subagent'),
          'Antigravity must advertise invoke_subagent'
        )
        writeToolCall(
          writeCompletion,
          response,
          body,
          `call_ag_sub_${activeTurn.kind}_${activeTurn.index}`,
          'invoke_subagent',
          {
            TypeName: 'self',
            Role: activeTurn.role,
            Prompt: activeTurn.childTask,
          }
        )
        return true
      }

      if (activeTurn.kind === 'fail') {
        await holdUntil(response, failParentGate)
        if (!response.writableEnded) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              error: {
                message: 'NOT_FOUND (code 404): Requested entity was not found.',
              },
            })
          )
        }
        return true
      }

      if (activeTurn.kind === 'cancel') {
        writeCompletion(response, body, { content: 'Waiting for Gamma Cancel...' }, 'stop')
        return true
      }

      const childFinished = tail.some(message =>
        promptText(message).includes(activeTurn.childOutput)
      )
      writeCompletion(
        response,
        body,
        { content: childFinished ? activeTurn.parentReply : `Waiting for ${activeTurn.role}...` },
        'stop'
      )
      return true
    },
  }
}

async function sendPrompt(control, prompt) {
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
  await control.command('clickWhenEnabled', testId('send-message-button'))
}

async function readConversationMessages(control) {
  const address = currentRuntimeTaskFromDebugSnapshot(
    JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  )
  assert.ok(address?.taskId, 'Expected an active runtime task address')
  const messages = JSON.parse(
    await control.command('getRuntimeConversationMessages', 'body', {
      value: JSON.stringify(address),
    })
  )
  return { address, messages }
}

function topLevelBlocks(message) {
  return (message?.blocks ?? []).filter(block => !block.parentToolUseId)
}

function subagentBlocks(message) {
  return topLevelBlocks(message).filter(block => block.type === 'subagent')
}

function assertNoCoordinationToolsInTimeline(message, label) {
  const leaked = topLevelBlocks(message).filter(
    block => block.type === 'tool' && COORDINATION_TOOL_PATTERN.test(block.toolName ?? '')
  )
  assert.deepEqual(
    leaked,
    [],
    `${label}: coordination tool_call leaked into main timeline: ${JSON.stringify(leaked)}`
  )
}

function assertNoUnsettledBlocks(message, label) {
  const unsettled = []
  const visit = blocks => {
    for (const block of blocks ?? []) {
      if (
        (block.type === 'subagent' || (block.type === 'tool' && block.parentToolUseId)) &&
        block.status !== 'done' &&
        block.status !== 'error'
      ) {
        unsettled.push({ id: block.id, type: block.type, status: block.status })
      }
      if (block.type === 'subagent') visit(block.children)
    }
  }
  visit(message?.blocks)
  assert.deepEqual(
    unsettled,
    [],
    `${label}: unsettled subagent or child tool blocks remained: ${JSON.stringify(unsettled)}`
  )
}

function overviewItemSelector(name) {
  return `${SUBAGENT_OVERVIEW_ITEM}[aria-label*=${JSON.stringify(name)}]`
}

function chipSelector(name) {
  return `${SUBAGENT_CHIP}[aria-label*=${JSON.stringify(name)}]`
}

async function localizedLabel(control, en, zh) {
  return (await control.command('getAttribute', 'html', { value: 'lang' })).startsWith('en')
    ? en
    : zh
}

async function assertSubagentStatusUi(control, name, en, zh, timeoutMs) {
  const expected = await localizedLabel(control, en, zh)
  await control.command('waitFor', chipSelector(name), {
    text: expected,
    timeoutMs,
  })
  const nodeSelector = overviewItemSelector(name)
  await control.command('waitFor', nodeSelector, {
    visible: true,
    timeoutMs,
  })
  await until(
    () => control.command('getAttribute', nodeSelector, { value: 'aria-description' }),
    description => typeof description === 'string' && description.includes(expected),
    `Overview node for ${name} did not report status ${expected}`,
    timeoutMs
  )
}

export async function verifyAntigravitySubagents({
  control,
  executorHome,
  resultDir,
  subagentsFixture,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  capture,
}) {
  const executorLog = join(resultDir, 'executor.log')
  const { markers, probeFile, probeContent } = subagentsFixture
  const readHandle = id => readPersistedRuntimeWorkTask(executorHome, id)?.runtime_handle
  await writeFile(probeFile, probeContent)
  try {
    // 1) Normal subagent lifecycle: inline streaming chip -> live right-pane detail & overview
    //    -> completion -> clicking completed detail renders children/output with ZERO transcript RPCs.
    await sendPrompt(control, markers.donePrompt)
    const alphaChip = chipSelector('Alpha Subagent')
    await control.command('waitFor', alphaChip, {
      visible: true,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', alphaChip, {
      text: await localizedLabel(control, 'Working', '工作中'),
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', alphaChip)
    await control.command('waitFor', SUBAGENT_PANEL, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      await control.command('getAttribute', SUBAGENT_TAB, { value: 'aria-selected' }),
      'true',
      'Clicking the Antigravity subagent chip must activate the right Subagents tab'
    )
    await control.command('waitFor', SUBAGENT_PANEL, {
      text: 'Alpha Subagent',
      timeoutMs: uiTimeoutMs,
    })
    const readFileLabel = await localizedLabel(control, 'Read file', '读取文件')
    await control.command('waitFor', SUBAGENT_SCROLL, {
      text: markers.doneChildTask,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', SUBAGENT_SCROLL, {
      text: readFileLabel,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', `${SUBAGENT_SCROLL} ${testId('tool-block-duration')}`, {
      visible: true,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('clickWhenEnabled', SUBAGENT_BACK)
    await control.command('waitFor', SUBAGENT_OVERVIEW_PANEL, {
      text: 'Alpha Subagent',
      timeoutMs: uiTimeoutMs,
    })
    await capture?.('antigravity-subagents-01-live.png')

    subagentsFixture.releaseDoneChild()
    await control.command('waitFor', ASSISTANT, {
      text: markers.doneParentReply,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', STOP, { visible: false, timeoutMs: uiTimeoutMs })

    const { address: turn1Address, messages: turn1Messages } =
      await readConversationMessages(control)
    const sessionId = readHandle(turn1Address.taskId)?.executorSession?.sessionId
    assert.ok(sessionId, 'Subagent turn must persist the native Antigravity session ID')
    const turn1Assistant = turn1Messages.findLast(
      message => message.role === 'assistant' && message.content?.includes(markers.doneParentReply)
    )
    assert.ok(turn1Assistant, 'Expected completed Turn 1 assistant message')
    assertNoCoordinationToolsInTimeline(turn1Assistant, 'Turn 1')
    assertNoUnsettledBlocks(turn1Assistant, 'Turn 1')
    const [alphaBlock] = subagentBlocks(turn1Assistant)
    assert.ok(alphaBlock, 'Turn 1 must project Alpha Subagent')
    assert.equal(alphaBlock.title, 'Alpha Subagent')
    assert.equal(alphaBlock.status, 'done')
    assert.equal(alphaBlock.agentStatus, 'done')
    assert.equal(alphaBlock.agentThreadId ?? null, null)
    assert.equal(alphaBlock.agentId ?? null, null)
    assert.ok(
      (alphaBlock.children ?? []).some(
        child => child.type === 'tool' && String(child.toolOutput ?? '').includes(probeContent)
      ),
      'Persisted Alpha Subagent must include its read_file child tool output'
    )
    assert.ok(
      String(alphaBlock.output ?? '').includes(markers.doneChildOutput),
      'Persisted Alpha Subagent must carry its final output'
    )

    // Verify clicking the completed inline subagent renders children/output directly without
    // issuing a child-thread runtime.tasks.transcript RPC.
    await assertSubagentStatusUi(control, 'Alpha Subagent', 'Done', '已完成', uiTimeoutMs)
    const logOffsetBeforeClick = (await readFile(executorLog, 'utf8')).length
    assert.ok(
      logOffsetBeforeClick > 0,
      'Executor log must be readable and non-empty before inspecting RPCs'
    )
    await control.command('clickWhenEnabled', overviewItemSelector('Alpha Subagent'))
    await control.command('waitFor', SUBAGENT_PANEL, {
      text: 'Alpha Subagent',
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', SUBAGENT_SCROLL, {
      text: readFileLabel,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', SUBAGENT_SCROLL, {
      text: markers.doneChildOutput,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      Number(await control.command('getElementCount', testId('subagent-conversation-error'))),
      0
    )
    assert.equal(
      Number(await control.command('getElementCount', testId('subagent-conversation-loading'))),
      0
    )
    assert.equal(
      Number(await control.command('getElementCount', testId('subagent-transcript-message'))),
      0
    )
    // Negative observation window: confirm no child-thread transcript RPC is sent after opening.
    await delay(400)
    const appendedLog = (await readFile(executorLog, 'utf8')).slice(logOffsetBeforeClick)
    assert.doesNotMatch(
      appendedLog,
      /method=runtime\.(?:tasks\.)?transcript\b/,
      `Clicking an inline Antigravity subagent must not request a child-thread transcript:\n${appendedLog}`
    )
    await capture?.('antigravity-subagents-02-completed-detail.png')
    await control.command('clickWhenEnabled', SUBAGENT_BACK)
    await control.command('waitFor', SUBAGENT_OVERVIEW_PANEL, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })

    // 2) Multi-turn follow-up in the same Antigravity session: must project only the new turn's
    //    subagent and never duplicate Turn 1's Alpha Subagent into Turn 2's message.
    await sendPrompt(control, markers.turn2Prompt)
    await control.command('waitFor', ASSISTANT, {
      text: markers.turn2ParentReply,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', STOP, { visible: false, timeoutMs: uiTimeoutMs })
    assert.equal(
      readHandle(turn1Address.taskId)?.executorSession?.sessionId,
      sessionId,
      'Turn 2 must stay in the same Antigravity session'
    )
    const { messages: turn2Messages } = await readConversationMessages(control)
    const turn2Assistant = turn2Messages.findLast(
      message => message.role === 'assistant' && message.content?.includes(markers.turn2ParentReply)
    )
    assert.ok(turn2Assistant, 'Expected completed Turn 2 assistant message')
    assertNoCoordinationToolsInTimeline(turn2Assistant, 'Turn 2')
    assertNoUnsettledBlocks(turn2Assistant, 'Turn 2')
    const turn2Subagents = subagentBlocks(turn2Assistant)
    assert.deepEqual(
      turn2Subagents.map(block => block.title),
      ['Beta Subagent'],
      'Follow-up turn must project only its own subagent without duplicating earlier turns'
    )
    await assertSubagentStatusUi(control, 'Beta Subagent', 'Done', '已完成', uiTimeoutMs)
    assert.equal(
      Number(await control.command('getElementCount', overviewItemSelector('Beta Subagent'))),
      1,
      'Turn 2 overview graph must display Beta Subagent'
    )
    assert.equal(
      Number(await control.command('getElementCount', overviewItemSelector('Alpha Subagent'))),
      0,
      'Turn 2 overview graph must not duplicate Alpha Subagent from Turn 1'
    )
    assert.equal(
      Number(await control.command('getElementCount', chipSelector('Alpha Subagent'))),
      1,
      'Turn 1 inline chip for Alpha Subagent must appear exactly once'
    )

    // 3) Cancellation terminal state: stopping while Gamma Cancel is streaming settles it to interrupted.
    await sendPrompt(control, markers.cancelPrompt)
    await control.command('waitFor', SUBAGENT_OVERVIEW_PANEL, {
      text: 'Gamma Cancel',
      timeoutMs: modelResponseTimeoutMs,
    })
    await stopRuntimeResponse(control, { button: STOP, timeoutMs: modelResponseTimeoutMs })
    const cancelSettled = await until(
      async () => {
        const { messages } = await readConversationMessages(control)
        const latest = messages.findLast(message => message.role === 'assistant')
        const gamma = subagentBlocks(latest).find(block => block.title === 'Gamma Cancel')
        return gamma && gamma.status === 'error' && gamma.agentStatus === 'interrupted'
          ? latest
          : null
      },
      Boolean,
      'Stopping an Antigravity turn must settle streaming subagents to interrupted',
      uiTimeoutMs
    )
    assertNoCoordinationToolsInTimeline(cancelSettled, 'Turn 3 (cancelled)')
    assertNoUnsettledBlocks(cancelSettled, 'Turn 3 (cancelled)')
    await assertSubagentStatusUi(control, 'Gamma Cancel', 'Interrupted', '已中断', uiTimeoutMs)
    subagentsFixture.releaseCancelChild()

    // 4) Failure terminal state: failing turn while Delta Fail is streaming settles it to failed (error).
    await sendPrompt(control, markers.failPrompt)
    await control.command('waitFor', SUBAGENT_OVERVIEW_PANEL, {
      text: 'Delta Fail',
      timeoutMs: modelResponseTimeoutMs,
    })
    subagentsFixture.releaseFailParent()
    await control.command('waitFor', STOP, { visible: false, timeoutMs: modelResponseTimeoutMs })
    const failSettled = await until(
      async () => {
        const { messages } = await readConversationMessages(control)
        const latest = messages.findLast(message => message.role === 'assistant')
        const delta = subagentBlocks(latest).find(block => block.title === 'Delta Fail')
        return delta && delta.status === 'error' && delta.agentStatus !== 'interrupted'
          ? latest
          : null
      },
      Boolean,
      'Failing an Antigravity turn must settle streaming subagents to error (failed)',
      uiTimeoutMs
    )
    assertNoCoordinationToolsInTimeline(failSettled, 'Turn 4 (failed)')
    assertNoUnsettledBlocks(failSettled, 'Turn 4 (failed)')
    await assertSubagentStatusUi(control, 'Delta Fail', 'Failed', '失败', uiTimeoutMs)
    await capture?.('antigravity-subagents-03-terminal-states.png')

    if (
      Number(await control.command('getElementCount', SUBAGENT_TAB_CLOSE, { visible: true })) > 0
    ) {
      await control.command('clickWhenEnabled', SUBAGENT_TAB_CLOSE)
    }
  } finally {
    subagentsFixture.releaseAll()
    await rm(probeFile, { force: true })
  }
}
