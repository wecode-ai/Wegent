// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { openCollaborationCatalog } from '../modules/collaboration-sidebar-navigation.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { createLocalCollaborationProject } from '../modules/workspace-flows.mjs'
import { selectCollaborationProjectView } from '../modules/collaboration-project-navigation.mjs'
import { setNativeCatalogOverride } from '../modules/model-catalog-recovery.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { DEFAULT_MODEL_ID, fetchJson, selectE2EModel } from '../modules/shared.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
  codexRequestKind,
} from '../modules/response-protocol.mjs'

const content = '[data-workspace-tab-content][aria-hidden="false"]'
const find = id => content + ' [data-testid="' + id + '"]'
const panel = find('project-space-chat-panel')
const composer = panel + ' [data-testid="chat-message-input"]'
const templates = '/api/v1/collaboration-templates'
const loadErrors = [find('collaboration-navigation-error'), find('template-retry')].join(', ')
const stories = [
  {
    key: 'research',
    title: '竞品调研',
    lead: '调研主编',
    coordination: '根据调研问题安排写作和事实核查',
    worker: '事实核查员',
    initial: '每条关键结论要用两个独立来源佐证',
    change: '每条关键结论要用三个独立来源佐证',
  },
  {
    key: 'podcast',
    title: '播客制作',
    lead: '节目统筹',
    coordination: '确定每期主题，按选题邀请编导参与',
    worker: '访谈编导',
    custom: true,
    initial: '开场先讲听众的真实经历',
    change: '开场先播放嘉宾已授权的访谈片段',
  },
]
const reviewDraft = story =>
  story.custom
    ? '我想调整「' + story.worker + '」的工作方式，请先帮我梳理它的职责。'
    : '请根据项目当前分工，帮我看看有哪些工作方式值得调整。'

// Only the model is scripted. Discover the project and role identities via native tools.
function reviewModel(story, projectId, group, worker) {
  let space,
    leader,
    assignment,
    role,
    step = 0
  const inspect = () => ({ space, agent_id: leader })
  const read = v => v.items.find(a => a.id === leader).assignments[0]
  const actions = [
    [
      'get_current_context',
      () => ({}),
      v => {
        assert.equal(v.space_id, projectId)
        assert.equal(v.item_id, null)
      },
    ],
    [
      'list_spaces',
      () => ({}),
      v => {
        space = v.items.find(p => p.id === projectId)?.space
        assert.ok(space)
      },
    ],
    [
      'list_project_agents',
      () => ({ space }),
      v => {
        leader = v.items.find(a => a.name === story.lead)?.id
        assert.ok(leader)
      },
    ],
    [
      'list_project_agents',
      inspect,
      v => {
        assignment = read(v)
        assert.ok(assignment.can_configure_roles)
        role = assignment.roles.find(r => r.responsibility === story.initial)
        assert.ok(role, 'The imported duty must be available without any Issue history')
      },
    ],
    ['list_project_agents', inspect, v => assert.deepEqual(read(v), assignment)],
    [
      'configure_project_agent_roles',
      () => ({
        ...inspect(),
        assignment_id: assignment.assignment_id,
        expected_version: assignment.version,
        roles: [
          {
            agent_id: role.agent_id,
            role_id: role.role_id,
            name: role.name,
            responsibility: story.change,
          },
        ],
      }),
      v => assert.equal(v.assignment_id, assignment.assignment_id),
    ],
    [
      'list_project_agents',
      inspect,
      v => {
        const saved = read(v)
        assert.equal(
          saved.roles.find(r => r.agent_id === role.agent_id).responsibility,
          story.change
        )
        assert.ok(saved.version > assignment.version)
      },
    ],
  ]
  return body => {
    const call = () => story.key + '-role-' + step
    if (step === 0) {
      const data = JSON.stringify(body)
      assert.ok(data.includes('Review working methods in this project'))
      assert.ok(data.includes(reviewDraft(story)))
      if (story.custom) {
        assert.ok(data.includes('Focus on the selected project agent ID'))
        assert.ok(data.includes(worker.id))
        assert.ok(data.includes(group.id))
      }
      assert.ok(data.includes('Preserve required approvals'))
      assert.ok(!data.includes(story.initial), 'Do not attach source text to the first turn')
    }
    if (requestContainsToolOutput(body, call())) {
      const value = readMcpToolOutput(body, call())
      actions[step][2](JSON.parse(value))
      step++
    }
    if (step === 4) {
      const replied = text =>
        (body.input ?? body.messages ?? []).some(
          entry => entry.role === 'user' && JSON.stringify(entry).includes(text)
        )
      const ask = (id, title, options) => {
        if (requestContainsToolOutput(body, id))
          return [
            assistantMessage(
              id.endsWith('-choice')
                ? story.worker + '负责开场。可以选下面的方式，也可以直接填写你们惯用的开场。'
                : story.custom
                  ? '我会保留节目统筹的分工，只调整访谈编导的开场要求。'
                  : '调研主编负责安排分工。要提高结论的可信度，可以让事实核查员多核对一个独立来源。'
            ),
          ]
        return selectedToolCall(
          id,
          selectTool(body, 'request_user_input_async', {
            questions: [{ title, options }],
          })
        )
      }
      const current = story.worker + ' · 现在的做法\n' + role.responsibility + '\n\n'
      if (story.custom && !replied(story.change)) {
        return ask(story.key + '-choice', current + '你希望怎样开场？', [
          '保留原做法',
          '由主持人介绍主题',
        ])
      }
      if (!replied('确认采用新做法')) {
        return ask(
          story.key + '-confirm',
          current + '是否只在本项目改为「' + story.change + '」？',
          ['确认采用新做法', '保留原做法']
        )
      }
    }
    if (step === actions.length) return [assistantMessage('已核对保存结果 · ' + story.change)]
    const [toolName, args] = actions[step]
    return mcpToolRequestEvents(body, {
      toolName,
      argumentsValue: args(),
      directToolName: 'mcp__wework_space__' + toolName,
      searchCallId: call() + '-search',
      toolCallId: call(),
    }).events
  }
}

