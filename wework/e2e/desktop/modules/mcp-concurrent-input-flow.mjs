import { performance } from 'node:perf_hooks'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  DEFAULT_STEP_TIMEOUT_MS,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  join,
  resultDir,
  selectE2EModel,
  sendPromptUntilScenarioRequest,
  writeFile,
} from './shared.mjs'
import { restartCodexWhenIdle } from './executor-restart-readiness.mjs'
import {
  CONCURRENT_CASES,
  CONCURRENT_EVIDENCE_FILENAME,
  CONCURRENT_REQUESTS_PER_CASE,
  CONCURRENT_SCENARIO,
  CONCURRENT_QUESTION_ID,
  concurrentCompletion,
  concurrentPrompt,
} from './mcp-concurrent-model.mjs'
import {
  MCP_FORM_TIMEOUT_MS,
  readElicitationEvidence,
  readMatchingElicitation,
  readMcpInteractions,
} from './mcp-elicitation-evidence.mjs'
import {
  captureVerificationScreenshot,
  reloadMainWindow,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'
import { waitForRestoredTranscript } from './transcript-restoration.mjs'
import { waitForSnapshot } from './conversation-layout.mjs'
import { ensureTaskRowVisible } from './memory-tool-flows.mjs'

const mcpOption = '[data-testid="request-user-input-option-audience-1"]'
const ordinaryOption = `[data-testid="request-user-input-option-${CONCURRENT_QUESTION_ID}-0"]`
const mcpCard = `[data-testid="request-user-input-card"]:has(${mcpOption})`
const ordinaryCard = `[data-testid="request-user-input-card"]:has(${ordinaryOption})`
const evidencePath = join(resultDir, CONCURRENT_EVIDENCE_FILENAME)

async function waitForEvidence(predicate, description, timeoutMs = DEFAULT_STEP_TIMEOUT_MS) {
  const deadline = performance.now() + timeoutMs
  let last
  while (performance.now() < deadline) {
    last = await predicate()
    if (last) return last
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(description)
}

async function assertRuntimeWaiting(runtime, taskId, waiting) {
  const task = await waitForEvidence(
    async () => {
      const task = await runtime.readTask(taskId)
      return task?.interactionStatus === (waiting ? 'waitingForUserInput' : null) && task
    },
    `Task ${taskId} did not ${waiting ? 'retain' : 'clear'} waitingForUserInput`
  )
  assert.equal(task.running, true, 'The model completion gate must keep the native turn running')
}

async function assertWaiting(control, runtime, taskId, waiting) {
  await assertRuntimeWaiting(runtime, taskId, waiting)
  await ensureTaskRowVisible(control, `runtime-local-task-row-${taskId}`)
  const waitingId = `runtime-local-task-waiting-${taskId}`
  await waitForSnapshot(
    control,
    snapshot => snapshot.testIds.includes(waitingId) === waiting,
    `Sidebar waiting indicator disagreed with the ${waiting ? 'pending' : 'settled'} requests`
  )
}

async function visible(control, selector) {
  await control.command('waitFor', selector, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
}

async function assertRemaining(control, runtime, taskId, original, ordinaryFirst, expectedStatus) {
  const readMcp = () => readMatchingElicitation(control, taskId, original, runtime.transcript)
  const currentStatus = ordinaryFirst ? 'pending' : expectedStatus
  const waitingId = `runtime-local-task-waiting-${taskId}`
  const [option, settledOption] = ordinaryFirst
    ? [mcpOption, ordinaryOption]
    : [ordinaryOption, mcpOption]
  const restoredOption = `body:has([data-testid="${waitingId}"]):not(:has([data-testid="request-user-input-card"] ${settledOption})) ${option}`
  const [, , mcp] = await Promise.all([
    // For ordinary-first the click observes this same selector inside the renderer.
    ordinaryFirst ? undefined : visible(control, restoredOption),
    assertRuntimeWaiting(runtime, taskId, true),
    ordinaryFirst
      ? readMcp()
      : waitForEvidence(async () => {
          const restored = await readMcp()
          return restored.interactionStatus === currentStatus && restored
        }, `The executor did not persist the ${currentStatus} MCP form after reload`),
  ])
  assert.equal(mcp.interactionStatus, currentStatus)
  assert.equal(mcp.expiresAtUnixMs, original.expiresAtUnixMs)
  return restoredOption
}

async function readMcpResult(action) {
  const records = (await readElicitationEvidence(evidencePath)).filter(
    record =>
      record.scenario === `concurrent_${action}` && record.event === 'concurrent_elicitation_result'
  )
  assert.ok(records.length <= 1, 'The real MCP server received duplicate answers')
  return records[0]
}

async function settleMcp(control, action, restoredOption) {
  if (action === 'timeout') {
    let nextProgress = performance.now()
    const result = await waitForEvidence(
      async () => {
        if (performance.now() >= nextProgress) {
          console.log(
            'Waiting for the real concurrent form timeout; ordinary request remains unanswered'
          )
          nextProgress += 60_000
        }
        return readMcpResult(action)
      },
      'The real concurrent MCP form did not expire',
      MCP_FORM_TIMEOUT_MS + DEFAULT_STEP_TIMEOUT_MS
    )
    assert.ok(
      result.elapsedMs >= MCP_FORM_TIMEOUT_MS,
      'Concurrent form expired before the configured deadline'
    )
  } else {
    if (restoredOption) {
      await control.command('clickWhenEnabled', restoredOption, { visible: true })
    } else {
      await control.command(
        'click',
        action === 'cancel'
          ? `${mcpCard} [data-testid="request-user-input-ignore-button"]`
          : mcpOption
      )
    }
    await waitForEvidence(
      () => readMcpResult(action),
      'The real MCP server did not receive the form response'
    )
  }
  const result = await readMcpResult(action)
  assert.deepEqual(
    result.result,
    ['cancel', 'timeout'].includes(action)
      ? { action: 'cancel' }
      : { action: 'accept', content: { audience: 'owner' } }
  )
}

async function readActiveTaskId(control) {
  const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const taskId = snapshot.workbench?.currentRuntimeTask?.taskId
  assert.ok(taskId)
  return taskId
}

async function verifyConcurrentCases(control, runtime) {
  control.setScenario(CONCURRENT_SCENARIO)
  await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL, ACTIVE_WORKBENCH_SELECTOR)
  for (const [index, action] of CONCURRENT_CASES.entries()) {
    const ordinaryFirst = action === 'ordinary_first'
    const mcpEnteredAbort = new AbortController()
    control.concurrentMcpSignal = mcpEnteredAbort.signal
    let releaseOrdinary
    control.concurrentOrdinaryReady = new Promise(resolve => {
      releaseOrdinary = resolve
    })
    let releaseMcp
    control.concurrentMcpReady = new Promise(resolve => {
      releaseMcp = resolve
    })
    control.holdScenarioResponse(CONCURRENT_SCENARIO)
    try {
      await sendPromptUntilScenarioRequest(
        control,
        ACTIVE_COMPOSER_SELECTOR,
        concurrentPrompt(action),
        CONCURRENT_SCENARIO
      )
      let taskId
      if (ordinaryFirst) {
        // Keep the form gated until the native wait has confirmed the live MCP
        // cell. An open elicitation would block that wait from returning.
        await control.awaitScenarioRequestCount(
          CONCURRENT_SCENARIO,
          index * CONCURRENT_REQUESTS_PER_CASE + 4
        )
        taskId = await readActiveTaskId(control)
        // The composer shows the newest pending card, so open the MCP form first.
        await writeFile(`${evidencePath}.concurrent_${action}.ready`, 'ready')
        await visible(control, mcpOption)
        releaseOrdinary()
        await visible(control, ordinaryOption)
      } else {
        await visible(control, ordinaryOption)
        await writeFile(`${evidencePath}.concurrent_${action}.ready`, 'ready')
        await visible(control, mcpOption)
      }
      taskId ??= await readActiveTaskId(control)
      // Read the restored state after reload so this step proves persistence
      // without spending the MCP form deadline on duplicate pre-reload checks.
      await reloadMainWindow(control, 'Reload failed while both native questions were pending')
      // The control queue is shared with transcript reads. Complete the renderer
      // checks first so a slow read cannot block them during the form deadline.
      await Promise.all([
        waitForRestoredTranscript(control, taskId, WORKBENCH_READY_TIMEOUT_MS),
        assertWaiting(control, runtime, taskId, true),
      ])
      await visible(control, ordinaryFirst ? ordinaryOption : mcpOption)
      const transcript = await runtime.transcript(taskId)
      const interactions = await readMcpInteractions(control, taskId, () => transcript)
      const original = interactions.find(
        payload => payload.interactionKind === 'mcp_form' && payload.interactionStatus === 'pending'
      )
      assert.ok(original, 'The real executor omitted the pending MCP form')
      const ordinary = interactions.find(
        payload =>
          payload.interactionScope === original.interactionScope &&
          payload.questions?.some(question => question.id === CONCURRENT_QUESTION_ID)
      )
      assert.ok(ordinary, 'Both real native requests must be recoverable in the same turn')
      assert.notEqual(String(ordinary.requestId), String(original.requestId))
      assert.equal(ordinary.interactionStatus, 'pending')
      assert.equal(ordinary.response, undefined)
      // In the ordinary-first case the native MCP deadline spans both reloads.
      // Keep diagnostic capture off the path to answering that form.
      if (!ordinaryFirst) {
        await captureVerificationScreenshot(
          control,
          `permission-concurrent-${action}-both-pending.png`
        )
      }

      const status =
        action === 'timeout' ? 'expired' : action === 'cancel' ? 'cancelled' : 'answered'
      if (ordinaryFirst) {
        await control.command('click', ordinaryOption)
        await waitForEvidence(
          async () =>
            (await readMatchingElicitation(control, taskId, ordinary, runtime.transcript))
              .interactionStatus === 'answered',
          'The executor did not persist the ordinary answer before reload'
        )
        assert.equal(
          await readMcpResult(action),
          undefined,
          'Ordinary answer settled the real MCP request'
        )
      } else await settleMcp(control, action)
      await reloadMainWindow(control, 'Reload failed after settling only one concurrent request')
      const restoredOption = await assertRemaining(
        control,
        runtime,
        taskId,
        original,
        ordinaryFirst,
        status
      )
      if (!ordinaryFirst) {
        await captureVerificationScreenshot(
          control,
          `permission-concurrent-${action}-one-pending-reloaded.png`
        )
      }

      if (ordinaryFirst) await settleMcp(control, action, restoredOption)
      else {
        await control.command('click', ordinaryOption)
        await waitForEvidence(
          async () =>
            (await readMatchingElicitation(control, taskId, ordinary, runtime.transcript))
              .interactionStatus === 'answered',
          'The executor did not persist the ordinary answer'
        )
      }
      await writeFile(
        join(resultDir, `permission-concurrent-${action}-transcript.json`),
        JSON.stringify(transcript)
      )
      releaseMcp()
      await control.awaitScenarioRequestCount(
        CONCURRENT_SCENARIO,
        (index + 1) * CONCURRENT_REQUESTS_PER_CASE
      )
      // Assert before allowing the model to finish: turn completion cannot clear waiting for us.
      await assertWaiting(control, runtime, taskId, false)
      await reloadMainWindow(control, 'Reload failed after the last concurrent request settled')
      await assertWaiting(control, runtime, taskId, false)
      assert.equal(
        Number(await control.command('getElementCount', `${mcpCard}, ${ordinaryCard}`)),
        0
      )
      const settled = await readMatchingElicitation(control, taskId, original, runtime.transcript)
      assert.equal(settled.interactionStatus, status)
      const answeredOrdinary = await readMatchingElicitation(
        control,
        taskId,
        ordinary,
        runtime.transcript
      )
      assert.equal(answeredOrdinary.interactionStatus, 'answered')
      assert.deepEqual(
        answeredOrdinary.response?.answers,
        {
          [CONCURRENT_QUESTION_ID]: { answers: ['Continue'] },
        },
        'Reload lost the answer to the ordinary question'
      )
      await captureVerificationScreenshot(
        control,
        `permission-concurrent-${action}-settled-reloaded.png`
      )
    } finally {
      mcpEnteredAbort.abort()
      control.concurrentMcpSignal = null
      releaseOrdinary()
      releaseMcp()
      control.releaseScenarioResponse(CONCURRENT_SCENARIO)
    }
    await control.command('waitFor', '[data-testid="message-assistant"]', {
      text: concurrentCompletion(action),
      visible: true,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    })
    await waitForWorkbenchDebugState(
      control,
      state => state.pane?.status?.isBusy === false,
      `Concurrent ${action} turn did not complete`
    )
    console.log(
      `Verified real concurrent request_user_input + MCP: ${action}, waiting and reload assertions passed`
    )
  }
}

export async function verifyConcurrentMcpUserInput(control, runtime) {
  const restartWhenIdle = () =>
    restartCodexWhenIdle(runtime.restartWhenIdle, DEFAULT_STEP_TIMEOUT_MS)
  const { models } = await runtime.rpc(
    'runtime.codex.catalog.overrides.read',
    {
      slugs: [DEFAULT_MODEL_ID],
    },
    DEFAULT_STEP_TIMEOUT_MS
  )
  const model = models.find(model => model.slug === DEFAULT_MODEL_ID)
  assert.ok(model)
  await runtime.rpc(
    'runtime.codex.catalog.overrides.write',
    {
      slug: DEFAULT_MODEL_ID,
      entry: { ...model.effective, tool_mode: 'code_mode' },
    },
    DEFAULT_STEP_TIMEOUT_MS
  )
  let verificationFailed = false
  try {
    await restartWhenIdle()
    await verifyConcurrentCases(control, runtime)
  } catch (error) {
    verificationFailed = true
    throw error
  } finally {
    try {
      await runtime.rpc(
        'runtime.codex.catalog.overrides.write',
        {
          slug: DEFAULT_MODEL_ID,
          entry: model.effective,
        },
        DEFAULT_STEP_TIMEOUT_MS
      )
      await restartWhenIdle()
    } catch (error) {
      if (!verificationFailed) throw error
      console.error(
        'Failed to restore the Codex model catalog after concurrent MCP verification',
        error
      )
    }
  }
}
