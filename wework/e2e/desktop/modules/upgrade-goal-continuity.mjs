import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requestExecutor } from './executor-rpc.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { waitForCompletedRuntimeTaskThread } from './runtime-task-evidence.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const OBJECTIVE = 'WEWORK_UPGRADE_PERSISTED_GOAL'

/** Exercise persisted native Goals through the real task owner and startup recovery. */
export function createUpgradeGoalContinuity(pair, control, timeoutMs, executorHome) {
  const enabled = pair.to.afterStopPreparation === 1
  const directory = join(executorHome, 'runtime-work')
  const database = join(directory, 'turn-queue-v2.sqlite')
  const legacyQueue = join(directory, 'turn-queue.json')
  const legacyKey = join(directory, 'turn-queue.key')
  let sourceKey
  let sourceDigest
  let preservedDigest
  const held = new Map()
  const phases = []
  let address
  let original
  let requests = 0
  let armedAt = 0
  let holding = false
  let seedAnswer
  let pausedStartupPreserved = false
  const rpc = (method, params) => requestExecutor(control(), method, params, timeoutMs)
  const waitInference = minimum =>
    waitForValue(
      async () => requests,
      count => count >= minimum,
      'Persisted Goal did not automatically reach inference',
      timeoutMs
    )
  const finish = (response, id) => {
    if (!response.destroyed)
      response.end(
        createSse([assistantMessage('Upgrade Goal observation finished'), responseCompleted(id)])
      )
  }
  return {
    completedModelResponse(id) {
      const completed = responseCompleted(id)
      if (enabled)
        completed.response.usage = {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 0 },
        }
      return completed
    },
    handleModel(body, response) {
      const input = JSON.stringify(body.input ?? body.messages)
      if (!enabled || !holding || !input.includes(OBJECTIVE) || !input.includes(seedAnswer))
        return false
      requests++
      const id = `upgrade-goal-${requests}`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(createSse([responseCreated(id)]))
      response.flushHeaders()
      held.set(response, id)
      response.once('close', () => held.delete(response))
      return true
    },
    async arm(initialTurn) {
      if (!enabled) return
      if (!address) {
        const snapshot = JSON.parse(await control().command('getWorkbenchDebugSnapshot', 'body'))
        address = snapshot.pane?.currentRuntimeTask
        assert.ok(address?.taskId)
      }
      holding = true
      armedAt = requests
      if (!original) {
        assert.ok(initialTurn, 'The source Goal must be created through a real user turn')
        seedAnswer = initialTurn.answer
        await control().command('clickWhenEnabled', '[data-testid="add-context-button"]')
        await control().command('click', '[data-testid="set-goal-button"]')
        await initialTurn.send(`${initialTurn.prompt} ${OBJECTIVE}`)
        await waitInference(armedAt + 1)
      }
      const result = await rpc('runtime.tasks.goal.set', {
        address,
        objective: OBJECTIVE,
        status: 'active',
        tokenBudget: 123456,
      })
      assert.equal(result.success, true)
      await waitInference(armedAt + 1)
      if (preservedDigest) {
        const digest = createHash('sha256')
          .update(await readFile(legacyQueue))
          .digest('hex')
        assert.equal(digest, preservedDigest, 'Target writes changed the rollback queue')
        assert.ok(
          sourceKey.equals(await readFile(legacyKey)),
          'Target writes changed the rollback key'
        )
      }
      original = (await rpc('runtime.tasks.goal.get', { address })).goal
      assert.equal(original.status, 'active')
      assert.ok(original.tokensUsed > 0, 'Source Goal must persist nonzero accounting')
      armedAt = requests
      console.log('[upgrade-e2e] Active source Goal is running with persisted nonzero accounting')
    },
    async verifyResumed(stage, targetResources) {
      if (!enabled) return
      // Observe inference before issuing any task/Goal read that could load a session.
      let isolatedUpgrade = false
      if (stage === 'upgrade' && sourceKey) {
        const target = JSON.parse(await readFile(join(targetResources, 'components.json'), 'utf8'))
        assert.ok(target.turnQueueVersion === undefined || target.turnQueueVersion === 2)
        isolatedUpgrade = target.turnQueueVersion === 2 || existsSync(database)
      }
      if (isolatedUpgrade) {
        if (existsSync(database)) {
          const db = new DatabaseSync(database, { readOnly: true })
          try {
            assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
            assert.equal(
              db.prepare('SELECT count(*) AS n FROM records').get().n,
              0,
              'First use of the isolated queue must start empty'
            )
          } finally {
            db.close()
          }
        }
        assert.equal(requests, armedAt, 'Target executed the legacy Goal')
        const bytes = await readFile(legacyQueue)
        const envelope = JSON.parse(bytes)
        assert.equal(envelope.version, 1)
        assert.ok(sourceKey.equals(await readFile(legacyKey)), 'Upgrade replaced the rollback key')
        const decipher = createDecipheriv(
          'aes-256-gcm',
          sourceKey,
          Buffer.from(envelope.nonce, 'base64')
        )
        const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
        decipher.setAAD(Buffer.from('wework-runtime-turn-queue-v1'))
        decipher.setAuthTag(ciphertext.subarray(-16))
        const legacy = JSON.parse(
          Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()])
        )
        assert.equal(legacy.activeGoalTurns[address.taskId].localTaskId, address.taskId)
        assert.equal(
          createHash('sha256').update(bytes).digest('hex'),
          sourceDigest,
          'Target startup changed the rollback queue'
        )
        preservedDigest = sourceDigest
      } else {
        await waitInference(armedAt + 1)
        phases.push(stage)
      }
      const resumed = (await rpc('runtime.tasks.goal.get', { address })).goal
      for (const key of ['id', 'threadId', 'objective', 'status', 'tokenBudget', 'createdAt'])
        assert.deepEqual(resumed[key], original[key], `${stage} lost Goal ${key}`)
      assert.ok(resumed.tokensUsed >= original.tokensUsed, `${stage} reset Goal accounting`)
      assert.ok(
        resumed.timeUsedSeconds >= original.timeUsedSeconds,
        `${stage} reset Goal elapsed time`
      )
      const paused = await rpc('runtime.tasks.goal.set', { address, status: 'paused' })
      assert.equal(paused.goal.status, 'paused')
      if (stage === 'upgrade' && preservedDigest)
        assert.equal(
          requests,
          armedAt,
          'Legacy inference started before the target paused the Goal'
        )
      holding = false
      for (const [response, id] of held) finish(response, id)
      held.clear()
      await waitForCompletedRuntimeTaskThread(control(), address.taskId, timeoutMs)
    },
    async restartPaused(restart) {
      if (!enabled) return
      const before = requests
      await restart()
      await control().command('waitFor', '[data-testid="app-shell"]', { timeoutMs })
      const paused = (await rpc('runtime.tasks.goal.get', { address })).goal
      assert.equal(paused.status, 'paused', 'Ordinary startup must not activate a paused Goal')
      for (const key of ['id', 'threadId', 'objective', 'tokenBudget', 'createdAt'])
        assert.deepEqual(paused[key], original[key], `Paused startup lost Goal ${key}`)
      assert.equal(requests, before, 'Paused startup unexpectedly resumed Goal inference')
      assert.ok(paused.tokensUsed >= original.tokensUsed, 'Paused startup reset Goal accounting')
      pausedStartupPreserved = true
    },
    async beforeRestart() {
      if (!enabled) return
      assert.equal(requests, armedAt, 'Target preparation must not recover the source Goal')
      if (existsSync(database) || !existsSync(legacyQueue)) return
      sourceKey = await readFile(legacyKey)
      return async () => {
        sourceDigest = createHash('sha256')
          .update(await readFile(legacyQueue))
          .digest('hex')
      }
    },
    assertStopped() {
      if (enabled)
        assert.equal(requests, armedAt, 'Goal inference started before stopped migration completed')
    },
    cleanup() {
      for (const [response, id] of held) finish(response, id)
      held.clear()
    },
    evidence() {
      return enabled
        ? {
            originalGoalPreserved: true,
            nonzeroAccounting: true,
            automaticallyResumed: phases,
            isolatedLegacyQueueOnUpgrade: Boolean(preservedDigest),
            pausedStartupPreserved,
          }
        : undefined
    },
  }
}
