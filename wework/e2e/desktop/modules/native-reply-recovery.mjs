import assert from 'node:assert/strict'
import { mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'
import { verifyProjectFieldFocus } from './project-create-focus-indicator.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { verifyNoPendingQuestionsOnPage } from './pending-interactions-tab.mjs'

export const NATIVE_RECOVERY_TEXT = 'WEWORK_UNSENT_NATIVE_REPLY_MUST_SURVIVE'
const TEXT = '[data-testid="interaction-unsent-text"]'

async function waitFor(read, ready, message) {
  const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (ready(last)) return last
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(`${message}: ${JSON.stringify(last)}`)
}

export async function pendingFixture(storagePath, question) {
  return waitFor(
    async () => {
      const { entries } = JSON.parse(await readFile(storagePath, 'utf8'))
      for (const [key, value] of Object.entries(entries)) {
        if (!key.startsWith('wework.interactions:') || !key.endsWith(':pending')) continue
        const item = JSON.parse(value).find(row => row.question === question)
        if (!item) continue
        return {
          accountKey: key.slice('wework.interactions:'.length, -':pending'.length),
          interactionId: JSON.stringify([
            item.address.deviceId,
            item.address.taskId,
            item.requestKey,
          ]),
          url: item.originalUrl,
        }
      }
      return null
    },
    Boolean,
    'The real pending question was not persisted'
  )
}

const SEND = 'runtime.tasks.send'
const DISCONNECT = 'Native reply transport disconnected'

function localReplyTransport(control) {
  const snapshot = async () =>
    JSON.parse(await control.command('getLocalExecutorRequestHoldSnapshot', 'body'))
  const release = () => control.command('releaseLocalExecutorRequestHold', 'body')
  return {
    arm: () =>
      control.command('holdLocalExecutorRequests', 'body', {
        value: JSON.stringify({ method: SEND, phase: 'before-dispatch' }),
      }),
    async waitForNativeReply() {
      const native = JSON.parse(await control.command('awaitLocalExecutorRequestHold', 'body'))
      assert.equal(native.heldCount, 1, 'The native reply must be sending before the task answer')
      await control.command('failNextLocalExecutorRequest', 'body', {
        value: JSON.stringify({ method: SEND, message: DISCONNECT }),
      })
    },
    waitForOverlap: () =>
      waitFor(
        snapshot,
        hold => hold?.heldCount === 2,
        'The real task answer did not overlap the native send'
      ),
    async release() {
      assert.equal(await release(), 'true')
    },
    waitForCompletion: () =>
      waitFor(
        snapshot,
        hold => hold?.completedCount === 2,
        'The two concurrent sends did not finish'
      ),
    cleanup: release,
  }
}

function remoteReplyTransport(control, fixture, deviceId, taskAnswerText) {
  const [fixtureDevice, taskId] = JSON.parse(fixture.interactionId)
  assert.equal(fixtureDevice, deviceId)
  assert.ok(taskId, 'The native reply must address a remote task')
  const gates = runtimeTransportGates(control)
  const native = 'native-reply-before-dispatch'
  const answer = 'task-answer-before-dispatch'
  const accepted = 'task-answer-socket-response'
  const where = [
    { path: 'deviceId', equals: deviceId },
    { path: 'params.taskId', equals: taskId },
  ]
  assert.ok(taskAnswerText, 'The remote overlap gate requires the intended task answer')
  const taskAnswerWhere = [...where, { path: 'params.message', equals: taskAnswerText }]
  const assertTarget = capture => {
    assert.equal(capture.value.deviceId, deviceId)
    assert.equal(capture.value.params.taskId, taskId)
  }
  let nativeMessageId
  return {
    arm: () =>
      gates.arm({
        id: native,
        kind: 'request',
        name: SEND,
        hold: true,
        rejectRequest: DISCONNECT,
        where: [
          ...where,
          {
            path: 'params.requestUserInputResponse.answers.*.answers.*',
            equals: NATIVE_RECOVERY_TEXT,
          },
        ],
      }),
    async waitForNativeReply(reply) {
      const pending = await gates.wait(native)
      assertTarget(pending)
      nativeMessageId = reply.id
      assert.equal(pending.value.params.clientUserMessageId, nativeMessageId)
      assert.equal(pending.deliveries, 0)
      assert.equal(pending.dropped, undefined)
      await gates.arm({ id: answer, kind: 'request', name: SEND, where: taskAnswerWhere })
    },
    async waitForOverlap() {
      const taskAnswer = await gates.wait(answer)
      assertTarget(taskAnswer)
      assert.equal(taskAnswer.value.params.message, taskAnswerText)
      const answerMessageId = taskAnswer.value.params.clientUserMessageId
      assert.ok(answerMessageId, 'The real task answer did not expose its message ID')
      assert.notEqual(answerMessageId, nativeMessageId)
      assert.equal(taskAnswer.deliveries, 0)
      const pending = await gates.read(native)
      assert.equal(pending.deliveries, 0, 'The native reply must still be held')
      assert.equal(pending.dropped, undefined)
      await gates.arm({
        id: accepted,
        kind: 'response',
        name: SEND,
        hold: false,
        where: [
          ...taskAnswerWhere,
          { path: 'params.clientUserMessageId', equals: answerMessageId },
        ],
      })
    },
    async release() {
      await gates.release(native)
      assert.equal((await gates.read(native)).dropped, true)
      await gates.release(answer)
    },
    async waitForCompletion() {
      const response = await gates.wait(accepted)
      assertTarget(response)
      assert.equal(response.value.params.message, taskAnswerText)
      assert.equal(response.value.result.accepted, true, 'The Socket task answer was not accepted')
      assert.equal((await gates.read(native)).deliveries, 0)
    },
    cleanup: () => gates.reset(),
  }
}

/** Reuse the existing turn, executor failure gate, host queue and actual disk store. */
export async function answerWithNativeReplyStorageFailure(
  control,
  { electronUserDataDirectory, question, submit, waitForTaskAnswer, remoteDeviceId, taskAnswerText }
) {
  const storagePath = join(electronUserDataDirectory, 'renderer-local-storage.json')
  await control.command('flushRendererStorage', 'body')
  const fixture = await pendingFixture(storagePath, question)
  const readQueue = async () =>
    JSON.parse(
      await control.command('getNativeNotificationReplies', 'body', {
        value: fixture.accountKey,
      })
    )
  const transport = remoteDeviceId
    ? remoteReplyTransport(control, fixture, remoteDeviceId, taskAnswerText)
    : localReplyTransport(control)
  const backup = `${storagePath}.native-reply-recovery-${Date.now()}`
  let blocked = false
  let moved = false
  let reply
  try {
    await transport.arm()
    reply = JSON.parse(
      await control.command('enqueueNativeNotificationReply', 'body', {
        value: JSON.stringify({ ...fixture, text: NATIVE_RECOVERY_TEXT }),
      })
    )
    await transport.waitForNativeReply(reply)
    await submit()
    await transport.waitForOverlap()
    await control.command('flushRendererStorage', 'body')
    await rename(storagePath, backup)
    moved = true
    // The renderer can flush again between the move and this fixture,
    // recreating the storage file. Replace whatever it writes until the path
    // is a directory, so the assertion below observes the real filesystem
    // failure instead of an EEXIST race.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await mkdir(storagePath)
        break
      } catch (error) {
        if (error?.code !== 'EEXIST' || attempt >= 5) throw error
        await rm(storagePath, { recursive: true, force: true })
      }
    }
    blocked = true
    await transport.release()
    await waitForTaskAnswer()
    await transport.waitForCompletion()
    // A real filesystem error, not a mocked rendererStorage success/failure response.
    await assert.rejects(
      () => control.command('flushRendererStorage', 'body'),
      /directory|EISDIR|EACCES|EPERM/i
    )
    assert.ok(
      (await readQueue()).some(row => row.id === reply.id),
      'Persistence failure acknowledged the only host copy'
    )
    assert.ok(
      !(await readFile(backup, 'utf8')).includes(reply.id),
      'The fixture did not exercise an uncommitted recovery record'
    )
  } finally {
    try {
      await transport.cleanup()
    } finally {
      if (blocked) await rmdir(storagePath)
      if (moved) await rename(backup, storagePath)
    }
  }
  await control.command('refreshRuntimeWork', 'body')
  await waitFor(
    readQueue,
    rows => rows.every(row => row.id !== reply.id),
    'Recovery never transferred ownership from the host'
  )
  await control.command('flushRendererStorage', 'body')
  const draftKey = `wework.interactions:${fixture.accountKey}:drafts`
  const { entries } = JSON.parse(await readFile(storagePath, 'utf8'))
  const saved = JSON.parse(entries[draftKey])[fixture.interactionId]
  assert.equal(saved.text, NATIVE_RECOVERY_TEXT)
  assert.equal(saved.interaction.question, question)
  assert.ok(
    saved.nativeReplyIds.includes(reply.id),
    'Recovery must persist the receipt with its text and metadata'
  )
  return { ...fixture, id: reply.id, storagePath, draftKey }
}

