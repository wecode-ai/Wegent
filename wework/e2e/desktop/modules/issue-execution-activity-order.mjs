import assert from 'node:assert/strict'
import { waitForValue } from './wait.mjs'

export async function verifyExecutionActivityOrder(control, scope, phase, timeoutMs) {
  const list = scope('[data-testid="cloud-task-activity-list"]')
  const history = scope('[data-testid="issue-history"]')
  const expectedStatus = phase === 'running' ? '进行中' : '待确认'
  await control.command('waitFor', `${history} [data-testid^="cloud-task-status-event-"]`, {
    text: expectedStatus,
    timeoutMs,
  })
  await control.command('waitFor', `${list} [data-testid^="cloud-task-activity-card-"]`, {
    timeoutMs,
  })
  const historyOrder = JSON.parse(await control.command('getTestIdOrder', history))
  const statusIds = historyOrder.filter(id => id.startsWith('cloud-task-status-event-'))
  assert.ok(statusIds.length >= 2, `Missing ${phase} Issue status history: ${historyOrder}`)
  const [lastStatus] = statusIds
  const status = `${history} [data-testid="${lastStatus}"]`
  assert.ok(
    (await control.command('getText', status)).includes(expectedStatus),
    `The last status event does not describe the ${phase} execution`
  )
  const order = JSON.parse(await control.command('getTestIdOrder', list))
  const cardId = order.find(id => id.startsWith('cloud-task-activity-card-'))
  assert.ok(cardId, `Missing ${phase} execution activity`)
  const activity = `${list} [data-testid="${cardId}"]`
  const timestamp = async (selector, attribute) => {
    const at = await control.command('getAttribute', selector, { value: attribute })
    assert.ok(at, `Missing timeline timestamp for ${selector}`)
    const time = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(at) ? at : `${at}Z`)
    assert.ok(Number.isFinite(time), `Invalid timeline timestamp: ${at}`)
    const fraction = /\.\d{3}(\d+)/.exec(at)?.[1] ?? ''
    return { time, fraction }
  }
  const statusAt = await timestamp(`${status} time[datetime]`, 'datetime')
  const activityAt = await timestamp(activity, 'data-activity-at')
  const precision = Math.max(statusAt.fraction.length, activityAt.fraction.length)
  assert.ok(
    statusAt.time < activityAt.time ||
      (statusAt.time === activityAt.time &&
        statusAt.fraction.padEnd(precision, '0') <= activityAt.fraction.padEnd(precision, '0')),
    `The ${phase} execution activity appeared before its status transition`
  )
}

export async function readIssueExecutionCardId(control, scoped, childSelector, timeoutMs) {
  const prefix = 'cloud-task-activity-card-'
  const card = scoped(`[data-testid^="${prefix}"]:has(${childSelector})`)
  if (timeoutMs !== undefined) await control.command('waitFor', card, { timeoutMs })
  const testId = await control.command('getAttribute', card, { value: 'data-testid' })
  assert.ok(testId?.startsWith(prefix), `Expected an execution card containing ${childSelector}`)
  return testId.slice(prefix.length)
}

async function ensureReplyComposer(control, scoped, activityId, timeoutMs) {
  const composer = scoped(
    '[data-testid="issue-reply-composer"] [data-testid="cloud-task-activity-composer"]'
  )
  const replyToggle = scoped(`[data-testid="cloud-task-activity-reply-toggle-${activityId}"]`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      Number(await control.command('getElementCount', `${replyToggle}[aria-expanded="true"]`)) > 0
    ) {
      await control.command('waitFor', composer, { visible: true, timeoutMs })
      return composer
    }
    if ((await control.command('clickIfPresent', replyToggle)) === 'clicked') {
      await control.command('waitFor', `${replyToggle}[aria-expanded="true"]`, { timeoutMs })
      await control.command('waitFor', composer, { visible: true, timeoutMs })
      return composer
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`Unable to find the Issue reply composer or reply action for activity ${activityId}`)
}

async function sendIssueReply(control, scoped, activityId, content, timeoutMs, submit) {
  const composer = await ensureReplyComposer(control, scoped, activityId, timeoutMs)
  await control.command('fill', composer, { value: content })
  await submit(composer)
  await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
    text: content,
    timeoutMs,
  })
}

export async function verifyRunningIssueDispatch(
  control,
  scoped,
  { waitForExecutionStart, waitForStatus, beforeActivity = async () => {}, timeoutMs }
) {
  await waitForExecutionStart()
  await waitForStatus('in_progress')
  await beforeActivity()
  await verifyExecutionActivityOrder(control, scoped, 'running', timeoutMs)
}

