import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { CLOUD_DEVICE_ID, CLOUD_MODEL_CASES } from './shared.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'

export function createCloudDingTalkStory(options, remoteRpc, userId) {
  const { resultDir, uiTimeoutMs } = options
  const companyModel = CLOUD_MODEL_CASES.find(row => row.protocol === 'responses')
  const support = createWelcomeStory({
    ...options,
    workspacePath: join(resultDir, 'cloud-executor-home'),
    request: (_control, method, params) => remoteRpc(method, params),
    userId,
  })
  return {
    prepareEnvironment: support.prepareApp,
    async prepareCloud(cloud) {
      // The DingTalk tool replies in this fixture use the Responses protocol.
      await cloud.executeDatabase(
        "UPDATE kinds SET json = JSON_SET(json, '$.spec.modelConfig.modelPickerDefault', CAST('true' AS JSON)) WHERE kind = 'Model' AND namespace = 'default' AND user_id = 0 AND name = %s",
        [companyModel.optionIds[0]]
      )
    },
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      await support.installDingTalk(control, { desktop: false })
      assert.ok(companyModel, 'The cloud fixture must provide a company Responses model')
      await support.verifyDingTalk(control, {
        model_id: companyModel.modelId,
        cloud_model: { name: companyModel.optionIds[0] },
      })
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
    },
  }
}
