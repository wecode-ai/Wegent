import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readCloudProjectTask } from '../modules/cloud-attachment-flow.mjs'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { createCloudConfigModelService } from '../modules/cloud-config-model-service.mjs'
import { verifyCloudInterruptedTaskRecovery } from '../modules/cloud-interrupted-task-recovery.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { queueTeamRestart } from '../modules/queue-team-restart.mjs'
import { queueControlRestart } from '../modules/queued-control-restart.mjs'
import { CLOUD_DEVICE_ID, fetchJson } from '../modules/shared.mjs'

const MODEL = 'gpt-6.1-sol'
const RECOVERY_TIMEOUT_MS = 60_000

export function createDesktopScenario({ resultDir, workspacePath }) {
  const model = createCloudConfigModelService()
  let cloud

  return {
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    modelProviderId: 'openai',
    modelId: MODEL,
    prepareRemoteEnvironment({ modelServerUrl, ...options }) {
      return model.prepareApp({ ...options, control: { url: modelServerUrl }, target: 'cloud' })
    },
    setCloudEnvironment(environment) {
      cloud = environment
    },
    prepareApp: model.prepareApp,
    attachServer: model.attachServer,
    handleHttp: model.handleHttp,
    close: model.close,
    diagnostics: model.diagnostics,
    verify(control) {
      return withCloudRuntimeRequest(cloud, rpc =>
        verifyRestart(control, (method, params) => rpc(method, params, CLOUD_DEVICE_ID))
      )
    },
  }

  async function verifyRestart(control, request) {
    const headers = {
      Authorization: `Bearer ${cloud.authToken}`,
      'Content-Type': 'application/json',
    }
    const owner = await fetchJson(`${cloud.backendUrl}/api/users/me`, { headers })
    const { projectRowSelector } = await createCloudProjectFixture(
      control,
      workspacePath,
      MODEL,
      'GPT-6.1 Sol'
    )
    let controlEvidence
    let teamEvidence
    await verifyCloudInterruptedTaskRecovery({
      control,
      model,
      modelId: MODEL,
      userId: owner.id,
      project: {
        request,
        open: () =>
          control.command(
            'clickWhenEnabled',
            `${projectRowSelector} [data-testid="project-new-conversation-button"]`
          ),
        readTask: () => readCloudProjectTask(control, cloud, workspacePath),
      },
      async restart(shutdown) {
        if (shutdown === 'forced') {
          await cloud.restartCloudExecutor({ shutdown })
          return
        }
        const catalog = await request('runtime.runner.catalog', {})
        const modelSelection = catalog.models.find(
          model => model.runtime === 'codex' && model.is_default
        )
        assert.ok(
          modelSelection?.model_id && modelSelection.provider,
          'Cloud Control restart requires the native Codex model'
        )
        const fixture = await queueControlRestart({
          model,
          lane: 'cloud',
          rpc: request,
          timeoutMs: RECOVERY_TIMEOUT_MS,
          async start(prompt) {
            const created = await fetchJson(`${cloud.backendUrl}/api/runtime-work/create`, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                schemaVersion: 2,
                compileOnDevice: true,
                deviceId: CLOUD_DEVICE_ID,
                standaloneChatWorkspace: true,
                runtime: 'codex',
                modelId: modelSelection.model_id,
                modelType: 'runtime',
                modelSelection: {
                  modelName: modelSelection.model_id,
                  modelType: 'runtime',
                  options: { runnerModelProvider: modelSelection.provider },
                },
                message: prompt,
                title: prompt,
              }),
            })
            assert.equal(created.accepted, true, created.error)
            assert.equal(created.deviceId, CLOUD_DEVICE_ID)
            return {
              deviceId: created.deviceId,
              taskId: created.taskId,
              workspacePath: created.workspacePath,
            }
          },
        })
        const previousPid = cloud.remoteExecutor.pid
        const team = await queueTeamRestart({
          model,
          cloud,
          source: {
            rpc: (method, params) => requestExecutor(control, method, params, RECOVERY_TIMEOUT_MS),
            modelTarget: 'local',
          },
          target: { rpc: request, modelTarget: 'cloud' },
          userId: owner.id,
          timeoutMs: RECOVERY_TIMEOUT_MS,
        })
        try {
          await fixture.beforeRestart()
          await cloud.restartCloudExecutor({
            shutdown,
            beforeSpawn() {
              fixture.afterStop()
              team.afterStop()
            },
          })
          team.releaseAfterRestart()
          const restartedPid = cloud.remoteExecutor.pid
          assert.ok(restartedPid && restartedPid !== previousPid)
          controlEvidence = { ...(await fixture.verify()), previousPid, restartedPid }
          teamEvidence = { ...(await team.verify()), previousPid, restartedPid }
        } finally {
          await team.restore()
        }
      },
    })
    assert.ok(controlEvidence, 'Cloud Control did not use the graceful Executor restart')
    assert.ok(teamEvidence, 'Cloud Team did not use the graceful Executor restart')
    await writeFile(
      join(resultDir, 'stand-in-team-target-queue-evidence.json'),
      JSON.stringify(teamEvidence, null, 2)
    )
    await writeFile(
      join(resultDir, 'queued-control-restart-evidence.json'),
      JSON.stringify({ cloud: controlEvidence }, null, 2)
    )
  }
}