// Check the owner's cloud library independently of the local template cache.
async function readSavedTemplate(request, story) {
  const { items } = await request(templates)
  const matches = items.filter(
    item => item.namespace === 'default' && item.displayName === story.title
  )
  assert.equal(matches.length, 1, `Expected one cloud copy of ${story.title}`)
  const [summary] = matches
  const saved = await request(`${templates}/${summary.id}`)
  assert.equal(saved.source, 'personal')
  assert.ok(saved.revision)
  assert.equal(saved.revision, summary.revision)
  const { spec } = saved.document
  assert.equal(spec.displayName, story.title)
  assert.ok(spec.version)
  assert.equal(spec.version, summary.version)
  const { groups, agents } = spec.resources.collaboration
  assert.equal(groups.length, 1)
  const [{ roles, leaderRole }] = groups
  assert.equal(roles.length, 2)
  const names = new Map(agents.map(agent => [agent.key, agent.name]))
  const lead = roles.find(role => role.key === leaderRole)
  const worker = roles.find(role => role.key !== leaderRole)
  assert.ok(lead && worker, `${story.title} must retain a leader and a worker`)
  assert.equal(names.get(lead.agentKey), story.lead)
  assert.equal(lead.responsibility, story.coordination)
  assert.equal(names.get(worker.agentKey), story.worker)
  assert.equal(worker.responsibility, story.initial)
  return saved
}

