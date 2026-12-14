import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { requestExecutor } from './executor-rpc.mjs'
import { assertFindInputFocus } from './legacy-history-search.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { ACTIVE_WORKBENCH_SELECTOR } from './shared.mjs'
import { SCROLLER_SELECTOR } from './streaming-text-fixture.mjs'
import { waitForRestoredTranscript, waitForTranscriptState } from './transcript-restoration.mjs'

const CANCELLATION_TIMEOUT_MS = 3_000

/** Let the real older page arrive only after the reader has stopped scrolling. */
export async function verifyReleasedHistoryPosition(control, { address, resultDir, timeoutMs }) {
  const gates = runtimeTransportGates(control)
  const anchors = `${SCROLLER_SELECTOR} [data-scroll-anchor]`
  const indicator = `${SCROLLER_SELECTOR} [data-testid="runtime-transcript-history-loading"]`
  const { pane } = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
  const cursor = pane.transcript.beforeCursor
  assert.ok(cursor, 'Reading stability requires an unloaded page')
  const id = 'history-after-wheel-release'
  await gates.arm({
    id,
    kind: 'response',
    name: 'runtime.tasks.transcript',
    where: [
      { path: 'params.taskId', equals: address.taskId },
      { path: 'params.beforeCursor', equals: cursor },
    ],
  })
  let sampling = false
  let sample
  try {
    for (const ratio of [0.25, 0.08, 0]) {
      await control.command('scrollToRatioAsUser', SCROLLER_SELECTOR, { value: String(ratio) })
    }
    await gates.wait(id, undefined, timeoutMs)
    await control.command('waitFor', `${indicator}[aria-hidden="false"]`, { timeoutMs })
    const [viewport] = JSON.parse(await control.command('getElementMetrics', SCROLLER_SELECTOR))
    const [spinner] = JSON.parse(await control.command('getElementMetrics', indicator))
    assert.ok(
      spinner.height > 0 && spinner.top >= viewport.top && spinner.bottom <= viewport.bottom,
      'The history loading indicator is outside the reading viewport'
    )
    const paragraphs = JSON.parse(
      await control.command('getElementMetrics', anchors, { value: 'includeText' })
    )
    const anchor = paragraphs.find(
      row => row.text && row.top >= viewport.top && row.bottom <= viewport.top + viewport.height / 2
    )
    assert.ok(anchor, 'No visible paragraph at the released history position')
    await control.command('startScrollStabilitySampling', anchors, {
      value: JSON.stringify({
        anchorText: anchor.text,
        scrollerSelector: SCROLLER_SELECTOR,
        durationMs: 2 * timeoutMs,
      }),
    })
    sampling = true
    await gates.release(id)
    await waitForTranscriptState(
      control,
      ({ pane }) =>
        pane?.currentRuntimeTask?.taskId === address.taskId &&
        pane.transcript.beforeCursor !== cursor &&
        pane.transcript.loadingMoreBefore === false,
      'The released history page did not advance the cursor',
      timeoutMs
    )
    await control.command('waitFor', anchors, { text: anchor.text, stableMs: 250, timeoutMs })
    assert.equal(Number(await control.command('getElementCount', indicator)), 0)
    assert.equal(JSON.parse(await control.command('getScrollStabilitySample', anchors)).done, false)
  } finally {
    await gates.reset()
    if (sampling) {
      sample = JSON.parse(await control.command('stopScrollStabilitySampling', anchors))
      await writeFile(join(resultDir, 'history-after-wheel-release.json'), JSON.stringify(sample))
    }
  }
  assert.equal(sample.missingFrames, 0, 'The released paragraph disappeared during pagination')
  const first = sample.frames[0]
  assert.ok(sample.frames.at(-1).scrollHeight > first.scrollHeight, 'History did not grow')
  for (const frame of [...sample.frames, ...sample.scrollEvents]) {
    assert.ok(
      Math.abs(frame.anchorTop - first.anchorTop) <= 2,
      `History moved after wheel release: ${JSON.stringify({ first, frame })}`
    )
  }
}

export function transcriptRequestState(log, requestId) {
  const lines = log
    .split('\n')
    .filter(line => line.includes(`request_id=${requestId} method=runtime.tasks.transcript `))
  if (lines.some(line => line.includes('code=request_cancelled '))) return 'cancelled'
  if (lines.some(line => line.includes('app IPC request finished') && line.includes('ok=true')))
    return 'completed'
  if (lines.some(line => line.includes('app IPC request failed'))) return 'failed'
  return 'pending'
}

