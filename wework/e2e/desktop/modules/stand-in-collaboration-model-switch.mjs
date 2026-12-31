import assert from 'node:assert/strict'
import { inCollaborationSidebar, standInTab } from './collaboration-sidebar-navigation.mjs'
import { until } from './plugin-regression-fixture.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
  responseFailed,
} from './response-protocol.mjs'
import { MODEL_API_KEY } from './shared.mjs'
import { openStandInSettings } from './stand-in-profile-navigation.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

const BOARD_CONTENT = '[data-workspace-tab-content="fixed-board"]'
const TASK_CONTENT = '[data-workspace-tab-content="fixed-task"]'
const PRIMARY_PROFILE_PANEL = '[data-testid="stand-in-primary-profile"]'
const COLLAB_CHAT = `${BOARD_CONTENT} [data-testid="personal-home-general-chat"]`
const COLLAB_EDITOR = `${COLLAB_CHAT} [data-testid="chat-message-input"][contenteditable="true"]`
const COLLAB_SEND = `${COLLAB_CHAT} [data-testid="send-message-button"]`
const COLLAB_MODEL_TRIGGER = `${COLLAB_CHAT} [data-testid="model-selector-button"]`
const selector = id => `[data-testid=${JSON.stringify(id)}]`

async function savePrimaryModelThroughSettings(
  control,
  { openExplicitModelMenu, provider, modelId, uiTimeoutMs }
) {
  await openStandInSettings(control)
  await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-execution-toggle"]')
  await control.command('waitFor', PRIMARY_PROFILE_PANEL, { timeoutMs: uiTimeoutMs })
  await openExplicitModelMenu(
    control,
    `${PRIMARY_PROFILE_PANEL} [data-testid="model-selector-button"]`
  )
  const option = selector(`model-option-${JSON.stringify(['codex', provider, modelId])}`)
  await control.command('waitFor', option, { timeoutMs: uiTimeoutMs })
  await control.command('scrollIntoView', option)
  await control.command('clickWhenEnabled', option)
  await control.command('press', 'body', { key: 'Escape' })
  await control.command('waitFor', '[data-testid="model-selector-menu"]', {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
  await control.command('waitFor', PRIMARY_PROFILE_PANEL, {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })
}

function latestUserText(body) {
  const latestUser = (body.input ?? []).filter(item => item.role === 'user').at(-1)
  return JSON.stringify(latestUser?.content ?? '')
}

async function openCollaborationAssistantChat(control, uiTimeoutMs) {
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]')
  await control.command('waitFor', `${BOARD_CONTENT}[aria-hidden="false"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command(
    'clickWhenEnabled',
    inCollaborationSidebar('[data-testid="collaboration-primary-home"]', BOARD_CONTENT)
  )
  await control.command('waitFor', `${BOARD_CONTENT} [data-testid="personal-home"]`, {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', standInTab)
  await control.command('waitFor', COLLAB_EDITOR, { timeoutMs: uiTimeoutMs })
}

/**
 * End-to-end regression for reopening an existing collaboration conversation
 * whose saved model left the catalog, switching to an available public cloud
 * model in-place, and receiving a real reply in the original conversation.
 */
export function createCollaborationUnavailableModelSwitchRegression({
  marker,
  subscription,
  openExplicitModelMenu,
  officialModel = 'gpt-6.1-sol',
  cloudModel = 'catalog-kimi-public',
  cloudUpstream = 'kimi-k3',
  cloudLabel = '公网:Kimi-K3',
}) {
  const initPrompt = `${marker}_COLLAB_INIT`
  const initReply = `${marker}_COLLAB_INIT_DONE`
  const failPrompt = `${marker}_COLLAB_FAIL`
  const failReason = `${marker}_COLLAB_FAILED`
  const cloudPrompt = `${marker}_COLLAB_CLOUD_FOLLOWUP`
  const cloudReply = `${marker}_COLLAB_CLOUD_DONE`

  let officialInitCalls = 0
  let officialFailCalls = 0
  let cloudFollowupCalls = 0

  function respondSse(response, id, events) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.end(createSse([responseCreated(id), ...events]))
  }

  return {
    handleHttp(request, response, url, body) {
      const latestText = latestUserText(body)
      if (latestText.includes(cloudPrompt)) {
        assert.equal(
          subscription.acceptsModelRequest(request, url, body),
          false,
          'Switched collaboration follow-up must not fall back to the unavailable official provider'
        )
        assert.equal(request.headers.authorization, `Bearer ${MODEL_API_KEY}`)
        assert.equal(
          body.model,
          cloudUpstream,
          'Switched collaboration follow-up must reach the selected public cloud model'
        )
        cloudFollowupCalls += 1
        const id = `collab-cloud-switch-${cloudFollowupCalls}`
        respondSse(response, id, [assistantMessage(cloudReply), responseCompleted(id)])
        return true
      }
      if (latestText.includes(failPrompt)) {
        assert.equal(
          subscription.acceptsModelRequest(request, url, body),
          true,
          'Setup failed turn must target the initial official provider'
        )
        assert.equal(body.model, officialModel)
        officialFailCalls += 1
        const id = `collab-official-fail-${officialFailCalls}`
        respondSse(response, id, [responseFailed(id, failReason)])
        return true
      }
      if (latestText.includes(initPrompt)) {
        assert.equal(
          subscription.acceptsModelRequest(request, url, body),
          true,
          'Initial collaboration turn must target the official provider'
        )
        assert.equal(body.model, officialModel)
        officialInitCalls += 1
        const id = `collab-official-init-${officialInitCalls}`
        respondSse(response, id, [assistantMessage(initReply), responseCompleted(id)])
        return true
      }
      return false
    },
    diagnostics() {
      return { officialInitCalls, officialFailCalls, cloudFollowupCalls }
    },
    async verify(
      control,
      { rpc, userId, setCatalogProvider, nativeProvider, uiTimeoutMs, modelResponseTimeoutMs }
    ) {
      const collabTaskId = `stand-in-chat-${userId}-primary-collaboration`
      await setCatalogProvider('openai', officialModel)
      await until(
        () => rpc('runtime.runner.catalog', {}),
        catalog =>
          catalog.models.some(
            model =>
              model.runtime === 'codex' &&
              model.provider === 'openai' &&
              model.model_id === officialModel
          ),
        'Official provider did not appear in the native catalog for collaboration setup',
        uiTimeoutMs
      )
      // Save through the real assistant settings UI so both the local Executor
      // and the cloud personal-assistant account definition persist the official
      // provider model before opening the collaboration chat.
      await savePrimaryModelThroughSettings(control, {
        openExplicitModelMenu,
        provider: 'openai',
        modelId: officialModel,
        uiTimeoutMs,
      })
      const saved = await rpc('runtime.stand_in.personal.get', { userId })
      assert.equal(saved.primary?.model?.provider, 'openai')
      assert.equal(saved.primary?.model?.model_id, officialModel)

      await openCollaborationAssistantChat(control, uiTimeoutMs)
      await control.command('fill', COLLAB_EDITOR, { value: initPrompt })
      await control.command('waitFor', COLLAB_SEND, { enabled: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', COLLAB_SEND)
      await control.command('waitFor', `${COLLAB_CHAT} [data-testid="message-assistant"]`, {
        text: initReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      const { task: initialTask } = await until(
        () => rpc('runtime.tasks.get', { taskId: collabTaskId }),
        result => {
          assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
          return result.task?.status === 'done' && result.task.running !== true
        },
        'Initial collaboration conversation turn did not settle',
        modelResponseTimeoutMs
      )
      assert.equal(officialInitCalls, 1)
      assert.equal(initialTask.runtimeHandle.modelSelection?.modelName, officialModel)
      assert.equal(initialTask.runtimeHandle.modelSelection?.modelType, 'runtime')
      assert.equal(
        initialTask.runtimeHandle.modelSelection?.options?.runnerModelProvider ??
          initialTask.runtimeHandle.modelSelection?.options?.codexProviderId,
        'openai'
      )

      await control.command('fill', COLLAB_EDITOR, { value: failPrompt })
      await control.command('waitFor', COLLAB_SEND, { enabled: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', COLLAB_SEND)
      await until(
        () => rpc('runtime.tasks.get', { taskId: collabTaskId }),
        result => result.task?.status === 'failed' && result.task.running !== true,
        'Setup failed collaboration turn did not settle',
        modelResponseTimeoutMs
      )
      assert.equal(officialFailCalls, 1)
      const switchModelAction = `${COLLAB_CHAT} [data-testid="assistant-error-switch-model-retry"]`
      await control.command('waitFor', switchModelAction, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })

      // Remove the saved official provider from the real Codex catalog so the
      // persisted collaboration conversation now points to an unavailable model.
      await setCatalogProvider(nativeProvider)
      await until(
        () => rpc('runtime.runner.catalog', {}),
        catalog =>
          !catalog.models.some(model => model.runtime === 'codex' && model.provider === 'openai'),
        'Official provider did not leave the native catalog',
        uiTimeoutMs
      )
      await reloadMainWindow(
        control,
        'Collaboration assistant view did not reload after saved model became unavailable'
      )

      await openCollaborationAssistantChat(control, uiTimeoutMs)
      await control.command('waitFor', `${COLLAB_CHAT} [data-testid="message-assistant"]`, {
        text: initReply,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', switchModelAction, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('fill', COLLAB_EDITOR, { value: cloudPrompt })
      await control.command('waitFor', `${COLLAB_SEND}:disabled`, { timeoutMs: uiTimeoutMs })

      // Bind the board tab's workbench currentRuntimeTask to this collaboration
      // conversation through the real switch-model navigation flow, then return
      // to the collaboration chat and switch to an available public model.
      await control.command('clickWhenEnabled', switchModelAction)
      await control.command('waitFor', `${TASK_CONTENT}[aria-hidden="false"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', `${TASK_CONTENT} [data-testid="message-assistant"]`, {
        text: initReply,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('waitFor', `${BOARD_CONTENT}[aria-hidden="false"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', COLLAB_MODEL_TRIGGER, {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })

      await openExplicitModelMenu(control, COLLAB_MODEL_TRIGGER)
      const cloudOption = selector(`model-option-${cloudModel}`)
      await control.command('waitFor', cloudOption, { timeoutMs: uiTimeoutMs })
      await control.command('scrollIntoView', cloudOption)
      await control.command('clickWhenEnabled', cloudOption)
      const confirmSwitch = '[data-testid="model-switch-warning-confirm-button"]'
      const simpleSelectedName =
        '[data-testid="model-selector-menu"] [data-testid="model-simple-name"]'
      await until(
        async () => {
          if (Number(await control.command('getElementCount', confirmSwitch, { visible: true }))) {
            await control.command('clickWhenEnabled', confirmSwitch)
            await control.command('waitFor', '[data-testid="model-switch-warning-dialog"]', {
              visible: false,
              timeoutMs: uiTimeoutMs,
            })
            return true
          }
          if (
            Number(await control.command('getElementCount', simpleSelectedName, { visible: true }))
          ) {
            const selectedName = await control.command('getText', simpleSelectedName)
            if (selectedName.includes(cloudLabel)) return true
          }
          const triggerText = await control.command('getText', COLLAB_MODEL_TRIGGER)
          return triggerText.includes(cloudLabel)
        },
        switched => switched,
        'Switching the collaboration conversation to the public cloud model did not complete',
        uiTimeoutMs
      )
      if (
        Number(
          await control.command('getElementCount', '[data-testid="model-selector-menu"]', {
            visible: true,
          })
        ) > 0
      ) {
        await control.command('press', 'body', { key: 'Escape' })
        await control.command('waitFor', '[data-testid="model-selector-menu"]', {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
      }
      await control.command('waitFor', COLLAB_MODEL_TRIGGER, {
        text: cloudLabel,
        timeoutMs: uiTimeoutMs,
      })

      await control.command('fill', COLLAB_EDITOR, { value: cloudPrompt })
      await control.command('waitFor', COLLAB_SEND, { enabled: true, timeoutMs: uiTimeoutMs })
      await control.command('clickWhenEnabled', COLLAB_SEND)
      await control.command('waitFor', `${COLLAB_CHAT} [data-testid="message-assistant"]`, {
        text: cloudReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      const { task: continuedTask } = await until(
        () => rpc('runtime.tasks.get', { taskId: collabTaskId }),
        result => {
          assert.notEqual(result.task?.status, 'failed', JSON.stringify(result))
          return result.task?.status === 'done' && result.task.running !== true
        },
        'Switched collaboration follow-up did not settle in the original conversation',
        modelResponseTimeoutMs
      )
      assert.equal(cloudFollowupCalls, 1)
      assert.equal(officialInitCalls, 1)
      assert.equal(officialFailCalls, 1)
      const chatText = await control.command('getText', COLLAB_CHAT)
      assert.equal(
        chatText.includes('请选择 Wework 模型'),
        false,
        'Switching to an available public model must not trigger the unavailable-model send guard'
      )
      assert.equal(continuedTask.taskId, collabTaskId)
      assert.equal(continuedTask.runtimeHandle.modelSelection?.modelName, cloudModel)
      assert.equal(continuedTask.runtimeHandle.modelSelection?.modelType, 'public')
      const transcript = await rpc('runtime.tasks.transcript', {
        taskId: collabTaskId,
        limit: 100,
        includeFullContent: true,
      })
      const serialized = JSON.stringify(transcript)
      assert.ok(serialized.includes(initReply), 'Original conversation history must remain intact')
      assert.ok(
        serialized.includes(cloudReply),
        'Public cloud reply must persist in the original collaboration conversation'
      )

      // Return to the task tab so subsequent scenarios in the shared checkpoint
      // reload onto the main workbench sidebar (personal-stand-in-button).
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-task"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', `${TASK_CONTENT}[aria-hidden="false"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="personal-stand-in-button"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
    },
  }
}
