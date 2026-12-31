import assert from 'node:assert/strict'
import { rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { selectedToolCall } from './model-tool-calls.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { MODEL_REQUEST_TIMEOUT_MS } from './shared.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  COMPOSER_SELECTOR,
  latestModelInputText,
  openNewChatWithE2EModel,
  requestContainsToolOutputForCall,
  responseCompleted,
  responseCreated,
  selectShellTool,
  sse,
} from './streaming-text-fixture.mjs'
import { waitForValue, withTimeout } from './wait.mjs'

const PROMPT = 'WEWORK_CANCEL_WITH_COMMAND_RESULT_IN_FLIGHT'
const OUTPUT = 'WEWORK_LATE_COMMAND_RESULT'
const RELEASE = '.wework-e2e-release-late-command'
const CALL = 'late-command-result'
const COMPLETION_GATE = 'late-command-completion'
const TRANSCRIPT_GATE = 'late-command-transcript'
// A command that outlives its yield window keeps running as a Codex background
// terminal; stopping its turn must end that process, not only the turn.
const RUNNING_PROMPT = 'WEWORK_STOP_WHILE_COMMAND_RUNS'
const RUNNING_CALL = 'stop-running-command'
const HEARTBEAT = '.wework-e2e-stop-heartbeat'
const HEARTBEAT_QUIET_MS = 3_000
const CLEANUP_BUDGET_MS = 15_000

