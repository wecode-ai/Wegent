import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  mcpToolRequestEvents,
  requestContainsToolOutput,
} from './response-protocol.mjs'
import { CLOUD_PUBLIC_MODEL_NAME, CLOUD_PUBLIC_MODEL_OPTIONS, MODEL_API_KEY } from './shared.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { createModelResultRetryStory } from './stand-in-model-result-retry.mjs'
import { storyUntil } from './stand-in-source-story-evidence.mjs'
import { withTimeout } from './wait.mjs'

const WORKER_ROLE_ID = 'legacy-cloud-desktop-worker'
const WORKER_NAME = '旧会话云端核验'
const TEAM_NAME = '旧会话云端回传验收'
const REQUEST_TEXT = '请交给旧会话云端核验，核对旧父会话的云端发布编号。'
const CALL_ID = 'legacy-cloud-parent-result-delegate'
const WORKER_BRIEF = '核对旧父会话的云端发布编号并回报。'
const QUEUED_REPLY = '已委派旧会话云端核验任务。'
const WORKER_RESULT = '旧会话云端核验编号为 L-804。'
const FINAL_REPLY = '旧父会话已通过云端网关认证并收到编号 L-804。'
const UPSTREAM_CLOUD_MODEL = 'desktop-e2e-public-upstream-model'
const DEAD_PROXY_URL = 'http://127.0.0.1:1'

function assertCloudGatewayRequest(request, body, phase) {
  assert.equal(
    body.model,
    UPSTREAM_CLOUD_MODEL,
    `${phase} must reach the upstream model through the backend cloud gateway`
  )
  assert.equal(
    request.headers.authorization,
    `Bearer ${MODEL_API_KEY}`,
    `${phase} must authenticate through the backend gateway before reaching upstream`
  )
  assert.equal(
    request.headers['wecode-executor'],
    'codex',
    `${phase} must forward restored cloud gateway executor header`
  )
  assert.equal(
    request.headers['wecode-source'],
    'wegent-local',
    `${phase} must forward restored cloud gateway source header`
  )
}

