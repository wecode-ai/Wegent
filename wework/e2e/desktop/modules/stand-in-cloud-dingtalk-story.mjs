import { join } from 'node:path'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { CLOUD_DEVICE_ID, CLOUD_MULTIMODAL_VISION_CASE } from './shared.mjs'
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
    prepareEnvironment: support.prepareApp,
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      await support.installDingTalk(control, { desktop: false })
      await support.verifyDingTalk(control, {
        name: CLOUD_MULTIMODAL_VISION_CASE.mainOptionId,
        modelId: CLOUD_MULTIMODAL_VISION_CASE.mainModelId,
      })
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
    },
  }
}