function startedTranscriptRequests(log) {
  return [
    ...log.matchAll(
      /app IPC request started request_id=(\S+) method=runtime\.tasks\.transcript\b/g
    ),
  ].map(match => match[1])
}

async function waitForExecutorEvidence(read, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const evidence = await read()
    if (predicate(evidence)) return evidence
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail(message)
}

export async function verifyOlderHistoryReadCancellation(
  control,
  { address, otherTaskId, resultDir, timeoutMs }
) {
  const gates = runtimeTransportGates(control)
  const find = '[data-testid="conversation-find-input"]'
  const composer = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
  // Find keeps the reading view stable while an older page is chosen explicitly.
  await control.command('nativePress', composer, {
    key: `${process.platform === 'darwin' ? 'Meta' : 'Control'}+F`,
  })
  await assertFindInputFocus(control, find)
  await control.command('fill', find, { value: '' })
  await gates.reset()
  const settled = await waitForTranscriptState(
    control,
    snapshot =>
      snapshot.pane?.currentRuntimeTask?.taskId === address.taskId &&
      snapshot.pane.transcript.loading === false &&
      snapshot.pane.transcript.loadingMoreBefore === false,
    'The source history did not settle before the cancellation check',
    timeoutMs
  )
  const cursor = settled.pane.transcript.beforeCursor
  assert.ok(cursor, 'The cancellation check requires a real older history page')
  const gateId = 'leaving-older-history-read'
  await gates.arm({
    id: gateId,
    kind: 'request',
    name: 'runtime.tasks.transcript',
    where: [
      { path: 'params.taskId', equals: address.taskId },
      { path: 'params.beforeCursor', equals: cursor },
    ],
  })
  const logPath = join(resultDir, 'executor.log')
  const readLog = () => readFile(logPath, 'utf8')
  try {
    await control.command(
      'click',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="load-older-runtime-transcript-button"]`
    )
    await gates.wait(gateId, undefined, timeoutMs)
    const priorRequests = new Set(startedTranscriptRequests(await readLog()))
    await gates.release(gateId)
    const started = await waitForExecutorEvidence(
      readLog,
      log => startedTranscriptRequests(log).some(id => !priorRequests.has(id)),
      'The older history request never entered the real executor IPC',
      CANCELLATION_TIMEOUT_MS
    )
    const newRequests = startedTranscriptRequests(started).filter(id => !priorRequests.has(id))
    assert.equal(newRequests.length, 1, 'The controlled older page must identify one IPC request')
    const requestId = newRequests[0]
    assert.equal(transcriptRequestState(started, requestId), 'pending')
    await control.command('click', `[data-testid="runtime-local-task-row-${otherTaskId}"]`)
    const cancelled = await waitForExecutorEvidence(
      readLog,
      log => transcriptRequestState(log, requestId) !== 'pending',
      'Leaving the conversation did not cancel its running history read',
      CANCELLATION_TIMEOUT_MS
    )
    assert.equal(
      transcriptRequestState(cancelled, requestId),
      'cancelled',
      'The abandoned older page completed instead of being cancelled in the executor'
    )
    await waitForRestoredTranscript(control, otherTaskId, timeoutMs)
    // Both real admission slots remain usable after the abandoned subscriber exits.
    const pages = await Promise.all(
      [1, 2].map(limit =>
        requestExecutor(control, 'runtime.tasks.transcript', { address, limit }, timeoutMs)
      )
    )
    assert.ok(pages.every(page => Array.isArray(page.turns)))
    await writeFile(
      join(resultDir, 'older-history-cancellation.json'),
      JSON.stringify({ requestId, state: 'cancelled', completedProbeReads: pages.length }, null, 2)
    )
  } finally {
    await gates.reset()
  }
  const returnGate = 'return-after-older-history-cancellation'
  await gates.arm({
    id: returnGate,
    kind: 'response',
    name: 'runtime.tasks.transcript',
    where: [{ path: 'params.taskId', equals: address.taskId }],
  })
  try {
    await control.command('click', `[data-testid="runtime-local-task-row-${address.taskId}"]`)
    await gates.wait(returnGate, undefined, timeoutMs)
    await control.command('nativePress', composer, {
      key: `${process.platform === 'darwin' ? 'Meta' : 'Control'}+F`,
    })
    await assertFindInputFocus(control, find)
    await gates.release(returnGate)
    // Keep find open until the native search assertions take over the reading view.
    await waitForRestoredTranscript(control, address.taskId, timeoutMs)
  } finally {
    await gates.reset()
  }
}
