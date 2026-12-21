import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { accountCommandResult } from '../modules/account-auth-command.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { currentSavedAssistantInstructions } from '../modules/model-tool-output.mjs'
import {
  assistantMessage,
  createSse,
  handleModelMaintenanceRequest,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  modelMessageText,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectShellToolCommand,
  selectedToolCall,
} from '../modules/response-protocol.mjs'
import { shellCommandPollResponse } from '../modules/shell-command-response.mjs'
import { createStandInDingTalkFixture } from '../modules/stand-in-dingtalk-fixture.mjs'
import { openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import { createWelcomeMaterialStories } from '../modules/stand-in-welcome-materials.mjs'
import { createMeetingUserStory } from '../modules/stand-in-meeting-user-story.mjs'
import { STORY_CHAT, STORY_USER, storyUntil } from '../modules/stand-in-source-story-evidence.mjs'
import { CLOUD_MODEL_CASES } from '../modules/shared.mjs'

const { examples, manage_example_prompt: manageExample } = JSON.parse(
  readFileSync(new URL('../../../src/i18n/locales/zh-CN/common.json', import.meta.url), 'utf8')
).standIn.welcome
const providerId = '@wegent/dsh-connection-dingtalk/dingtalk'
const byId = id => `[data-testid="${id}"]`
const home = byId('stand-in-welcome')
const composerTemplates = `${STORY_CHAT} ${byId('project-chat-composer-form')} ${byId('conversation-composer-starter')}`
const proposal = byId('stand-in-proposal')
const templates = byId('stand-in-chat-templates')
const closeTemplates = byId('stand-in-welcome-close')
const more = byId('stand-in-welcome-more')
const library = byId('stand-in-template-library')
const findBar = byId('conversation-find-bar')
const findInput = byId('conversation-find-input')
const findShortcut = process.platform === 'darwin' ? 'Meta+F' : 'Control+F'
const input = `${STORY_CHAT} ${byId('chat-message-input')}`
const send = `${STORY_CHAT} ${byId('send-message-button')}`
const roleId = 'welcome-dingtalk-support'
const supportName = '钉钉客服助理'
const supportSetupQuestion = '请告诉我用哪个工作钉钉账号、要接入的群、运行设备和客服手册路径。'
const addedRole = { id: 'welcome-release-notes', name: '发布说明校对助理' }
const addRequest = '请添加「发布说明校对助理」，只校对我在对话中发给它的发布说明。'
const launchResponsibilities =
  '读取获准的本地《产品客服手册》v3。手册明确覆盖的内容在原消息下直接回复并注明章节。没有依据、与新消息冲突、改期或客户承诺均先私下找我确认。'
const updatedResponsibilities = '待复测结论，以客服手册 v4 的答复规则处理。'
const handbookQuestion = '请问今天上线的验收窗口是几点？'
const handbookReply = '根据《产品客服手册》v3 第 2 节，本次验收窗口是 18:00。'
const handbookMessageId = 'welcome-launch-handbook'
const handbookResult = '已根据手册第 2 节在原消息下答复。'
const uncertainMessageId = 'welcome-launch-regression'
const handbookContent = '《产品客服手册》v3 第 2 节：本次验收窗口是 18:00。'
const followUp = '上线组有一项支付回调回归未通过，17:30 复测后需要确认发布窗口。'
const sourceMessage =
  '回归结果：支付回调还有一条用例未通过，等 17:30 复测。客户成功同事在等是否能承诺今晚发布。'
const updatedRule = '新规则 v2：被问到版本状态时，直接在原消息下回复「版本 v2.0 已就绪」。'
const updatedRuleMessageId = 'welcome-launch-rule-v2'
const updatedRuleQuestion = '现在版本状态怎么样？'
const updatedRuleReply = '版本 v2.0 已就绪。'
const updatedRuleResult = '已按新规则 v2 直接在原消息下回复版本状态。'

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

async function chooseExample(control, id) {
  if ((await control.command('getElementCount', home, { visible: true })) === '0')
    await control.command('clickWhenEnabled', templates)
  await control.command('waitFor', home, { visible: true })
  const featured = byId(`stand-in-welcome-example-${id}`)
  if ((await control.command('getElementCount', featured)) === '0') {
    await control.command('clickWhenEnabled', more)
    await control.command('clickWhenEnabled', byId(`stand-in-template-library-${id}`))
  } else {
    await control.command('clickWhenEnabled', featured)
  }
  await control.command('waitFor', input, { text: examples[id].prompt.split('\n')[0] })
  assert.equal(
    (await control.command('getText', input)).trim(),
    examples[id].prompt.replaceAll('\n', '')
  )
}

export function createDesktopScenario(options) {
  const { captureScreenshot, uiTimeoutMs, modelResponseTimeoutMs, workbenchReadyTimeoutMs } =
    options
  const fixture = createStandInDingTalkFixture(options)
  const messagesPath = join(options.resultDir, 'welcome-dingtalk-messages.json')
  const handbookPath = join(options.workspacePath, 'product-support-handbook.md')
  const rpc =
    options.request ??
    ((control, method, params) => requestExecutor(control, method, params, uiTimeoutMs))
  const load = control =>
    rpc(control, 'runtime.stand_in.personal.get', { userId: options.userId ?? STORY_USER })
  const materialStories = createWelcomeMaterialStories({ ...options, rpc }, examples)
  const meetingRequest = examples.meeting_prep.prompt
  const meeting = createMeetingUserStory({
    ...options,
    rpc,
    request: meetingRequest,
    async openRequest(control) {
      await control.command('clickWhenEnabled', templates)
      await control.command('waitFor', home)
      await captureScreenshot(control, '05-assistant-conversation-templates.png')
      await chooseExample(control, 'meeting_prep')
      await captureScreenshot(control, '06-meeting-draft.png')
    },
  })
  let activeStory
  const personalRole = (current, identity) => ({
    ...identity,
    enabled: true,
    executionDeviceId: current.executionDeviceId,
    model: current.primary.model,
    version: 0,
    collaboration: {
      enabled: false,
      allProjects: false,
      projects: [],
      excludedProjects: [],
      tags: [],
    },
  })
  const has = requestContainsToolOutput
  const read = (body, id) => JSON.parse(readMcpToolOutput(body, id))
  const call = (body, name, args, prefix = 'welcome') =>
    mcpToolRequestEvents(body, {
      toolName: name,
      directToolName: `mcp__wework_stand_in__${name}`,
      argumentsValue: args,
      searchCallId: `${prefix}-${name}-search`,
      toolCallId: `${prefix}-${name}`,
    }).events

  function readHandbook(body, callId) {
    const result = accountCommandResult(body.input, callId)
    if (result?.sessionId) {
      return shellCommandPollResponse(body, result.pollId, result.sessionId)
    }
    if (result) {
      assert.match(
        result.output,
        /^(?:Process exited with code 0|Exit code: 0)\r?$/m,
        'The handbook command must exit successfully'
      )
      assert.ok(result.output.includes(handbookContent), 'The handbook must contain the test text')
      return null
    }
    const script =
      'process.stdout.write(require("node:fs").readFileSync(' +
      JSON.stringify(handbookPath) +
      ', "utf8"))'
    const encoded = Buffer.from(script).toString('base64')
    const command = `node -e "eval(Buffer.from('${encoded}', 'base64').toString())"`
    return selectedToolCall(callId, selectShellToolCommand(body, command, options.workspacePath))
  }

  function configureDingTalk(body) {
    const handbookEvents = readHandbook(body, 'welcome-check-handbook')
    if (handbookEvents) return handbookEvents
    if (!has(body, 'welcome-search_connections'))
      return call(body, 'search_connections', { providerId, kind: 'group', query: 'Scoped Group' })
    if (!has(body, 'welcome-get_profile')) return call(body, 'get_profile', {})
    const group = read(body, 'welcome-search_connections').items.find(
      group => group.id === 'scoped-group'
    )
    assert.equal(group.name, 'Scoped Group')
    assert.equal(group.profile, 'fixture-org:fixture-user')
    const current = read(body, 'welcome-get_profile')
    if (!has(body, 'welcome-propose_profile')) {
      return call(body, 'propose_profile', {
        summary:
          '连接 Scoped Group，跟进每条新消息，按《产品客服手册》v3 自动回复有依据的问题，其余先找你确认。',
        settings: {
          ...current,
          roles: [
            ...current.roles,
            {
              ...personalRole(current, { id: roleId, name: supportName }),
              prompt: `${launchResponsibilities} 本地路径：${handbookPath}`,
              connections: [
                {
                  providerId,
                  id: group.id,
                  name: group.name,
                  profile: group.profile,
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
            },
          ],
        },
      })
    }
    return [assistantMessage('已找到 Scoped Group，确认后启用。')]
  }

  function configurePersonalRole(body) {
    if (!has(body, 'welcome-add-get_profile')) return call(body, 'get_profile', {}, 'welcome-add')
    if (has(body, 'welcome-add-propose_profile')) return [assistantMessage('请确认新助理的职责。')]
    const current = read(body, 'welcome-add-get_profile')
    const proposal = {
      summary: '添加发布说明校对助理，只处理你在对话中提供的发布说明。',
      settings: {
        ...current,
        roles: [
          ...current.roles,
          { ...personalRole(current, addedRole), prompt: '校对用户在对话中提供的发布说明。' },
        ],
      },
    }
    return call(body, 'propose_profile', proposal, 'welcome-add')
  }

  async function verifyDingTalk(
    control,
    cloudModel,
    { accountLabel = 'Fixture · Fixture Organization' } = {}
  ) {
    await chooseExample(control, 'dingtalk_reply')
    await captureScreenshot(control, '02-dingtalk-editable-draft.png')
    const before = await storyUntil(
      () => load(control),
      settings =>
        settings.primary?.model?.source === 'cloud' &&
        settings.primary.model.cloud_model?.name === cloudModel.name &&
        settings.primary.model.model_id === cloudModel.modelId,
      uiTimeoutMs,
      'Selecting the first template must prepare the default assistant model'
    )
    assert.equal(
      await control.command('getElementCount', `${STORY_CHAT} ${byId('message-user')}`),
      '0',
      'Selecting templates must leave an editable draft without sending a message'
    )
    activeStory = 'dingtalk'
    await control.command('clickWhenEnabled', send)
    await control.command('waitFor', `${STORY_CHAT} [data-testid="message-assistant"]`, {
      text: supportSetupQuestion,
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('fill', input, {
      value: `使用 Fixture 工作账号，群是 Scoped Group，在这台设备运行。手册路径：${handbookPath}`,
    })
    await control.command('clickWhenEnabled', send)
    await control.command('waitFor', proposal, {
      text: 'Scoped Group',
      timeoutMs: modelResponseTimeoutMs,
    })
    await control.command('waitFor', proposal, { text: supportName })
    await control.command('waitFor', proposal, { text: '每条新消息', timeoutMs: uiTimeoutMs })
    await control.command('waitFor', proposal, { text: accountLabel })
    await control.command('waitFor', proposal, { text: '自动帮我处理' })
    assert.deepEqual((await load(control)).primary.connections, before.primary.connections)
    assert.ok(!(await load(control)).roles.some(role => role.id === roleId))
    await control.command('waitFor', proposal, { text: launchResponsibilities })
    await captureScreenshot(control, '03-dingtalk-confirm-in-conversation.png', proposal)
    await control.command('clickWhenEnabled', byId('stand-in-proposal-accept'))
    const applied = await storyUntil(
      () => load(control),
      settings => settings.roles.some(role => role.id === roleId),
      uiTimeoutMs,
      'The correct account and group must be saved only after confirmation'
    )
    assert.deepEqual(applied.primary.connections, before.primary.connections)
    const launchAssistant = applied.roles.find(role => role.id === roleId)
    assert.equal(launchAssistant.prompt, `${launchResponsibilities} 本地路径：${handbookPath}`)
    assert.equal(launchAssistant.executionDeviceId, before.executionDeviceId)
    const connection = launchAssistant.connections[0]
    assert.equal(connection.profile, 'fixture-org:fixture-user')
    assert.equal(connection.collectionKey, 'all-messages')
    assert.deepEqual(connection.policy, {
      automatic: true,
      askBeforeAct: false,
      immediate: true,
      sessionStrategy: 'reuse',
    })
    await control.command('waitFor', byId('stand-in-proposal-result'), {
      text: accountLabel,
      timeoutMs: uiTimeoutMs,
    })
    await captureScreenshot(control, '04-dingtalk-configuration-saved.png')
    const groupMessage = (openMessageId, content) => ({
      openMessageId,
      senderOpenDingTalkId: 'fixture-colleague',
      sender: '测试同事',
      content,
      createTime: new Date().toISOString(),
      sendType: 'user',
    })
    const findWork = (question, failure) =>
      storyUntil(
        async () => {
          const overview = await rpc(control, 'runtime.stand_in.work.list', {
            userId: options.userId ?? STORY_USER,
          })
          for (const work of overview.items.filter(row => row.roleId === roleId && row.task)) {
            const { messages } = await rpc(control, 'runtime.stand_in.work.messages', {
              userId: options.userId ?? STORY_USER,
              workId: work.id,
            })
            if (JSON.stringify(messages).includes(question)) return work
          }
          return undefined
        },
        Boolean,
        modelResponseTimeoutMs,
        failure
      )
    const knownQuestion = groupMessage(handbookMessageId, handbookQuestion)
    await writeFile(messagesPath, dingTalkMessages([knownQuestion]))
    await storyUntil(
      () => fixture.operations(),
      operations => operations.includes('send'),
      modelResponseTimeoutMs,
      'A question covered by the approved handbook must reach the DingTalk reply protocol'
    )
    const replied = await findWork(
      handbookQuestion,
      'The handbook question must reach the scoped job'
    )
    await storyUntil(
      () => rpc(control, 'runtime.tasks.transcript', { taskId: replied.taskId, limit: 20 }),
      transcript =>
        transcript.messages?.some(
          message => message.role === 'assistant' && message.content?.includes(handbookResult)
        ),
      modelResponseTimeoutMs,
      'Wait for the reply receipt before sending another message in the same chat'
    )
    const { task: originalTask } = await rpc(control, 'runtime.tasks.get', {
      taskId: replied.taskId,
    })
    assert.ok(originalTask.threadId, 'The initial source work must have a native thread')
    const settings = await load(control)
    await rpc(control, 'runtime.stand_in.personal.save', {
      userId: options.userId ?? STORY_USER,
      settings: {
        ...settings,
        roles: settings.roles.map(role =>
          role.id === roleId ? { ...role, prompt: updatedResponsibilities } : role
        ),
      },
    })
    assert.equal(
      (await load(control)).roles.find(role => role.id === roleId).prompt,
      updatedResponsibilities
    )
    await writeFile(
      messagesPath,
      dingTalkMessages([knownQuestion, groupMessage(uncertainMessageId, sourceMessage)])
    )
    const work = await findWork(
      sourceMessage,
      'A group message without an @ must reach the configured assistant'
    )
    await storyUntil(
      () => rpc(control, 'runtime.tasks.transcript', { taskId: work.taskId, limit: 20 }),
      transcript =>
        transcript.messages?.some(
          message =>
            message.role === 'assistant' &&
            [followUp, sourceMessage, '是否可以作客户承诺，请你决定', '拟回复（待确认）'].every(
              text => message.content?.includes(text)
            )
        ),
      modelResponseTimeoutMs,
      'The private work must report the launch blocker and draft a reply'
    )
    assert.equal(work.taskId, replied.taskId, 'Follow-up must reuse the same source task')
    const { task: followUpTask } = await rpc(control, 'runtime.tasks.get', { taskId: work.taskId })
    assert.equal(
      followUpTask.threadId,
      originalTask.threadId,
      'Follow-up must reuse the native thread'
    )
    assert.ok((await fixture.operations()).includes('selected-group-messages'))
    assert.equal((await fixture.operations()).filter(operation => operation === 'send').length, 1)

    // Update rules and toggle reply confirmation through real settings UI, then verify the
    // existing reused DingTalk conversation receives the updated rule and replies directly.
    assert.equal(work.taskId, replied.taskId, 'Second message should reuse the existing thread')
    await control.command('clickWhenEnabled', byId(`stand-in-overview-role-${roleId}`))
    await openStandInSettings(control)
    const promptInput = byId('stand-in-prompt')
    await control.command('waitFor', promptInput, { visible: true })
    const updatedPrompt = `${launchAssistant.prompt}\n${updatedRule}`
    await control.command('fill', promptInput, { value: updatedPrompt })
    await control.command('clickWhenEnabled', byId('stand-in-connections-open'))
    await control.command('clickWhenEnabled', byId('stand-in-add-dingtalk-connection'))
    const scopeOpen = byId('stand-in-dingtalk-open-scope-group-scoped-group')
    const policyPrefix = 'stand-in-dingtalk-policy-scoped-group'
    const confirmSwitch = byId(`${policyPrefix}-confirm-replies`)
    const authDialog = byId(`${policyPrefix}-authorization-dialog`)
    const keepConfirm = byId(`${policyPrefix}-keep-confirmation`)
    const allowReplies = byId(`${policyPrefix}-allow-replies`)
    await control.command('clickWhenEnabled', scopeOpen)
    await control.command('waitFor', `${confirmSwitch}[aria-checked="false"]`)
    await control.command('clickWhenEnabled', confirmSwitch)
    await control.command('waitFor', `${confirmSwitch}[aria-checked="true"]`)
    await control.command('clickWhenEnabled', byId('stand-in-save'))
    await control.command('waitFor', scopeOpen)
    await control.command('waitFor', byId('stand-in-saved'), {
      text: '接收范围已保存，其他修改仍需保存',
      timeoutMs: uiTimeoutMs,
    })
    await storyUntil(
      () => load(control),
      settings =>
        settings.roles.find(role => role.id === roleId)?.connections?.[0]?.policy?.askBeforeAct ===
        true,
      uiTimeoutMs,
      'Turning on per-send confirmation in scope view must persist immediately'
    )
    await control.command('clickWhenEnabled', scopeOpen)
    await control.command('clickWhenEnabled', confirmSwitch)
    await control.command('waitFor', authDialog)
    const dialogText = await control.command('getText', authDialog)
    assert.ok(dialogText.includes('关闭发送前逐次确认？'), dialogText)
    assert.ok(!dialogText.includes('邮箱'), `DingTalk dialog must not mention email: ${dialogText}`)
    assert.equal(await control.command('getText', keepConfirm), '取消')
    assert.equal(await control.command('getText', allowReplies), '关闭逐次确认')
    await control.command('clickWhenEnabled', keepConfirm)
    await control.command('waitFor', authDialog, { visible: false })
    await control.command('waitFor', `${confirmSwitch}[aria-checked="true"]`)
    await control.command('clickWhenEnabled', confirmSwitch)
    await control.command('clickWhenEnabled', allowReplies)
    await control.command('waitFor', authDialog, { visible: false })
    await control.command('waitFor', `${confirmSwitch}[aria-checked="false"]`)
    await control.command('clickWhenEnabled', byId('stand-in-save'))
    await control.command('waitFor', scopeOpen)
    await control.command('clickWhenEnabled', byId('stand-in-connections-back'))
    await control.command('clickWhenEnabled', byId('stand-in-back'))
    await control.command('clickWhenEnabled', byId('stand-in-save'))
    await control.command('waitFor', byId('stand-in-profile-panel'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    await storyUntil(
      () => load(control),
      settings => {
        const updated = settings.roles.find(role => role.id === roleId)
        return (
          updated?.prompt?.includes(updatedRule) &&
          updated?.connections?.[0]?.policy?.askBeforeAct === false
        )
      },
      uiTimeoutMs,
      'Updated rules and disabled confirmation must persist to the executing device'
    )
    await control.command('clickWhenEnabled', byId('stand-in-primary-open'))

    await writeFile(
      messagesPath,
      dingTalkMessages([
        knownQuestion,
        groupMessage(uncertainMessageId, sourceMessage),
        groupMessage(updatedRuleMessageId, updatedRuleQuestion),
      ])
    )
    await storyUntil(
      () => fixture.operations(),
      operations => operations.filter(operation => operation === 'send').length === 2,
      modelResponseTimeoutMs,
      'Reused DingTalk thread must apply updated rules and reply directly without confirmation'
    )
    const resumedWork = await findWork(
      updatedRuleQuestion,
      'Third message must reach the same DingTalk work'
    )
    assert.equal(
      resumedWork.taskId,
      replied.taskId,
      'Updated rule verification must run on the existing reused conversation'
    )
    await storyUntil(
      () => rpc(control, 'runtime.tasks.transcript', { taskId: resumedWork.taskId, limit: 30 }),
      transcript =>
        transcript.messages?.some(
          message => message.role === 'assistant' && message.content?.includes(updatedRuleResult)
        ),
      modelResponseTimeoutMs,
      'Reused DingTalk thread must report the direct reply based on updated rules'
    )
    activeStory = undefined
  }

  return {
    verifiesStandInOnboarding: true,
    verifyDingTalk,
    get handlingDingTalk() {
      return activeStory === 'dingtalk'
    },
    async installDingTalk(control, target) {
      await fixture.install(control, rpc, target)
      await fixture.setAuthState('scoped-ready')
    },
    setDingTalkAuthState: state => fixture.setAuthState(state),
    dingTalkAuthState: () => fixture.authState(),
    dingTalkFixturePaths: () => ({
      ...fixture.paths(),
      messagesPath,
    }),
    async prepareApp(context) {
      await fixture.prepareApp(context)
      await writeFile(messagesPath, dingTalkMessages([]))
      await writeFile(handbookPath, handbookContent)
      context.appEnvironment.WEWORK_E2E_DINGTALK_HANDBOOK_MESSAGES = messagesPath
      context.appEnvironment.WEWORK_E2E_DINGTALK_HANDBOOK_REPLY = '1'
    },
    async handleHttp(req, response, url) {
      if (materialStories.active) return materialStories.handleHttp(req, response, url)
      if (!activeStory) return meeting.handleHttp(req, response, url)
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (handleModelMaintenanceRequest(body, response)) return true
      if (isReplyPredictionRequest(body)) return false
      const input = JSON.stringify(body.input)
      let events
      const event = body.input
        .map(modelMessageText)
        .reverse()
        .find(text => text.startsWith('Handle only these newly received source events'))
      const isFollowUp = event?.includes(uncertainMessageId)
      if (isFollowUp || event?.includes(handbookMessageId)) {
        const instructions = body.input
          .filter(item => item.role === 'developer')
          .map(modelMessageText)
        const manifest = instructions.findLast(message =>
          message.startsWith('<wework.host-policy.z-manifest>')
        )
        const revision = manifest?.match(
          /Current Wework runtime policy revision: ([a-f0-9]{64})/
        )?.[1]
        assert.ok(revision, 'The native model must receive the current policy revision')
        const prefix = `wework.host-policy.${revision}.part.`
        const parts = new Map()
        for (const message of instructions) {
          if (!message.startsWith(`<${prefix}`)) continue
          const tagEnd = message.indexOf('>')
          const key = message.slice(1, tagEnd)
          parts.set(key, message.slice(tagEnd + 1, -`</${key}>`.length))
        }
        const sourcePolicy = [...parts.keys()]
          .sort()
          .map(key => parts.get(key))
          .join('')
        assert.equal(
          createHash('sha256').update(sourcePolicy).digest('hex'),
          revision,
          'The native model must receive all bytes of the current policy'
        )
        const expected = isFollowUp
          ? updatedResponsibilities
          : `${launchResponsibilities} 本地路径：${handbookPath}`
        const savedInstructions = currentSavedAssistantInstructions(body)
        assert.equal(
          savedInstructions,
          `Current stand-in responsibilities: ${expected}\nUser preferences: `,
          'The native model must receive the current role policy'
        )
        if (isFollowUp) {
          assert.ok(
            !savedInstructions.includes(launchResponsibilities) &&
              !sourcePolicy.includes(launchResponsibilities),
            'The current policy must supersede the earlier role policy'
          )
        }
        assert.doesNotMatch(
          sourcePolicy,
          /runtime-policies\/[a-f0-9]{64}\/SKILL\.md/,
          'The source policy must be supplied without a policy skill read'
        )
      }
      if (event?.includes(updatedRuleMessageId)) {
        assert.ok(
          input.includes(updatedRule),
          'Resumed DingTalk turn must receive updated rules directly in turn input'
        )
        assert.ok(
          input.includes('Continuous direct reply is enabled'),
          'Resumed DingTalk turn must receive updated continuous-reply authorization policy'
        )
        if (!has(body, 'welcome-v2-read_work')) {
          events = call(body, 'read_work', {}, 'welcome-v2')
        } else {
          const messages = read(body, 'welcome-v2-read_work').messages
          const question = messages.find(message => message.id === updatedRuleMessageId)
          assert.ok(question?.recordId, 'Use the third group message immutable record ID')
          if (!has(body, 'welcome-v2-reply')) {
            events = call(
              body,
              'reply',
              { messageId: question.recordId, text: updatedRuleReply },
              'welcome-v2'
            )
          } else {
            assert.ok(readMcpToolOutput(body, 'welcome-v2-reply').includes('welcome-rule-v2-reply'))
            events = [assistantMessage(updatedRuleResult)]
          }
        }
      } else if (isFollowUp) {
        if (!has(body, 'welcome-uncertain-read_work')) {
          events = call(body, 'read_work', {}, 'welcome-uncertain')
        } else {
          assert.ok(readMcpToolOutput(body, 'welcome-uncertain-read_work').includes(sourceMessage))
          events = [
            assistantMessage(
              [
                followUp,
                '客户成功同事在等答复。复测之前若承诺今晚发布，验收未通过时需要改口。是否可以作客户承诺，请你决定。',
                `消息原文：${sourceMessage}`,
                '拟回复（待确认）：请在复测完成后同步结果，方便我确认发布窗口。',
              ].join('\n\n')
            ),
          ]
        }
      } else if (event?.includes(handbookMessageId)) {
        if (!has(body, 'welcome-read_work')) events = call(body, 'read_work', {})
        else {
          events = readHandbook(body, 'welcome-work-handbook')
          if (!events) {
            const messages = read(body, 'welcome-read_work').messages
            const question = messages.find(message => message.id === handbookMessageId)
            assert.ok(question?.recordId, 'Use the original group question’s immutable record ID')
            assert.ok(JSON.stringify(question).includes(handbookQuestion))
            if (!has(body, 'welcome-reply')) {
              events = call(body, 'reply', { messageId: question.recordId, text: handbookReply })
            } else {
              assert.ok(readMcpToolOutput(body, 'welcome-reply').includes('welcome-handbook-reply'))
              events = [assistantMessage(handbookResult)]
            }
          }
        }
      } else if (activeStory === 'dingtalk' && input.includes('群是 Scoped Group')) {
        events = configureDingTalk(body)
      } else if (
        activeStory === 'dingtalk' &&
        body.input.map(modelMessageText).some(text => text === examples.dingtalk_reply.prompt)
      ) {
        events = [assistantMessage(supportSetupQuestion)]
      } else if (activeStory === 'add' && input.includes(addRequest)) {
        events = configurePersonalRole(body)
      } else return false
      const id = 'welcome-dingtalk-' + Date.now()
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await control.command('ensureLocalModelCatalogReady', 'body', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      const catalog = await rpc(control, 'runtime.runner.catalog', {})
      const model = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(model, 'The native model catalog provides a usable default')
      await this.installDingTalk(control)
      await control.command('clickWhenEnabled', byId('personal-stand-in-button'))
      await control.command('waitFor', home)
      assert.equal(
        await control.command('getElementCount', byId('stand-in-welcome-open')),
        '0',
        'The assistant navigation has no separate home entry'
      )
      await control.command('waitFor', byId('stand-in-onboarding'), { visible: false })
      const metrics = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${composerTemplates} :is([data-testid^="stand-in-welcome-example-"], ${more})`,
          { value: 'includeText' }
        )
      )
      const featured = [
        'dingtalk_reply',
        'development',
        'daily_check',
        'knowledge',
        'weekly_review',
      ]
      const grouped = [
        'disk_space',
        'brief',
        'project',
        'weekly',
        'meeting_prep',
        'recap',
        'handoff',
        'launch',
        'reply',
        'decision',
      ]
      assert.deepEqual(
        metrics.map(row => row.testId),
        [...featured.map(id => `stand-in-welcome-example-${id}`), 'stand-in-welcome-more']
      )
      await control.command('waitFor', `${home} ${byId('stand-in-welcome-advanced')}`, {
        visible: true,
      })
      await control.command('waitFor', input, { visible: true })
      await captureScreenshot(control, '01-empty-assistant-conversation.png')

      // The empty assistant starter keeps conversation find available.
      await control.command('nativePress', input, { key: findShortcut })
      await control.command('waitFor', findInput, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('nativePress', findInput, { key: 'Escape' })
      await control.command('waitFor', findBar, { visible: false, timeoutMs: uiTimeoutMs })

      const inputBounds = async () =>
        JSON.parse(await control.command('getElementMetrics', input))[0]
      const expandedInput = await inputBounds()
      await control.command('clickWhenEnabled', `${composerTemplates} ${closeTemplates}`)
      await control.command('waitFor', home, { visible: false })
      await control.command('waitFor', input, { visible: true })
      const collapsedInput = await inputBounds()
      assert.ok(
        Math.abs(collapsedInput.top - expandedInput.top) <= 1,
        'Expanding the template list must keep the input in the same position'
      )
      await control.command('clickWhenEnabled', templates)
      await control.command('waitFor', composerTemplates, { visible: true })
      // An open template chooser hides the conversation and must not open find.
      await control.command('nativePress', input, { key: findShortcut })
      await control.command('clickWhenEnabled', more)
      await control.command('waitFor', library)
      assert.equal(
        await control.command('getElementCount', findBar, { visible: true }),
        '0',
        'An open template chooser must not open conversation find'
      )
      const selectors = grouped.map(id => byId(`stand-in-template-library-${id}`)).join(',')
      const rows = JSON.parse(
        await control.command('getElementMetrics', selectors, { value: 'includeText' })
      )
      assert.deepEqual(
        rows.map(row => row.testId),
        grouped.map(id => `stand-in-template-library-${id}`)
      )
      await captureScreenshot(control, '01c-template-library.png')
      await control.command('clickWhenEnabled', byId('stand-in-template-library-close'))
      await control.command('waitFor', library, { visible: false })

      for (const id of [...featured, ...grouped]) {
        await chooseExample(control, id)
        await control.command('fill', input, { value: '' })
      }
      const cloudDefault = CLOUD_MODEL_CASES.find(entry => entry.protocol === 'responses')
      await verifyDingTalk(control, {
        name: cloudDefault.optionIds[0],
        modelId: cloudDefault.modelId,
      })

      await meeting.verify(control, model)
      await materialStories.verify(control, model, async (control, id) => {
        await control.command('clickWhenEnabled', templates)
        await control.command('waitFor', home)
        await chooseExample(control, id)
      })
      const retainedDraft = '等会儿帮我核对会后的行动清单。'
      const messages = `${STORY_CHAT} ${byId('message-assistant')}`
      await control.command('waitFor', messages, { visible: true })
      await control.command('fill', input, { value: retainedDraft })
      await control.command('clickWhenEnabled', templates)
      await control.command('waitFor', home, { visible: true })
      await control.command('waitFor', messages, { visible: false })
      await control.command('waitFor', input, { text: retainedDraft, visible: true })
      await control.command('clickWhenEnabled', closeTemplates)
      await control.command('waitFor', home, { visible: false })
      await control.command('waitFor', messages, { visible: true })
      await control.command('waitFor', input, { text: retainedDraft, visible: true })

      const panel = byId('stand-in-profile-panel')
      await control.command('clickWhenEnabled', templates)
      await control.command('clickWhenEnabled', byId('stand-in-welcome-advanced'))
      await control.command('waitFor', byId('stand-in-primary-profile'))
      await control.command('waitFor', byId('stand-in-onboarding'), { visible: false })
      await control.command('clickWhenEnabled', byId('stand-in-primary-profile-close'))
      await control.command('waitFor', panel, { visible: false })
      await control.command('clickWhenEnabled', closeTemplates)
      await control.command('clickWhenEnabled', byId('stand-in-details-open'))
      await control.command('clickWhenEnabled', byId('stand-in-settings-open'))
      await control.command('waitFor', byId('stand-in-primary-profile'))
      await captureScreenshot(control, '08-assistant-manual-settings.png')
      await control.command('clickWhenEnabled', `${panel} ${byId('stand-in-profile-chat-adjust')}`)
      await control.command('waitFor', panel, { visible: false })
      await control.command('waitFor', input, { text: retainedDraft })
      await control.command('waitFor', input, { text: manageExample })

      const add = byId('stand-in-create-role')
      const createForm = byId('stand-in-welcome-create-form')
      await control.command('clickWhenEnabled', add)
      await control.command('waitFor', home, { visible: true })
      const blankTemplate = byId('stand-in-welcome-create-blank')
      await control.command('waitFor', blankTemplate, { visible: true })
      await control.command('waitFor', createForm, { visible: true })
      const creationCards = JSON.parse(
        await control.command(
          'getElementMetrics',
          `${composerTemplates} :is([data-testid^="stand-in-welcome-example-"], ${more}, ${blankTemplate})`,
          { value: 'includeText' }
        )
      )
      assert.deepEqual(
        creationCards.map(row => row.testId),
        [
          'stand-in-welcome-example-dingtalk_reply',
          'stand-in-welcome-example-development',
          'stand-in-welcome-example-knowledge',
          'stand-in-welcome-create-blank',
        ]
      )
      assert.equal(
        await control.command('getElementCount', `${home} ${byId('stand-in-welcome-advanced')}`),
        '0'
      )
      await control.command('waitFor', messages, { visible: false })
      await control.command('clickWhenEnabled', closeTemplates)
      await control.command('waitFor', messages, { visible: true })
      await control.command('waitFor', input, { text: retainedDraft })

      const rolesBeforeManualCreate = (await load(control)).roles.map(role => role.id).sort()
      await control.command('clickWhenEnabled', add)
      await control.command('clickWhenEnabled', createForm)
      await control.command('waitFor', `${panel} ${byId('stand-in-role-name')}`)
      await captureScreenshot(control, '09-add-assistant-manual-settings.png')
      await control.command('clickWhenEnabled', byId('stand-in-close'))
      await control.command('waitFor', panel, { visible: false })
      await control.command('waitFor', createForm, { visible: true })
      assert.deepEqual(
        (await load(control)).roles.map(role => role.id).sort(),
        rolesBeforeManualCreate
      )
      await control.command('clickWhenEnabled', byId('stand-in-welcome-example-development'))
      await control.command('waitFor', home, { visible: false })
      await control.command('waitFor', messages, { visible: true })
      await control.command('waitFor', input, { text: '创建' })
      await control.command('fill', input, { value: addRequest })
      activeStory = 'add'
      await control.command('clickWhenEnabled', send)
      await control.command('waitFor', proposal, {
        text: addedRole.name,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.ok(!(await load(control)).roles.some(role => role.id === addedRole.id))
      await control.command('clickWhenEnabled', byId('stand-in-proposal-accept'))
      await control.command(
        'waitFor',
        byId('stand-in-overview-role-' + addedRole.id) + '[aria-current="page"]',
        { timeoutMs: uiTimeoutMs }
      )
      const acceptedRole = (await load(control)).roles.find(role => role.id === addedRole.id)
      assert.equal(acceptedRole?.prompt, '校对用户在对话中提供的发布说明。')
      assert.equal(acceptedRole?.taskPermissions?.permissionMode, 'full-access')
      await captureScreenshot(control, '10-new-assistant-open.png')
      await control.command('clickWhenEnabled', `${home} ${byId('stand-in-welcome-advanced')}`)
      const roleName = `${panel} ${byId('stand-in-role-name')}`
      await control.command('waitFor', roleName, { enabled: true, visible: true })
      assert.equal(await control.command('getValue', roleName), addedRole.name)
      await control.command('clickWhenEnabled', `${panel} ${byId('stand-in-close')}`)
      await control.command('waitFor', panel, { visible: false })
    },
  }
}