export function createDesktopScenario({ captureScreenshot, uiTimeoutMs }) {
  const modelResponseTimeoutMs = 30_000
  let cloud
  const request = path =>
    fetchJson(cloud.backendUrl + path, {
      headers: { Authorization: `Bearer ${cloud.authToken}` },
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
  let review
  return {
    requiresCloudEnvironment: true,
    // Template storage uses the account backend without provisioning cloud inference models.
    requiresCloudModels: false,
    requiresRemoteExecutor: false,
    // Use the configured Codex test provider directly, without migrating unrelated local models.
    appEnvironment: { WEWORK_E2E_SEED_LOCAL_MODELS: 'false' },
    async prepareCloud(environment) {
      cloud = environment
    },
    async handleHttp(request, response, url) {
      if (
        !review ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const events = ['prewarm', 'compaction'].includes(codexRequestKind(body))
        ? [assistantMessage('Ready')]
        : review(body)
      const id = 'methods-' + Date.now()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const rpc = (method, args) => requestExecutor(control, method, args, uiTimeoutMs)
      const click = id => control.command('clickWhenEnabled', find(id), { visible: true })
      const wait = (id, text) => control.command('waitFor', find(id), { visible: true, text })
      const get = project_id => rpc('projects.get', { project_id })
      const view = () => selectCollaborationProjectView(control, content, 'manage')
      await setNativeCatalogOverride(
        control,
        DEFAULT_MODEL_ID,
        { experimental_supported_tools: ['request_user_input_async'] },
        uiTimeoutMs
      )
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('clickWhenEnabled', '[data-testid="workspace-tab-select-fixed-board"]')
      let savedTemplate
      for (const story of stories) {
        const capture = async step => {
          assert.equal(
            Number(await control.command('getElementCount', loadErrors, { visible: true })),
            0,
            `${story.title} ${step}: project navigation or the cloud template library failed to load`
          )
          await captureScreenshot(control, 'methods-' + story.key + '-' + step + '.png', 'body', {
            surface: 'primary-view',
          })
        }
        const source = await createLocalCollaborationProject(control, content, story.title + '原版')
        const create = name =>
          rpc('chat_agents.create', {
            project_id: source.id,
            agent: {
              name,
              display_name: name,
              runtime: 'codex',
              system_prompt: '请按项目内的分工执行。',
              created_by_user_id: 0,
              execution_mode: 'manual_approval',
              execution_policy: { mode: 'user_select' },
              model_policy: { mode: 'user_select' },
            },
          })
        const lead = await create(story.lead),
          member = await create(story.worker)
        const leader = {
          kind: 'agent',
          id: lead.id,
          name: story.lead,
          responsibility: story.coordination,
        }
        const worker = {
          kind: 'agent',
          id: member.id,
          name: story.worker,
          responsibility: story.initial,
        }
        await rpc('projects.update', {
          project_id: source.id,
          project: {
            version: (await get(source.id)).version,
            collaboration_groups: [
              {
                id: story.key,
                name: story.title,
                description: story.title + '协作分工',
                version: 1,
                owner_type: 'project',
                owner_id: source.id,
                leader,
                members: [leader, worker],
                stages: [],
                instructions: '由负责人按事项决定参与人。',
              },
            ],
          },
        })
        await view()
        await click('collaboration-project-settings-sharing')
        await wait('project-template-save')
        await capture('00-source')
        await click('project-template-save')
        await wait('template-save-name')
        await control.command('fill', find('template-save-name'), { value: story.title })
        await capture('01-save')
        await click('template-save-confirm')
        await control.command('waitFor', find('collaboration-template-dialog'), { visible: false })
        await wait('project-template-save-result', '已保存到我的模板')
        await wait('project-template-save-result', '已同步')
        await capture('01b-saved')
        const saved = await readSavedTemplate(request, story)
        savedTemplate = saved
        const target = await createLocalCollaborationProject(control, content, story.title + '试点')
        await view()
        await click('collaboration-project-settings-sharing')
        await wait('project-template-import')
        assert.equal((await get(target.id)).metadata?.collaboration_groups?.length ?? 0, 0)
        await capture('01c-target')
        await click('project-template-import')
        await click('template-tab-mine')
        await wait('template-search')
        await control.command('fill', find('template-search'), { value: story.title })
        const card = content + ' [data-testid^="template-card-"]'
        await control.command('waitFor', card, { visible: true, text: story.title })
        await capture('02-choose')
        await control.command('clickWhenEnabled', card + ' [data-testid^="template-details-"]')
        await wait('collaboration-template-preview', story.worker)
        await capture('03-preview')
        await click('template-use')
        await wait('template-bindings-apply')
        await capture('04-adopt')
        await click('template-bindings-apply')
        await control.command('waitFor', find('template-bindings-apply'), { visible: false })
        const team = async id => (await get(id)).metadata.collaboration_groups[0]
        const group = await team(target.id)
        assert.ok(group.members.some(member => member.responsibility === story.initial))
        const original = await team(source.id)
        assert.ok(original.members.some(member => member.responsibility === story.initial))
        await click('collaboration-project-settings-members')
        await wait('project-working-methods')
        const assigned = group.members.find(member => member.responsibility === story.initial)
        assert.equal(group.template_source.name, story.title)
        assert.equal(group.template_source.version, saved.document.spec.version)
        assert.equal(group.template_source.responsibilities[assigned.id], story.initial)
        const methods = 'project-methods-' + assigned.id
        await wait('project-agent-list', '来自「' + story.title + '」模板')
        await wait(methods, story.initial)
        await wait('project-methods-' + group.leader.id, story.coordination)
        await capture('05-project')
        await click(
          story.custom
            ? 'project-method-adjust-' + assigned.id + '-' + group.id
            : 'project-working-methods'
        )
        await control.command('waitFor', composer, { text: reviewDraft(story), visible: true })
        await wait('project-methods-overview', story.initial)
        await wait('project-space-chat-header', story.custom ? story.worker : story.title + '试点')
        await selectE2EModel(control, undefined, undefined, panel)
        await control.command('waitFor', panel + ' [data-testid="send-message-button"]:enabled', {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await capture('06-draft')
        review = reviewModel(story, target.id, group, assigned)
        await control.command('press', composer, { key: 'Enter' })
        const question = panel + ' [data-testid="request-user-input-card"]'
        if (story.custom) {
          await control.command('waitFor', question, {
            text: '你希望怎样开场',
            timeoutMs: modelResponseTimeoutMs,
          })
          await capture('06a-choices')
          await control.command(
            'fill',
            question + ' [data-testid="request-user-input-custom-question_1"]',
            { value: story.change }
          )
          await capture('06b-custom')
          await control.command(
            'clickWhenEnabled',
            question + ' [data-testid="request-user-input-submit-button"]'
          )
        }
        await control.command('waitFor', question, {
          text: '是否只在本项目改为「' + story.change,
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.deepEqual(await team(target.id), group)
        await capture('07-review')
        await control.command(
          'clickWhenEnabled',
          question + ' [data-testid^="request-user-input-option-"][data-testid$="-0"]'
        )
        await control.command('waitFor', panel, {
          text: '已核对保存结果',
          timeoutMs: modelResponseTimeoutMs,
        })
        await wait(methods, story.change)
        await wait(methods, '已调整')
        await wait(methods, story.initial)
        await capture('08-saved')
        assert.deepEqual(await team(source.id), original)
        assert.deepEqual(await request(`${templates}/${saved.id}`), saved)
        assert.ok(JSON.stringify(await team(target.id)).includes(story.change))
        await click('project-space-chat-close')
        await control.command('waitFor', panel, { visible: false })
        await capture('08b-project')
        await click('project-agent-actions-' + group.leader.id)
        const action = '[data-testid="project-agent-working-methods-' + group.leader.id + '"]'
        await control.command('waitFor', action, { visible: true })
        await capture('08c-menu')
        await control.command('clickWhenEnabled', action, { visible: true, timeoutMs: uiTimeoutMs })
        await wait('project-methods-overview', story.coordination)
        await wait('project-space-chat-header', story.lead)
        await control.command('waitFor', composer, { text: story.lead, visible: true })
        await wait('project-space-chat-panel', `开始一个关于“${story.title}试点”的新会话。`)
        await capture('09-agent')
        await click('project-space-chat-close')
        review = undefined
      }

      // Publishing is a separate decision in the template library of this isolated account.
      await openCollaborationCatalog(control, 'templates')
      await click('template-tab-mine')
      const details = 'template-details-' + savedTemplate.document.metadata.name
      await wait(details)
      await click(details)
      await wait('template-publish')
      const captureLibrary = step =>
        captureScreenshot(control, 'library-' + step + '.png', 'body', { surface: 'primary-view' })
      await captureLibrary('01-private')
      await click('template-publish')
      await wait('collaboration-template-dialog', '其他人可以')
      await wait('collaboration-template-dialog', savedTemplate.document.spec.displayName)
      await captureLibrary('02-confirm')
      await click('template-publish')
      await wait('collaboration-template-dialog', '模板已发布')
      await captureLibrary('03-published')
      await click('collaboration-template-close')
    },
  }
}
