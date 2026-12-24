import assert from 'node:assert/strict'
import { chmod, copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  handleModelMaintenanceRequest,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { createStandInDingTalkFixture } from './stand-in-dingtalk-fixture.mjs'
import { standInRoleFixture } from './stand-in-role-fixture.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

const PROVIDER = '@wegent/dsh-connection-dingtalk/dingtalk'
const ROLE_ID = 'remote-docker-dingtalk-verify'
const HANDBOOK_MESSAGE_ID = 'welcome-launch-handbook'
const HANDBOOK_QUESTION = '请问今天上线的验收窗口是几点？'
const HANDBOOK_REPLY = '根据《产品客服手册》v3 第 2 节，本次验收窗口是 18:00。'
const REPLY_RESULT = 'DOCKER_DINGTALK_REPLY_COMPLETE'

function dingTalkMessages(messages) {
  return JSON.stringify({
    success: true,
    result: {
      hasMore: false,
      nextCursor: '0',
      conversationMessagesList: [
        { openConversationId: 'scoped-group', singleChat: false, messages },
      ],
    },
  })
}

export function createRemoteDockerDingTalkCheck(options) {
  const { resultDir } = options
  const fixture = createStandInDingTalkFixture(options)
  const messagesPath = join(resultDir, 'docker-dingtalk-messages.json')
  const fixtureBinary = join(resultDir, 'docker-dws-fixture')
  let dockerEnvironment = {}
  let active = false
  let responseCount = 0

  return {
    get dockerEnvironment() {
      return dockerEnvironment
    },
    async prepareApp(context) {
      const env = {}
      await fixture.prepareApp({ codexHome: context.codexHome, appEnvironment: env })
      await copyFile(env.DWS_BINARY_PATH, fixtureBinary)
      await chmod(fixtureBinary, 0o755)
      await writeFile(messagesPath, dingTalkMessages([]))
      await chmod(messagesPath, 0o666)
      await chmod(env.WEWORK_E2E_DINGTALK_AUTH_STATE, 0o666)
      await chmod(env.WEWORK_E2E_DINGTALK_OPERATIONS, 0o666)
      for (const script of ['health.sh', 'login.sh']) {
        await chmod(
          join(resultDir, 'dingtalk-protocol-marketplace/dingtalk/scripts', script),
          0o755
        )
      }
      dockerEnvironment = {
        DWS_BINARY_PATH: fixtureBinary,
        WEWORK_E2E_DINGTALK_AUTH_STATE: env.WEWORK_E2E_DINGTALK_AUTH_STATE,
        WEWORK_E2E_DINGTALK_OPERATIONS: env.WEWORK_E2E_DINGTALK_OPERATIONS,
        WEWORK_E2E_DINGTALK_HANDBOOK_MESSAGES: messagesPath,
        WEWORK_E2E_DINGTALK_HANDBOOK_REPLY: '1',
      }
    },
    handleHttp(body, response) {
      if (!active) return false
      if (handleModelMaintenanceRequest(body, response)) return true
      const event = body.input
        ?.map(modelMessageText)
        .reverse()
        .find(text => text.startsWith('Handle only these newly received source events'))
      if (!event?.includes(HANDBOOK_MESSAGE_ID)) return false

      let events
      if (!requestContainsToolOutput(body, 'docker-dt-read_work')) {
        events = mcpToolRequestEvents(body, {
          toolName: 'read_work',
          directToolName: 'mcp__wework_stand_in__read_work',
          argumentsValue: {},
          searchCallId: 'docker-dt-read_work-search',
          toolCallId: 'docker-dt-read_work',
        }).events
      } else if (!requestContainsToolOutput(body, 'docker-dt-reply')) {
        const { messages } = JSON.parse(readMcpToolOutput(body, 'docker-dt-read_work'))
        const question = messages.find(message => message.id === HANDBOOK_MESSAGE_ID)
        assert.ok(question?.recordId, 'Docker DingTalk turn must receive the source record ID')
        events = mcpToolRequestEvents(body, {
          toolName: 'reply',
          directToolName: 'mcp__wework_stand_in__reply',
          argumentsValue: { messageId: question.recordId, text: HANDBOOK_REPLY },
          searchCallId: 'docker-dt-reply-search',
          toolCallId: 'docker-dt-reply',
        }).events
      } else {
        assert.ok(
          readMcpToolOutput(body, 'docker-dt-reply').includes('welcome-handbook-reply'),
          'Docker DingTalk reply tool must return the protocol reply receipt'
        )
        events = [assistantMessage(`【已处理】【无需接手】${REPLY_RESULT}`)]
      }

      responseCount += 1
      const id = `remote-docker-dingtalk-${responseCount}`
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify({ rpc, deviceId, selectedModel, userId, timeoutMs }) {
      await fixture.install(null, (_control, method, params) => rpc(method, params), {
        desktop: false,
      })
      await fixture.setAuthState('scoped-ready')

      const readiness = await rpc('runtime.connections.readiness', {
        providerId: PROVIDER,
        sources: [{ kind: 'group', id: 'scoped-group' }],
      })
      assert.equal(readiness.status, 'ready', 'Docker remote device DingTalk must report ready')
      assert.equal(readiness.identity?.profile, 'fixture-org:fixture-user')
      assert.equal(readiness.permissions?.read, 'verified')
      assert.equal(readiness.component?.version, '1.0.58')

      await rpc('runtime.stand_in.onboarding.complete', {
        userId,
        weeklyReview: false,
        language: 'zh-CN',
      })
      await rpc('runtime.stand_in.personal.lifecycle', { userId, operation: 'start' })
      const originalSettings = await rpc('runtime.stand_in.personal.get', { userId })
      const model = {
        runtime: 'codex',
        provider: selectedModel.provider,
        model_id: selectedModel.model_id,
      }
      const role = {
        ...standInRoleFixture(originalSettings.executionDeviceId || deviceId, ROLE_ID),
        name: 'Docker 钉钉验收助理',
        enabled: true,
        prompt: '按手册直接回复群消息。',
        model,
        connections: [
          {
            providerId: PROVIDER,
            id: 'scoped-group',
            name: 'Scoped Group',
            profile: 'fixture-org:fixture-user',
            kind: 'group',
            collectionKey: 'all-messages',
            policy: {
              automatic: true,
              askBeforeAct: false,
              immediate: true,
              sessionStrategy: 'reuse',
            },
          },
        ],
      }

      active = true
      try {
        await rpc('runtime.stand_in.personal.save', {
          userId,
          settings: {
            ...originalSettings,
            primary: {
              prompt: '',
              preferences: '',
              ...originalSettings.primary,
              enabled: true,
              model,
            },
            roles: [...originalSettings.roles.filter(entry => entry.id !== ROLE_ID), role],
          },
        })
        await writeFile(
          messagesPath,
          dingTalkMessages([
            {
              openMessageId: HANDBOOK_MESSAGE_ID,
              senderOpenDingTalkId: 'fixture-colleague',
              sender: '测试同事',
              content: HANDBOOK_QUESTION,
              createTime: new Date().toISOString(),
              sendType: 'user',
            },
          ])
        )
        await waitForValue(
          () => fixture.operations(),
          operations => operations.includes('send'),
          'Docker remote device must execute the DingTalk protocol reply',
          timeoutMs
        )
        const repliedWork = await waitForValue(
          async () => {
            const overview = await rpc('runtime.stand_in.work.list', { userId })
            return overview.items.find(item => item.roleId === ROLE_ID && item.task)
          },
          item => item?.task.runtimeHandle?.standInLastRun?.[3] === 'done',
          'Docker DingTalk reply must settle in the work report before removing the assistant',
          timeoutMs
        )
        await waitForValue(
          () => rpc('runtime.tasks.transcript', { taskId: repliedWork.taskId, limit: 20 }),
          transcript =>
            transcript.messages?.some(
              message => message.role === 'assistant' && message.content?.includes(REPLY_RESULT)
            ),
          'Docker remote device DingTalk reply turn must complete cleanly',
          timeoutMs
        )
      } finally {
        active = false
        await writeFile(messagesPath, dingTalkMessages([]))
        const currentSettings = await rpc('runtime.stand_in.personal.get', { userId })
        await rpc('runtime.stand_in.personal.save', {
          userId,
          settings: { ...originalSettings, version: currentSettings.version },
        })
      }
    },
  }
}
