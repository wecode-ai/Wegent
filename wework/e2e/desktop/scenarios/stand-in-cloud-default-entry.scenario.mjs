import { recipientDecision, verifyRecipientInference } from '../modules/assistant-a2a.mjs'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { modelApplicationContextText } from '../modules/application-context-model.mjs'
import { sendPrompt } from '../modules/conversation-navigation.mjs'
import { conversationReferenceReadEvents } from '../modules/conversation-reference-model.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  assistantMessage,
  createSse,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'
import {
  readPersistedRuntimeWorkTask,
  waitForCompletedRuntimeTaskThread,
} from '../modules/runtime-task-evidence.mjs'
import {
  fetchJson,
  selectE2EModel,
  DEFAULT_MODEL_ID,
  MODEL_PROVIDER_ID,
} from '../modules/shared.mjs'
import {
  configureAssistantModel,
  openStandInSettings,
  startTaskFromStandIn,
} from '../modules/stand-in-profile-navigation.mjs'
import {
  assertStandInAccountDevice,
  readStandInBinding,
} from '../modules/stand-in-instance-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import {
  createLocalRoleModelScope,
  localRoleReply,
  REMOTE_MODEL_OVERRIDES,
  REMOTE_TURN,
} from '../modules/stand-in-role-model-scope.mjs'
import {
  collectProtocolEvents,
  createDevtoolsClient,
} from '../../../scripts/ai-verify-devtools.mjs'

const legacyPrompt = 'Keep the local assistant instructions'
const conversationPrompt = 'VERIFY_LOCAL_EXECUTION_AFTER_ASSISTANT_MIGRATION'
const modelReply = 'LOCAL_EXECUTION_AFTER_ASSISTANT_MIGRATION_CONFIRMED'
const peerPrompt = 'VERIFY_ASSISTANT_SEND_FROM_OTHER_DESKTOP'
const peerReply = 'EXECUTED_ON_ASSISTANT_OWNER_DESKTOP'
const referenceSource = 'ASSISTANT_AT_REFERENCE_SOURCE'
const referenceEvidence = 'ASSISTANT_AT_HISTORY_EVIDENCE'
const referenceReadCall = 'read-assistant-reference'
const primaryTask = 'stand-in-chat-1-primary'
const assistantConversation = '[data-testid="stand-in-conversation"]'
const composer = assistantConversation + ' [data-testid="chat-message-input"]'

