import assert from 'node:assert/strict'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { testId } from '../modules/plugin-regression-fixture.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { fetchJson } from '../modules/shared.mjs'
import { fixtureAssistantRequest } from '../modules/stand-in-onboarding-fixture.mjs'
import { createPlanningAssessment } from '../modules/stand-in-planning-story.mjs'
import { handleAssistantReviewRequest } from '../modules/verify-assistant-team.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'

const LOCAL_PROJECT = 'default-work-items'
const SOURCE_NAME = 'desktop-release-reviewer'
const ROLE_NAME = '发布检查助理'
const ROLE_PROMPT = '检查 missing-audit 和 missing-plugin。'
const AGENT_NAME = '版本验收官'
const AGENT_PROMPT = '核对发布清单，列出未通过的验收项。'

function createTemplateFixture(cloud, control, timeoutMs) {
  const request = (path, body, method = 'POST') =>
    fetchJson(cloud.backendUrl + '/api' + path, {
      headers: { Authorization: 'Bearer ' + cloud.authToken, 'Content-Type': 'application/json' },
      ...(body && { method, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  const rpc = (method, params) => requestExecutor(control, method, params, timeoutMs)
  return {
    async createSource() {
      const user = await request('/users/me')
      return rpc('chat_agents.create', {
        project_id: LOCAL_PROJECT,
        agent: {
          name: SOURCE_NAME,
          runtime: 'codex',
          created_by_user_id: user.id,
          system_prompt:
            '检查 [$missing-audit](skill:///default/missing-audit/SKILL.md) 和 [$missing-plugin](plugin://missing-plugin@fixture)。',
          execution_policy: { mode: 'user_select' },
          model_policy: { mode: 'user_select' },
        },
      })
    },
    async readSource(id) {
      const all = await rpc('chat_agents.list', { project_id: LOCAL_PROJECT })
      return all.find(row => row.id === id)
    },
    async readAssistant() {
      const { assistant } = await fixtureAssistantRequest(cloud, cloud.authToken)
      const role = assistant.definitions.find(item => item.bot.metadata.displayName === ROLE_NAME)
      assert.ok(role, 'The new assistant must be saved to the signed-in account')
      assert.equal(role.ghost.spec.systemPrompt, ROLE_PROMPT)
      return role.roleId
    },
    async createProject() {
      const workspace = await request('/v1/workspaces', { name: '发布工作区' })
      return request('/v1/workspaces/' + workspace.id + '/projects', {
        name: '版本验收',
        project_key: 'RELEASE',
        task_provider: 'local',
        visibility: 'private',
      })
    },
    async readBinding(project) {
      const bindings = await request('/v1/cloud-projects/' + project.id + '/chat-agents')
      assert.equal(bindings.length, 1, 'Only the confirmed draft may be bound to the new project')
      assert.ok(bindings[0].wegentTeamId)
      return bindings[0]
    },
    async removeBinding(project, binding) {
      const path = '/v1/cloud-projects/' + project.id + '/chat-agents'
      await request(path + '/' + binding.id, { version: binding.version }, 'DELETE')
      assert.deepEqual(await request(path), [])
    },
  }
}

function templateControls(control, uiTimeoutMs) {
  const call = (operation, id, options) =>
    control.command(operation, testId(id), { timeoutMs: uiTimeoutMs, ...options })
  const click = id => call('clickWhenEnabled', id)
  const wait = (id, options) => call('waitFor', id, { visible: true, ...options })
  return {
    call,
    click,
    wait,
    async fill(id, value) {
      await wait(id, { enabled: true })
      await call('fill', id, { value })
    },
    async openPicker() {
      await click('stand-in-create-role')
      await click('stand-in-welcome-create-form')
      await click('assistant-create-import')
      await click('agent-template-select')
    },
    async expectSelected(row) {
      await control.command('waitFor', testId(row) + '[aria-current="page"]', {
        visible: true,
        text: ROLE_NAME,
        timeoutMs: uiTimeoutMs,
      })
      await wait('stand-in-conversation')
    },
  }
}

async function importMyAgent(control, ui, fixture, captureScreenshot) {
  const { call, click, fill, wait } = ui
  const source = await fixture.createSource()
  const original = await fixture.readSource(source.id)
  assert.ok(original)
  await control.command('navigate', 'body', { value: '/stand-in' })

  // Create the destination project only after the first import succeeds.
  await ui.openPicker()
  await fill('agent-template-select-search', SOURCE_NAME)
  const option = 'agent-template-select-option-local-' + source.id
  await wait(option)
  await captureScreenshot(control, 'template-01-without-project.png')
  await click(option)
  await wait('assistant-copy-refresh')
  await wait('stand-in-profile-panel', { text: 'missing-audit, missing-plugin' })
  assert.equal(await call('getValue', 'stand-in-prompt'), ROLE_PROMPT)
  await fill('stand-in-role-name', ROLE_NAME)
  await captureScreenshot(control, 'template-02-skipped-capabilities.png')
  await click('stand-in-save')
  await wait('stand-in-profile-panel', { visible: false })
  const roleId = await fixture.readAssistant()
  const row = 'stand-in-overview-role-' + roleId
  await ui.expectSelected(row)
  await captureScreenshot(control, 'template-03-new-assistant.png')
  return { row, original, roleId }
}

export async function verifyAgentTemplates(control, { cloud, uiTimeoutMs, captureScreenshot }) {
  await cloud.waitForConnectedAppDevice()
  await ensureExperimentalFeaturesEnabled(control)
  const fixture = createTemplateFixture(cloud, control, uiTimeoutMs)
  const ui = templateControls(control, uiTimeoutMs)
  const { call, click, fill, wait } = ui
  const { row, original, roleId } = await importMyAgent(control, ui, fixture, captureScreenshot)
  const project = await fixture.createProject()
  await reloadMainWindow(control, 'The assistant should be available after reopening the workbench')
  await control.command('navigate', 'body', { value: '/stand-in' })
  await click(row)
  await ui.expectSelected(row)
  const publish = async () => {
    await call('contextMenu', row)
    await click(row + '-publish')
    await wait('publish-prompt')
    assert.equal(await call('getValue', 'publish-prompt'), ROLE_PROMPT)
  }
  await publish()
  await fill('publish-prompt', '放弃这次修改')
  await click('publish-back')
  await click('publish-discard')
  await wait('publish-prompt', { visible: false })
  await ui.expectSelected(row)
  await publish()
  await click('publish-project')
  await click('publish-project-option-' + project.id)
  await fill('publish-name', AGENT_NAME)
  await fill('publish-prompt', AGENT_PROMPT)
  await captureScreenshot(control, 'template-04-publish.png')
  await click('publish-save')
  await wait('publish-success', { text: AGENT_NAME })
  await wait('publish-view')
  await ui.expectSelected(row)
  await captureScreenshot(control, 'template-05-back-to-conversation.png')

  const binding = await fixture.readBinding(project)
  assert.equal(await fixture.readAssistant(), roleId)
  assert.deepEqual(await fixture.readSource(original.id), original)
  await ui.openPicker()
  await click('assistant-template-project-option-' + project.id)
  const boundOption = 'agent-template-select-option-' + binding.id
  await wait(boundOption, { text: AGENT_NAME })
  await captureScreenshot(control, 'template-06-project-agents.png')
  await click(boundOption)
  await wait('assistant-template-change')
  assert.equal(await call('getValue', 'stand-in-prompt'), AGENT_PROMPT)
  await captureScreenshot(control, 'template-07-project-template.png')

  // Losing access to a source between preview and save must leave the user's edits intact.
  const edited = AGENT_PROMPT + ' 保留这次编辑。'
  await fill('stand-in-prompt', edited)
  await fixture.removeBinding(project, binding)
  await click('stand-in-save')
  await wait('assistant-copy-recheck')
  assert.equal(await call('getValue', 'stand-in-prompt'), edited)
  await captureScreenshot(control, 'template-08-source-removed.png')
}

// Saving a definition can trigger a background review before the next UI action.
export function templateModelHandler() {
  const assess = createPlanningAssessment()
  return (request, response, url) => handleAssistantReviewRequest(request, response, url, assess)
}

export function createDesktopScenario(options) {
  let cloud
  return {
    requiresCloudEnvironment: true,
    requiresRemoteExecutor: false,
    preparesBundledRuntime: true,
    handleHttp: templateModelHandler(),
    setCloudEnvironment(environment) {
      cloud = environment
    },
    verify: control => verifyAgentTemplates(control, { ...options, cloud }),
  }
}