async function assertRecovered(control, recovery, projectCount) {
  await verifyNoPendingQuestionsOnPage(control, projectCount)
  assert.equal(Number(await control.command('getElementCount', TEXT)), 0)
  await control.command('clickWhenEnabled', '[data-testid="interactions-history"]')
  const row = `[data-testid="interaction-list-item"][data-interaction-id=${JSON.stringify(recovery.interactionId)}]`
  await control.command('clickWhenEnabled', `${row}:has([data-testid="interaction-draft-label"])`, {
    visible: true,
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('waitFor', TEXT, { visible: true })
  assert.equal(await control.command('getValue', TEXT), NATIVE_RECOVERY_TEXT)
  const queue = JSON.parse(
    await control.command('getNativeNotificationReplies', 'body', { value: recovery.accountKey })
  )
  assert.ok(
    queue.every(row => row.id !== recovery.id),
    'An acknowledged reply reappeared after reload'
  )
}

export async function verifyNativeReplyRecoveryAfterReload(
  control,
  recovery,
  projectCount,
  restartDesktopApp
) {
  await assertRecovered(control, recovery, projectCount)
  await verifyProjectFieldFocus(control, 'interaction-unsent-text')
  // The host process is replaced; recovery must come from the real disk record.
  await restartDesktopApp()
  await assertRecovered(control, recovery, projectCount)
  await control.command('click', '[data-testid="interaction-discard-unsent"]')
  await waitFor(
    () => control.command('getElementCount', TEXT),
    count => Number(count) === 0,
    'Discarding the unsent reply left its recovery entry visible'
  )
  await control.command('flushRendererStorage', 'body')
  const { entries } = JSON.parse(await readFile(recovery.storagePath, 'utf8'))
  assert.equal(JSON.parse(entries[recovery.draftKey])[recovery.interactionId], undefined)
  const ready = control.readyCount
  await control.command('reloadMainWindow', 'body')
  await control.awaitReadyAfter(ready)
  await verifyNoPendingQuestionsOnPage(control, projectCount)
  assert.equal(
    Number(await control.command('getElementCount', TEXT)),
    0,
    'Discarded recovery returned after reload'
  )
}
