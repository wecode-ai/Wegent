import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDesktopScenario as createWelcomeStory } from '../scenarios/stand-in-welcome.scenario.mjs'
import { CLOUD_DEVICE_ID, CLOUD_MULTIMODAL_VISION_CASE } from './shared.mjs'
import {
  assertStandInAccountDevice,
  chooseStandInExecutionDevice,
} from './stand-in-instance-flows.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'

const DINGTALK_PROVIDER_ID = '@wegent/dsh-connection-dingtalk/dingtalk'
const testId = id => `[data-testid=${JSON.stringify(id)}]`

export function createCloudDingTalkStory(options, remoteRpc, userId) {
  const { resultDir, uiTimeoutMs, workbenchReadyTimeoutMs } = options
  const support = createWelcomeStory({
    ...options,
    workspacePath: join(resultDir, 'cloud-executor-home'),
    request: (_control, method, params) => remoteRpc(method, params),
    userId,
  })
  return {
    prepareEnvironment: support.prepareEnvironment ?? support.prepareApp,
    handleHttp: (req, res, url) => support.handlingDingTalk && support.handleHttp(req, res, url),
    async verify(control, firstUseDevice, cloud) {
      const select = device =>
        chooseStandInExecutionDevice(control, device, uiTimeoutMs, () =>
          assertStandInAccountDevice(userId, device, uiTimeoutMs, cloud)
        )
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(CLOUD_DEVICE_ID)
      await support.installDingTalk(control, { desktop: false })
      const readiness = await remoteRpc('runtime.connections.readiness', {
        providerId: DINGTALK_PROVIDER_ID,
        sources: [{ kind: 'group', id: 'scoped-group' }],
      })
      assert.equal(readiness.status, 'ready', 'Process remote device DingTalk must report ready')
      assert.equal(readiness.identity?.profile, 'fixture-org:fixture-user')
      assert.equal(readiness.permissions?.read, 'verified')
      assert.ok(
        typeof readiness.component?.version === 'string' && readiness.component.version.length > 0,
        'Process remote device DingTalk readiness must include a valid DWS component version'
      )
      await support.verifyDingTalk(control, {
        name: CLOUD_MULTIMODAL_VISION_CASE.mainOptionId,
        modelId: CLOUD_MULTIMODAL_VISION_CASE.mainModelId,
      })
      // Verify cross-device inline login preparation failure recovery and remote sync to ready.
      const gates = runtimeTransportGates(control)
      try {
        await support.publishDingTalk(cloud)
        await support.setDingTalkAuthState('expired')
        await control.command('clickWhenEnabled', testId('stand-in-primary-open'))
        await openStandInSettings(control)
        await control.command('clickWhenEnabled', testId('stand-in-primary-connections-open'))
        await control.command('clickWhenEnabled', testId('stand-in-add-dingtalk-connection'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-dingtalk-authorization'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-dingtalk-connect'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await gates.arm({
          id: 'remote-auth-local-catalog-failure',
          kind: 'request',
          name: 'runtime.connections.catalog',
          where: [
            { path: 'params.providerId', equals: DINGTALK_PROVIDER_ID },
            { path: 'params.catalogSource', equals: 'device' },
            { path: 'params.checkAccounts', equals: false },
          ],
          rejectRequest: 'Simulated local catalog failure',
        })
        await control.command('clickWhenEnabled', testId('stand-in-dingtalk-connect'))
        await control.command('waitFor', testId('stand-in-dingtalk-prepare-error'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', testId('stand-in-dingtalk-prepare-retry'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await control.command('getElementCount', testId('local-connector-auth-dialog')),
          '0',
          'Local catalog preparation failure must not open the login dialog'
        )
        await gates.reset()
        await control.command('clickWhenEnabled', testId('stand-in-dingtalk-prepare-retry'))
        await control.command('waitFor', testId('stand-in-dingtalk-add-scope'), {
          visible: true,
          timeoutMs: workbenchReadyTimeoutMs,
        })
        assert.ok(
          (await support.dingTalkOperations()).includes('login'),
          'Cross-device inline login must execute local connector login and sync remote readiness'
        )
        await control.command('clickWhenEnabled', testId('stand-in-primary-profile-close'))
      } finally {
        await gates.reset()
        await support.setDingTalkAuthState('scoped-ready')
      }
      if (firstUseDevice !== CLOUD_DEVICE_ID) await select(firstUseDevice)
    },
  }
}