export async function waitForIssueDispatchResult(
  control,
  scoped,
  result,
  timeoutMs,
  waitForStatus
) {
  await waitForStatus('in_review')
  await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
    text: result,
    timeoutMs,
  })
}

async function verifyQueuedReplyHistory(readTranscript, original, replies, timeoutMs) {
  const completedReplies = (history, reply) =>
    history.messages?.filter(
      message =>
        message.role === 'assistant' &&
        message.status === 'done' &&
        message.content?.includes(reply.result)
    ) ?? []
  const history = await waitForValue(
    readTranscript,
    transcript => replies.every(reply => completedReplies(transcript, reply).length > 0),
    'The original native history did not record both completed Issue replies',
    timeoutMs
  )
  assert.equal(history.taskId, original.taskId, 'History must belong to the original Issue task')
  assert.equal(
    history.sessionThreadId ?? history.threadId,
    original.threadId,
    'History must belong to the original native thread'
  )
  const turnPositions = replies.map(reply => {
    const messages = completedReplies(history, reply)
    assert.equal(messages.length, 1, `Expected exactly one native reply for ${reply.prompt}`)
    const [{ turnId }] = messages
    assert.ok(turnId, `Expected a native turn ID for ${reply.prompt}`)
    const position = history.turns.findIndex(turn => turn.id === turnId)
    assert.ok(position >= 0, `Native turn ${turnId} for ${reply.prompt} is missing from history`)
    return position
  })
  assert.ok(
    turnPositions[0] < turnPositions[1],
    'Both replies must complete in separate native turns in submission order'
  )
}

export async function verifyQueuedIssueReplies(
  control,
  scoped,
  { activityId, taskId, replies, timeoutMs, model, readTask, readTranscript, observe }
) {
  const original = await waitForValue(
    readTask,
    task => Boolean(task?.taskId && task.threadId),
    'The original Issue execution did not persist a task and thread',
    timeoutMs
  )
  assert.equal(original.taskId, taskId, 'The Runtime task must match the original Issue binding')
  const [first, second] = replies
  const turns = () => model.turns()
  const waitForTurns = expected =>
    waitForValue(
      turns,
      observed => observed.length >= expected,
      `The Issue follow-ups did not start ${expected} model turns`,
      timeoutMs
    )
  try {
    const pressEnter = composer => control.command('press', composer, { key: 'Enter' })
    await sendIssueReply(
      control,
      scoped,
      activityId,
      first.prompt,
      first.timeoutMs ?? timeoutMs,
      first.submit ?? pressEnter
    )
    assert.deepEqual(await waitForTurns(1), [first.prompt], 'The first reply must execute once')
    await observe.firstRunning?.()
    await sendIssueReply(
      control,
      scoped,
      activityId,
      second.prompt,
      second.timeoutMs ?? timeoutMs,
      pressEnter
    )
    await observe.queued()
    assert.deepEqual(
      turns(),
      [first.prompt],
      'The second reply started before the first was released'
    )
    await observe.beforeFirstRelease?.()
    assert.deepEqual(
      turns(),
      [first.prompt],
      'The second reply reached the model before the first was released'
    )
  } finally {
    model.releaseFirst()
  }
  assert.deepEqual(
    await waitForTurns(2),
    [first.prompt, second.prompt],
    'Queued Issue follow-ups must execute once each in submission order'
  )
  await observe.secondRunning?.()
  model.releaseSecond?.()
  const activity = scoped('[data-testid="cloud-task-activity-list"]')
  await control.command('waitFor', activity, { text: first.result, timeoutMs })
  const firstReply = await observe.firstCompleted?.()
  try {
    await control.command('waitFor', activity, { text: second.result, timeoutMs })
  } catch (error) {
    try {
      await observe.secondReplyMissing?.()
    } catch (diagnosticError) {
      console.warn('[desktop-e2e] Unable to inspect the queued Issue reply', diagnosticError)
    }
    throw error
  }
  const evidence = await observe.completed(firstReply)
  const resumed = await readTask()
  assert.equal(resumed?.taskId, original.taskId, 'Queued replies changed the Issue Runtime task')
  assert.equal(resumed.threadId, original.threadId, 'Queued replies opened a new native thread')
  await verifyQueuedReplyHistory(readTranscript, original, replies, timeoutMs)
  assert.deepEqual(turns(), [first.prompt, second.prompt], 'A queued reply executed more than once')
  return evidence
}