export function createLegacyCloudResultStory() {
  let childTaskId
  const retry = createModelResultRetryStory()
  let workerRuns = 0
  let resultGatewayCalls = 0
  const workerStarted = Promise.withResolvers()
  const releaseWorker = Promise.withResolvers()

  return {
    release: () => releaseWorker.resolve(),

    async handleModel(request, body, latest) {
      const report = retry.model(latest)
      if (report) return report
      if (
        latest.includes('A specialist task on another device has finished.') &&
        latest.includes(WORKER_RESULT)
      ) {
        assert.ok(
          childTaskId && latest.includes(childTaskId),
          'The restored parent result turn must identify the delegated child task'
        )
        assertCloudGatewayRequest(request, body, 'Legacy parent result delivery')
        resultGatewayCalls += 1
        return [assistantMessage(FINAL_REPLY)]
      }
      if (latest.includes(WORKER_BRIEF)) {
        workerRuns += 1
        workerStarted.resolve()
        await releaseWorker.promise
        return [assistantMessage(WORKER_RESULT)]
      }
      if (!latest.includes(REQUEST_TEXT)) return null
      assertCloudGatewayRequest(request, body, 'Initial parent cloud turn')
      if (requestContainsToolOutput(body, CALL_ID)) {
        const receipt = JSON.parse(readMcpToolOutput(body, CALL_ID))
        assert.equal(receipt.accepted, true, JSON.stringify(receipt))
        assert.ok(receipt.taskId, 'Cross-device delegation must return a child taskId')
        childTaskId = receipt.taskId
        return [assistantMessage(QUEUED_REPLY)]
      }
      return mcpToolRequestEvents(body, {
        toolName: 'delegate_role_task',
        directToolName: 'mcp__wework_stand_in__delegate_role_task',
        argumentsValue: {
          roleId: WORKER_ROLE_ID,
          requestId: CALL_ID,
          title: WORKER_NAME,
          message: WORKER_BRIEF,
        },
        toolCallId: CALL_ID,
        searchCallId: `${CALL_ID}-search`,
      }).events
    },

    async verify({ cloud, localRpc, remote, localDevice, userId, resultDir, timeoutMs }) {
      try {
        const localIdentity = await localRpc('runtime.stand_in.device_identity', {})
        assert.ok(localIdentity.backendDeviceId)
        const localSettings = await localRpc('runtime.stand_in.personal.get', { userId })
        const localCatalog = await localRpc('runtime.runner.catalog', {})
        const selected = localCatalog.models.find(row => row.runtime === 'codex' && row.is_default)
        assert.ok(selected, 'Expected configured Codex model on local device')
        const localModel = {
          runtime: 'codex',
          provider: selected.provider,
          model_id: selected.model_id,
        }
        await localRpc('runtime.stand_in.personal.save', {
          userId,
          settings: {
            ...localSettings,
            roles: [
              ...localSettings.roles.filter(role => role.id !== WORKER_ROLE_ID),
              {
                ...standInRoleFixture(localDevice, WORKER_ROLE_ID),
                name: WORKER_NAME,
                enabled: true,
                model: localModel,
              },
            ],
          },
        })

        const cloudSettings = await remote('runtime.stand_in.personal.get', { userId })
        const team = {
          id: randomUUID(),
          name: TEAM_NAME,
          leadId: '@primary',
          members: { '@primary': '', [WORKER_ROLE_ID]: WORKER_NAME },
          memberRoutes: {
            [WORKER_ROLE_ID]: {
              executionDeviceId: localIdentity.backendDeviceId,
              name: WORKER_NAME,
            },
          },
        }
        await remote('runtime.stand_in.personal.save', {
          userId,
          settings: {
            ...cloudSettings,
            primary: {
              prompt: '',
              preferences: '',
              ...cloudSettings.primary,
              enabled: true,
            },
            teams: [...(cloudSettings.teams ?? []), team],
          },
        })

        const parentTaskId = `stand-in-team-chat-${userId}-${team.id}-@primary`
        await remote('runtime.stand_in.conversation', {
          userId,
          message: REQUEST_TEXT,
          options: {
            conversationScope: `team:${team.id}`,
            modelId: CLOUD_PUBLIC_MODEL_NAME,
            modelType: 'public',
            modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
          },
        })

        await withTimeout(
          workerStarted.promise,
          timeoutMs,
          'The delegated local worker did not start before legacy parent mutation'
        )
        const initialParent = await storyUntil(
          () => remote('runtime.tasks.get', { taskId: parentTaskId }),
          ({ task }) =>
            task?.status === 'done' &&
            Boolean(task.threadId) &&
            Boolean(task.runtimeHandle?.lastTurnId),
          timeoutMs,
          'The cloud parent conversation did not finish Turn 1 before restart'
        )
        assert.ok(childTaskId, 'Turn 1 must record the delegated child taskId')

        const indexPath = join(dirname(cloud.remoteCodexHome), 'runtime-work', 'index.json')
        await cloud.restartCloudExecutor({
          async beforeSpawn() {
            const index = JSON.parse(await readFile(indexPath, 'utf8'))
            const persisted = index.tasks?.[parentTaskId]
            assert.ok(persisted, `Persisted parent task ${parentTaskId} missing in ${indexPath}`)
            assert.equal(
              persisted.runtime_handle?.modelSelection?.modelName,
              CLOUD_PUBLIC_MODEL_NAME,
              'Parent runtime_handle must retain modelSelection for legacy inheritance'
            )
            const executionRequest = persisted.runtime_handle?.executionRequest
            assert.ok(
              executionRequest?.model_config,
              'Parent must persist executionRequest.model_config'
            )
            assert.equal(executionRequest.model_config.wework_model_kind, 'cloud')
            assert.equal(executionRequest.model_config.api_key, undefined)
            assert.equal(executionRequest.model_config.default_headers, undefined)
            // Simulate a legacy persisted parent missing executionRequest.modelSelection
            // and carrying a saved transport proxy that must be stripped before restoring
            // the verified cloud gateway bearer token.
            delete executionRequest.modelSelection
            delete executionRequest.model_selection
            executionRequest.model_config.proxy = { url: DEAD_PROXY_URL }
            executionRequest.model_config.proxy_url = DEAD_PROXY_URL
            executionRequest.model_config.runtime_config = {
              ...(executionRequest.model_config.runtime_config ?? {}),
              codex: {
                ...(executionRequest.model_config.runtime_config?.codex ?? {}),
                use_proxy: true,
                proxy_configured: true,
              },
            }
            await writeFile(indexPath, `${JSON.stringify(index)}\n`, 'utf8')
          },
        })

        const apiLogPath = cloud.backendApiLogPath
        const apiLogOffset = (await readFile(apiLogPath, 'utf8').catch(() => '')).length
        releaseWorker.resolve()

        await storyUntil(
          () => remote('runtime.tasks.transcript', { taskId: parentTaskId, refresh: true }),
          transcript =>
            transcript.messages?.some(
              row =>
                row.role === 'assistant' &&
                row.status === 'done' &&
                row.content.includes(FINAL_REPLY)
            ),
          timeoutMs,
          'The legacy cloud parent conversation did not receive the cross-device role result'
        )
        const { items: branches } = await storyUntil(
          () => remote('runtime.stand_in.role_task.branches', { userId, taskId: parentTaskId }),
          ({ items }) =>
            items.some(branch => branch.taskId === childTaskId && branch.status === 'done'),
          timeoutMs,
          'The delegated child branch did not settle as done after result delivery'
        )
        const gatewayLines = await storyUntil(
          async () =>
            (await readFile(apiLogPath, 'utf8'))
              .slice(apiLogOffset)
              .split('\n')
              .filter(line =>
                line.includes('[API] POST /api/runtime-work/llm-responses-proxy/responses ')
              ),
          lines => lines.some(line => / 200(?:\s|$)/.test(line)),
          timeoutMs,
          'Backend gateway did not record an authenticated 200 response for the restored parent turn'
        )
        assert.equal(
          gatewayLines.filter(line => / 40[13](?:\s|$)/.test(line)).length,
          0,
          `Backend gateway rejected the restored parent turn:\n${gatewayLines.join('\n')}`
        )
        assert.equal(workerRuns, 1)
        assert.equal(resultGatewayCalls, 1)

        const settledBranch = branches.find(branch => branch.taskId === childTaskId)
        await writeFile(
          join(resultDir, 'stand-in-legacy-cloud-result-evidence.json'),
          JSON.stringify(
            {
              parentTaskId,
              childTaskId,
              initialThreadId: initialParent.task.threadId,
              workerRuns,
              resultGatewayCalls,
              gateway200Count: gatewayLines.filter(line => / 200(?:\s|$)/.test(line)).length,
              branchStatus: settledBranch?.status,
            },
            null,
            2
          )
        )
        await retry.verify({ cloud, remote, parentTaskId, userId, timeoutMs })
      } finally {
        releaseWorker.resolve()
      }
    },
  }
}