export function createStreamingCommandCancellationChecks({
  workspacePath,
  resultDir,
  uiTimeoutMs,
}) {
  const held = new Set()
  const runningCommandYielded = Promise.withResolvers()
  const hold = response => {
    held.add(response)
    response.once('close', () => held.delete(response))
  }
  return {
    cleanup() {
      for (const response of held) response.end()
    },
    handleModelRequest(body, response, id) {
      if (requestContainsToolOutputForCall(body, RUNNING_CALL)) {
        // The command yielded and runs on: keep the turn open until it is stopped.
        runningCommandYielded.resolve()
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        hold(response)
        response.write(sse([responseCreated(id)]))
        return true
      }
      if (latestModelInputText(body).includes(RUNNING_PROMPT)) {
        const command =
          process.platform === 'win32'
            ? `while ($true) { Add-Content -LiteralPath './${HEARTBEAT}' -Value 'x'; Start-Sleep -Milliseconds 200 }`
            : `while :; do printf x >> './${HEARTBEAT}'; sleep 0.2; done`
        const tool = selectShellTool(body, workspacePath, command)
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([responseCreated(id), ...selectedToolCall(RUNNING_CALL, tool), responseCompleted(id)])
        )
        return true
      }
      const commandFinished = requestContainsToolOutputForCall(body, CALL)
      if (!commandFinished && !latestModelInputText(body).includes(PROMPT)) return false
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      if (commandFinished) {
        hold(response)
        response.write(sse([responseCreated(id)]))
      } else {
        const command =
          process.platform === 'win32'
            ? `while (-not (Test-Path -LiteralPath './${RELEASE}')) { Start-Sleep -Milliseconds 50 }; Write-Output '${OUTPUT}'`
            : `while [ ! -f './${RELEASE}' ]; do sleep 0.05; done; printf '%s' '${OUTPUT}'`
        const tool = selectShellTool(body, workspacePath, command)
        response.end(
          sse([responseCreated(id), ...selectedToolCall(CALL, tool), responseCompleted(id)])
        )
      }
      return true
    },
    async verify(control) {
      const gates = runtimeTransportGates(control)
      const release = join(workspacePath, RELEASE)
      await rm(release, { force: true })
      try {
        await openNewChatWithE2EModel(control, uiTimeoutMs)
        await control.command('fill', COMPOSER_SELECTOR, { value: PROMPT })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
        )
        const address = await waitForValue(
          async () => {
            const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
            return debug.workbench.currentRuntimeTask
          },
          value => Boolean(value?.taskId),
          'The command regression task did not open',
          10_000
        )
        const matches = block => block.toolInput?.command?.includes(OUTPUT)
        const read = async () => {
          const messages = JSON.parse(
            await control.command('getRuntimeConversationMessages', 'body', {
              value: JSON.stringify(address),
            })
          )
          const message = messages.find(message => message.blocks?.some(matches))
          return {
            turnId: message?.turnId,
            status: message?.runtimeStatus,
            block: message?.blocks.find(matches),
          }
        }
        const running = await waitForValue(
          read,
          value => value.block?.renderPayload?.status === 'inProgress',
          'The command did not appear running before its release file was written',
          10_000
        )
        await gates.arm({
          id: COMPLETION_GATE,
          kind: 'event',
          name: 'response.block.updated',
          where: [
            { path: 'payload.taskId', equals: address.taskId },
            { path: 'payload.data.block_id', equals: running.block.id },
            { path: 'payload.data.updates.status', equals: 'done' },
          ],
        })
        await gates.arm({
          id: TRANSCRIPT_GATE,
          kind: 'response',
          name: 'runtime.tasks.transcript',
          where: [{ path: 'params.taskId', equals: address.taskId }],
          holdFollowing: true,
        })
        // History can already contain the result while its live event is held.
        await writeFile(release, '')
        const completion = await gates.wait(COMPLETION_GATE)
        assert.equal(completion.value.payload.subtaskId, running.turnId)
        assert.equal(completion.value.payload.data.updates.render_payload.exitCode, 0)
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`
        )
        await waitForValue(
          read,
          value =>
            value.status === 'cancelled' && value.block?.renderPayload?.status === 'inProgress',
          'The stopped turn did not retain the command while its result was held',
          10_000
        )
        await gates.release(COMPLETION_GATE)
        await waitForValue(
          read,
          value =>
            value.status === 'cancelled' &&
            value.block?.status === 'done' &&
            value.block.renderPayload?.status === 'completed',
          'The real command result did not close the running tool in the stopped conversation',
          10_000
        )
      } finally {
        await gates.save(resultDir, 'streaming-command-cancellation-transport.json', [
          COMPLETION_GATE,
          TRANSCRIPT_GATE,
        ])
        await gates.reset()
        await rm(release, { force: true })
      }
      await verifyStopEndsRunningCommand(control)
    },
  }

  async function verifyStopEndsRunningCommand(control) {
    const heartbeat = join(workspacePath, HEARTBEAT)
    const size = async () => (await stat(heartbeat).catch(() => null))?.size ?? 0
    await rm(heartbeat, { force: true })
    try {
      await openNewChatWithE2EModel(control, uiTimeoutMs)
      await control.command('fill', COMPOSER_SELECTOR, { value: RUNNING_PROMPT })
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
      )
      const address = await waitForValue(
        async () => {
          const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          return debug.workbench.currentRuntimeTask
        },
        value => Boolean(value?.taskId),
        'The running-command stop task did not open',
        10_000
      )
      await waitForValue(size, value => value > 0, 'The command did not start writing', uiTimeoutMs)
      // Windows enforces a 10s minimum yield, already the full UI step budget.
      // The next model request carries the tool result after that window.
      await withTimeout(
        runningCommandYielded.promise,
        MODEL_REQUEST_TIMEOUT_MS,
        'The model did not receive the running command result after its yield window'
      )
      const before = await size()
      await waitForValue(
        size,
        value => value > before,
        'The yielded command stopped writing before the turn was stopped',
        10_000
      )
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`
      )
      await waitForValue(
        async () => {
          const messages = JSON.parse(
            await control.command('getRuntimeConversationMessages', 'body', {
              value: JSON.stringify(address),
            })
          )
          return messages.find(message =>
            message.blocks?.some(block => block.toolInput?.command?.includes(HEARTBEAT))
          )?.runtimeStatus
        },
        status => status === 'cancelled',
        'The turn running the command was not stopped',
        10_000
      )
      // A cancelled turn does not yet mean its terminals are cleaned: wait,
      // within the stop's cleanup budget, until the process goes quiet.
      let last = await size()
      let quietSince = Date.now()
      await waitForValue(
        async () => {
          const now = await size()
          if (now !== last) {
            last = now
            quietSince = Date.now()
          }
          return Date.now() - quietSince
        },
        quietFor => quietFor >= 1_000,
        'The command kept running past the stop cleanup budget',
        CLEANUP_BUDGET_MS
      )
      const stopped = await size()
      await delay(HEARTBEAT_QUIET_MS)
      assert.equal(await size(), stopped, 'The command kept running after its turn was stopped')
    } finally {
      await rm(heartbeat, { force: true })
    }
  }
}