export function createDesktopScenario({
  executorHome,
  resultDir,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let cloud
  let localDeviceId
  const rpc = (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const readCloudAssistant = async () =>
    (
      await fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant`, {
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
    ).assistant
  return {
    requiresCloudEnvironment: true,
    remoteExecutorType: 'app',
    cloudModelCatalogOverrides: REMOTE_MODEL_OVERRIDES,
    verifiesStandInAccountMigration: true,
    verifiesStandInOnboarding: true,
    setCloudEnvironment(environment) {
      cloud = environment
    },
    async handleHttp(req, res, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      const input = JSON.stringify(body.input ?? [])
      const decision = recipientDecision(body, input)
      let events
      const roleReply = localRoleReply(body)
      if (roleReply) {
        events = [assistantMessage(roleReply)]
      } else if (decision) {
        const prompt = JSON.stringify(body)
        assert.ok(!prompt.includes(referenceEvidence) && !prompt.includes(legacyPrompt))
        events = [assistantMessage(JSON.stringify(decision))]
      } else if (requestContainsToolOutput(body, referenceReadCall)) {
        const historyRead = body.input.find(item =>
          requestContainsToolOutput({ input: [item] }, referenceReadCall)
        )
        assert.ok(
          JSON.stringify(historyRead).includes(referenceEvidence),
          'The explicit conversation read did not return the source history'
        )
        events = [assistantMessage(modelReply)]
      } else if (input.includes(conversationPrompt)) {
        const targets = modelApplicationContextText(body, 'selectedExecutionTargets')
        assert.deepEqual(JSON.parse(targets.trim().split('\n').at(-1)), [
          { kind: 'device', deviceId: localDeviceId },
        ])
        assert.ok(
          !modelApplicationContextText(body, 'referencedConversations').includes(referenceEvidence),
          'The reference context unexpectedly contained source history'
        )
        events = conversationReferenceReadEvents(body, referenceReadCall)
      } else if (input.includes(peerPrompt)) {
        // The assistant's context also quotes the earlier chat on that desktop.
        events = [assistantMessage(peerReply)]
      } else if (input.includes(REMOTE_TURN.prompt)) {
        events = [assistantMessage(REMOTE_TURN.reply)]
      } else if (input.includes(referenceSource)) {
        events = [assistantMessage(referenceEvidence)]
      } else {
        return false
      }
      const id = `assistant-entry-${crypto.randomUUID()}`
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      localDeviceId = deviceId
      const before = await readStandInBinding(control, uiTimeoutMs)
      assert.equal(before.status, 'unbound', 'The fixture should have no instance binding')
      assert.equal(
        await readCloudAssistant(),
        null,
        'The cloud account must start without an assistant'
      )
      const legacy = await rpc(control, 'runtime.stand_in.personal.get', { userId: 0 })
      await rpc(control, 'runtime.stand_in.personal.save', {
        userId: 0,
        settings: {
          ...legacy,
          primary: { enabled: true, prompt: legacyPrompt, preferences: '' },
        },
      })
      await rpc(control, 'runtime.stand_in.onboarding.complete', {
        userId: 1,
        weeklyReview: false,
        language: 'zh-CN',
      })

      await control.command('navigate', 'body', { value: '/stand-in' })
      const confirmMigration = '[data-testid="personal-assistant-account-migrate-confirm"]'
      await control.command('waitFor', confirmMigration, { timeoutMs: uiTimeoutMs })
      assert.equal(
        await readCloudAssistant(),
        null,
        'Opening My assistants must wait for migration confirmation'
      )
      assert.equal(
        await control.command('getElementCount', composer),
        '0',
        'Chat must wait for migration'
      )

      await control.command(
        'clickWhenEnabled',
        '[data-testid="personal-assistant-account-migrate-cancel"]',
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('waitFor', confirmMigration, { visible: false, timeoutMs: uiTimeoutMs })
      assert.equal(await readCloudAssistant(), null, 'Cancelling must leave cloud data untouched')
      assert.deepEqual(await readStandInBinding(control, uiTimeoutMs), before)
      assert.equal(await control.command('getElementCount', composer), '0')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="personal-assistant-account-initialize"]',
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('clickWhenEnabled', confirmMigration, { timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', composer, { timeoutMs: uiTimeoutMs })
      const assistant = await readCloudAssistant()
      const primary = assistant.definitions.find(definition => definition.roleId === '@primary')
      assert.equal(primary.team.spec.collaborationModel, 'solo')
      assert.equal(primary.team.spec.members.length, 1)
      assert.equal(assistant.defaultTeamRef.name, primary.team.metadata.name)
      assert.equal(
        primary.ghost.spec.systemPrompt,
        legacyPrompt,
        'Migration must import the local instructions'
      )
      assert.equal(
        primary.bot.spec.execution_policy.environment_id,
        deviceId,
        'The imported assistant must keep the local executor'
      )
      assert.deepEqual(
        await readStandInBinding(control, uiTimeoutMs),
        before,
        'Migration must leave the instance unbound'
      )
      assert.equal(
        await control.command('getElementCount', '[data-testid="stand-in-migration"]'),
        '0',
        'Importing the profile must not prompt for a second device migration'
      )

      const activeTask = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
      const taskComposer =
        activeTask + ' [data-testid="chat-message-input"][contenteditable="true"]'
      await startTaskFromStandIn(control, uiTimeoutMs)
      await control.command('waitFor', taskComposer, { visible: true, timeoutMs: uiTimeoutMs })
      await selectE2EModel(control, undefined, undefined, activeTask)
      await sendPrompt(control, taskComposer, referenceSource)
      await control.command('waitFor', activeTask + ' [data-testid="message-assistant"]', {
        text: referenceEvidence,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]', {
        timeoutMs: uiTimeoutMs,
      })
      await configureAssistantModel(control, {
        chat: assistantConversation,
        key: ['codex', MODEL_PROVIDER_ID, DEFAULT_MODEL_ID],
        timeoutMs: uiTimeoutMs,
      })
      await control.command('fill', composer, {
        value: `${conversationPrompt} @${referenceSource}`,
      })
      const referenceOption = '[data-testid^="conversation-reference-option-"]'
      await control.command('waitFor', referenceOption, { text: referenceSource, timeoutMs: 8000 })
      await control.command('clickWhenEnabled', referenceOption, { timeoutMs: 3000 })
      await control.command(
        'waitFor',
        assistantConversation + ' [data-testid^="conversation-chip-"]',
        { text: referenceSource, timeoutMs: 3000 }
      )
      await control.command('pasteText', composer, { value: ' @' })
      const deviceOption = `[data-testid="mention-execution-${deviceId}"]`
      await control.command('clickWhenEnabled', '[data-testid="mention-execution-devices"]', {
        timeoutMs: 3000,
      })
      await control.command('clickWhenEnabled', deviceOption, { timeoutMs: 8000 })
      await control.command('clickWhenEnabled', '[data-testid="mention-execution-use-device"]', {
        timeoutMs: 3000,
      })
      await control.command('waitFor', `${composer} [data-composer-reference-kind="device"]`, {
        visible: true,
        timeoutMs: 3000,
      })
      await control.command(
        'clickWhenEnabled',
        assistantConversation + ' [data-testid="send-message-button"]',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', assistantConversation, {
        text: modelReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      const threadOnB = await waitForCompletedRuntimeTaskThread(
        control,
        primaryTask,
        modelResponseTimeoutMs
      )
      const peer = (await cloud.devices()).find(
        item => item.app_device_id === cloud.remoteExecutorEnv.WEGENT_APP_IPC_DEVICE_ID
      )
      assert.ok(peer?.execution_target_id, 'Device A must register as a distinct desktop executor')
      const peerDevice = peer.execution_target_id
      assert.notEqual(peerDevice, deviceId)
      assert.equal(peer.runtime_features?.remoteTaskAccess?.enabled, true)
      // Saving the chat model advances the account revision. Move the configured profile.
      const configured = await readCloudAssistant()
      const primarySettings = configured.definitions.find(
        entry => entry.roleId === '@primary'
      ).settings
      assert.equal(primarySettings.model.model_id, DEFAULT_MODEL_ID)
      const entries = [
        {
          roleId: '@primary',
          name: primary.team.metadata.displayName,
          settings: primarySettings,
          prompt: legacyPrompt,
          executionDeviceId: peerDevice,
        },
        {
          roleId: 'reviewer',
          name: 'Review assistant',
          prompt: 'Review changes.',
          executionDeviceId: peerDevice,
        },
        {
          roleId: 'triage',
          name: 'Triage assistant',
          prompt: 'Triage new work.',
          executionDeviceId: deviceId,
        },
      ]
      const localRole = createLocalRoleModelScope({
        control,
        cloud,
        executorHome,
        role: entries.find(entry => entry.roleId === 'triage'),
        remoteDevice: peerDevice,
        uiTimeoutMs,
        modelResponseTimeoutMs,
        workbenchReadyTimeoutMs,
      })
      await localRole.prepare()
      await fetchJson(cloud.backendUrl + '/api/v1/personal-assistant', {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + cloud.authToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: configured.revision,
          desired: { definitions: entries },
        }),
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      await reloadMainWindow(control)
      await localRole.openAssistantsFromRemoteConversation()
      await control.command('waitFor', '[data-testid="stand-in-primary-open"]', {
        timeoutMs: uiTimeoutMs,
      })
      for (const role of entries.slice(1)) {
        await control.command(
          'waitFor',
          '[data-testid="stand-in-overview-role-' + role.roleId + '"]',
          {
            text: role.name,
            timeoutMs: uiTimeoutMs,
          }
        )
      }
      await localRole.chooseModelAndSend()
      const visibility = '[data-testid="stand-in-group-visibility"]'
      await control.command('clickWhenEnabled', '[data-testid="stand-in-overview-role-reviewer"]')
      await openStandInSettings(control)
      await control.command('waitFor', '[data-testid="stand-in-role-name"]')
      assert.equal(await control.command('getElementCount', visibility), '0')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-close"]')
      await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', { visible: false })
      await localRole.reopenAndSend()
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]', {
        timeoutMs: uiTimeoutMs,
      })
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', visibility + '[aria-checked="true"]')
      await control.command('waitFor', visibility + '[aria-checked="false"]:enabled')
      assert.equal((await readCloudAssistant()).groupVisibility, 'private')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-primary-execution-toggle"]',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', '[data-testid="personal-assistant-execution-device"]', {
        text: peer.name,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      const peerConversation = assistantConversation
      await control.command('waitFor', peerConversation, { timeoutMs: uiTimeoutMs })
      await control.command('fill', peerConversation + ' [data-testid="chat-message-input"]', {
        value: peerPrompt,
      })
      await control.command(
        'clickWhenEnabled',
        peerConversation + ' [data-testid="send-message-button"]',
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', peerConversation, {
        text: peerReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      const peerThread = () =>
        readPersistedRuntimeWorkTask(dirname(cloud.remoteCodexHome), primaryTask)?.thread_id
      const threadOnA = await until(
        peerThread,
        Boolean,
        'Device A did not persist a Codex thread for the message sent from device B',
        modelResponseTimeoutMs
      )
      assert.notEqual(threadOnA, threadOnB)
      assert.equal(
        await waitForCompletedRuntimeTaskThread(control, primaryTask, uiTimeoutMs),
        threadOnB
      )

      await cloud.restartCloudExecutor({
        beforeSpawn: () =>
          writeFile(
            join(dirname(cloud.remoteCodexHome), 'remote-task-access.json'),
            JSON.stringify({ enabled: false })
          ),
      })
      const deviceDeadline = performance.now() + uiTimeoutMs
      const deviceSignal = AbortSignal.timeout(uiTimeoutMs)
      await until(
        async () => {
          const catalog = await fetchJson(cloud.backendUrl + '/api/devices', {
            headers: { Authorization: 'Bearer ' + cloud.authToken },
            signal: deviceSignal,
          })
          return catalog.items?.find(item => item.execution_target_id === peerDevice)
        },
        item =>
          performance.now() < deviceDeadline &&
          item?.status === 'online' &&
          item.runtime_features?.remoteTaskAccess?.enabled === false,
        'Device A must finish registering with remote task access disabled',
        uiTimeoutMs
      )
      await reloadMainWindow(control)
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', '[data-testid="stand-in-project-catalog-retry"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="stand-in-route-error"]', {
        text: '目标电脑未允许远程访问',
        timeoutMs: uiTimeoutMs,
      })
      const devtools = await createDevtoolsClient(resultDir, uiTimeoutMs)
      const target = (await devtools({ action: 'targets' })).find(
        item => item.type === 'window' && new URL(item.url).pathname === '/wework/app/stand-in'
      )?.id
      assert.ok(target, 'The assistant renderer must be available to observe the retry')
      try {
        await devtools({ action: 'command', target, method: 'Network.enable' })
        const { cursor } = await collectProtocolEvents(devtools, target)
        await control.command(
          'clickWhenEnabled',
          '[data-testid="stand-in-project-catalog-retry"]',
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        await until(
          () => collectProtocolEvents(devtools, target, cursor),
          ({ events }) => {
            const requested = new Set()
            const responded = new Set()
            for (const { method, params } of events) {
              if (
                method === 'Network.requestWillBeSent' &&
                params.request.method === 'GET' &&
                new URL(params.request.url).pathname === '/api/v1/personal-assistant'
              ) {
                requested.add(params.requestId)
              } else if (
                method === 'Network.responseReceived' &&
                requested.has(params.requestId) &&
                params.response.status === 200
              ) {
                responded.add(params.requestId)
              } else if (method === 'Network.loadingFinished' && responded.has(params.requestId)) {
                return true
              }
            }
            return false
          },
          'Retry must complete a fresh cloud assistant read',
          uiTimeoutMs
        )
      } finally {
        await devtools({ action: 'detach', target })
      }
      await control.command('waitFor', '[data-testid="stand-in-route-error"]', {
        text: '目标电脑未允许远程访问',
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="stand-in-instance-recovery"]', {
        text: '已有对话和连接范围留在原设备',
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', visibility + '[aria-checked="false"]:enabled')
      assert.equal(
        (await readCloudAssistant()).definitions.find(role => role.roleId === '@primary').bot.spec
          .execution_policy.environment_id,
        peerDevice
      )
      assert.equal(
        await control.command('getElementCount', peerConversation),
        '0',
        'The inaccessible executor must not expose a conversation'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-open-device-management"]')
      const localChoice = '[data-testid="stand-in-instance-bind-1-' + deviceId + '"]'
      await control.command('clickWhenEnabled', localChoice, { timeoutMs: uiTimeoutMs })
      await assertStandInAccountDevice(1, deviceId, uiTimeoutMs, cloud)
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('waitFor', peerConversation, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('waitFor', peerConversation, {
        text: modelReply,
        timeoutMs: uiTimeoutMs,
      })
      const recovered = await readCloudAssistant()
      for (const role of entries.slice(1)) {
        assert.equal(
          recovered.definitions.find(definition => definition.roleId === role.roleId).bot.spec
            .execution_policy.environment_id,
          role.executionDeviceId,
          'Recovery changes only the primary assistant execution device'
        )
      }
      assert.deepEqual(await readStandInBinding(control, uiTimeoutMs), before)
      assert.equal(
        await waitForCompletedRuntimeTaskThread(control, primaryTask, uiTimeoutMs),
        threadOnB,
        'Device B must retain its original conversation after recovery'
      )
      assert.equal(peerThread(), threadOnA, 'Device A must retain its original conversation')
      assert.equal(recovered.groupVisibility, 'private')
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', visibility + '[aria-checked="false"]')
      await control.command('waitFor', visibility + '[aria-checked="true"]:enabled')
      assert.equal((await readCloudAssistant()).groupVisibility, 'owners')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-profile-close"]')
      await verifyRecipientInference(control, cloud, uiTimeoutMs)
      assert.equal(
        await waitForCompletedRuntimeTaskThread(control, primaryTask, uiTimeoutMs),
        threadOnB
      )
    },
  }
}
