import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { CLOUD_DEVICE_ID } from './shared.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'

export function createCloudDingTalkStory(options, remoteRpc, userId) {
  const { resultDir, uiTimeoutMs } = options
  const support = createWelcomeStory({
    ...options,
    workspacePath: join(resultDir, 'cloud-executor-home'),
    request: (_control, method, params) => remoteRpc(method, params),
    userId,
  })
  return {
    prepareRemoteExecutor: support.prepareApp,
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      await support.installDingTalk(control, { desktop: false })
      const catalog = await remoteRpc('runtime.runner.catalog', {})
      const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
      assert.ok(model, 'The cloud executor must provide a default model')
      await support.verifyDingTalk(control, model)
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
    },
  }
}
