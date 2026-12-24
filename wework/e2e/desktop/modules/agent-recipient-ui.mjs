import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { writeCodexConfig } from './desktop-build-flows.mjs'
import assert from 'node:assert/strict'
import {
  resultDir,
  MODEL_REQUEST_TIMEOUT_MS,
  PLUGIN_REFINEMENT_PROMPT,
  PLUGIN_REFINEMENT_COMPLETION_TEXT,
} from './shared.mjs'
import { openIssueLinkedTasks } from './issue-linked-tasks.mjs'
import { waitForValue } from './wait.mjs'
import { prepareSharingStory, seedStoryModel } from './agent-sharing-story.mjs'

const byId = id => `[data-testid="${id}"]`

// Keep the desktop signed in as the recipient. The colleague owns both agents,
// so differences in the shared catalog can only come from the resource grants.
async function prepareRecipientStory({ request, createAgent, token, recipient, modelServerUrl }) {
  const name = `review-provider-${process.pid}`
  const create = (path, body) => request(path, 'POST', body, token, 201)
  const bot = await create('/api/bots', {
    name,
    shell_name: 'Codex',
    namespace: 'default',
    execution_policy: { mode: 'user_select' },
    model_policy: { mode: 'user_select' },
    agent_config: {},
    system_prompt: 'Review the requested Issue.',
  })
  await seedStoryModel(request, modelServerUrl, name, 'default', token)
  const base = '/api/v1/collaboration-agents'
  const { models } = await request(base + '/resource-options', 'GET', undefined, token)
  const model = models.find(item => item.namespace === 'default' && item.name === name)
  assert.ok(model, 'The colleague must own the model they offer')
  const grant = async (team, resource) => {
    const access = base + '/' + team + '/access'
    await request(
      access,
      'PATCH',
      {
        changes: [
          { entity_type: 'user', entity_id: String(recipient), role: 'Developer', ...resource },
        ],
      },
      token,
      204
    )
  }
  const share = async (label, resource) => {
    const agent = await createAgent(label, bot.id, token)
    await grant(agent.id, resource)
    return agent.id
  }
  const definition = await share(`review-definition-${process.pid}`, {})
  const supplied = await share(`review-with-model-${process.pid}`, { model_id: model.id })
  return {
    definition,
    supplied,
    name,
    recipient,
    async verifyInvitation(control, click, wait, project) {
      const root = '/api/v1/agent-project-agreements'
      await click(control, 'collaboration-agent-profile-invite-' + supplied)
      const option = 'agent-invite-project-option-' + project.id
      await wait(control, byId(option), { visible: true })
      await click(control, option)
      await click(control, 'agent-invite-submit')
      await wait(control, byId('agreement-review'), { visible: true, text: project.name })
      assert.equal(
        Number(await control.command('getElementCount', byId('agreement-request-model'))),
        0,
        'A personal model offer must not be available to the project'
      )
      await click(control, 'agreement-submit')
      await wait(control, byId('agreement-sent'), { visible: true })
      await click(control, 'agreement-submit')
      const { items } = await request(root + '?view=team&team=' + supplied, 'GET', undefined, token)
      const invitation = items.find(item => item.project === String(project.id))
      assert.ok(invitation)
      assert.equal(invitation.model, null)
      await request(root, 'POST', { action: 'withdraw', team: supplied, id: invitation.id })
      await request(
        root,
        'POST',
        { action: 'accept', team: supplied, id: invitation.id },
        token,
        409
      )
    },
    async publishInbox() {
      await grant(supplied, { model_id: model.id })
      const path = base + '/' + supplied + '/instance'
      const inbox = await request(path, 'PATCH', { instance_id: null, enabled: true }, token)
      assert.ok(inbox.instance_id, 'The provider must publish an address before receiving messages')
      return inbox.instance_id
    },
    startPeer: async environment => {
      const device = await startProviderDevice(environment, request, token)
      await grant(supplied, { device_id: String(device.id), model_id: model.id })
      return () => grant(supplied, { model_id: null })
    },
  }
}

// The recipient's desktop cannot stand in for the provider. Use the same real
// app-mode executor, consent and teardown as the other isolated peer fixtures.
async function startProviderDevice(environment, request, token) {
  const deviceId = 'provider-' + process.pid
  const home = join(resultDir, deviceId)
  const codexHome = join(home, 'codex')
  await writeCodexConfig(codexHome, environment.modelServerUrl)
  await writeFile(join(home, 'remote-task-access.json'), JSON.stringify({ enabled: true }))
  const env = environment.executorEnv({
    deviceId,
    deviceType: 'app',
    deviceName: deviceId,
    authToken: token,
    home,
    codexHome,
    logFile: deviceId + '-runtime.log',
  })
  env.WEGENT_APP_IPC_DEVICE_ID = deviceId + '-app'
  env.WEGENT_RUNTIME_INSTANCE_ID = deviceId + '-runtime'
  const peer = await environment.spawnExecutor(env, join(resultDir, deviceId + '.log'))
  environment.generatedRemoteExecutors.push(peer)
  return waitForValue(
    async () =>
      (await request('/api/devices', 'GET', undefined, token)).items.find(
        row => row.device_id === deviceId
      ),
    device =>
      device?.status === 'online' &&
      device.runtime_features?.remoteTaskAccess?.enabled === true &&
      device.runtime_features?.remoteTaskAccess?.taskCreation === true,
    'Provider device must register with remote task consent',
    MODEL_REQUEST_TIMEOUT_MS
  )
}

async function openModelOptions(control, { click, wait }, trigger) {
  const menu = byId('model-selector-menu')
  await control.command('scrollIntoView', trigger)
  await control.command('clickWhenEnabled', trigger, { visible: true, timeoutMs: 5000 })
  await wait(control, menu, { visible: true })
  if (Number(await control.command('getElementCount', menu + '[data-panel="simple"]')) > 0)
    await click(control, 'model-advanced-toggle')
  return menu
}

export async function verifyPersonalModel(control, actions, { name, selection }) {
  const trigger = byId('ai-chat-modal') + ' ' + byId('model-selector-button')
  await actions.wait(control, trigger, { visible: true, text: name })
  const menu = await openModelOptions(control, actions, trigger)
  const selected =
    menu + ' [data-control-value=' + JSON.stringify(selection) + '][aria-checked="true"]'
  await actions.wait(control, selected, { visible: true, timeoutMs: 5000 })
  await control.command('press', 'body', { key: 'Escape' })
  await actions.wait(control, menu, { visible: false })
}

export async function choosePersonalModel(
  control,
  { click, wait, capture },
  owner,
  prefix = 'recipient'
) {
  // The sharing story creates a personal and a group model with identical names.
  const name = 'review-model-' + process.pid
  const id = JSON.stringify(['codex', 'cloud', 'user', 'default', owner, name])
  const option = '[data-testid=' + JSON.stringify('model-option-' + id) + ']'
  const menu = await openModelOptions(control, { click, wait }, byId('issue-run-model'))
  await wait(control, option, {})
  await control.command('scrollIntoView', option)
  await capture(prefix + '-personal-model-options')
  await control.command('clickWhenEnabled', option, { visible: true })
  await wait(control, option + '[aria-checked="true"]', { visible: true })
  const selection = await control.command('getAttribute', option, { value: 'data-control-value' })
  assert.ok(selection, 'The selected personal model must have a scoped selection key')
  await control.command('press', 'body', { key: 'Escape' })
  await wait(control, menu, { visible: false })
  await wait(control, byId('issue-run-model'), { visible: true, text: name })
  await capture(prefix + '-personal-model-selected')
  return { name, selection }
}

// Repeat in one composer, then re-open the same Issue after each permission change.
async function verifyRecipientRuns(control, actions) {
  const { click, wait, capture, request, story, deviceEnvironment } = actions
  const { supplied, name } = story
  const title = 'Review the current project status ' + process.pid
  await control.command('fill', byId('independent-issue-title'), { value: title })
  await wait(control, byId('independent-issue-save') + ':enabled', { visible: true })
  await capture('recipient-issue-ready')
  await click(control, 'independent-issue-save')
  await wait(control, byId('independent-issue-actions'), { visible: true })
  await capture('recipient-issue-created')
  const { items } = await request('/api/v1/personal-issues?scope=created')
  const issue = items.find(item => item.title === title)
  assert.ok(issue?.id, 'The delegated Issue must belong to the recipient')
  const input = byId('issue-agent-run-input')
  const send = byId('issue-agent-run-send')
  const receipt = byId('issue-agent-run-receipt')
  let previous
  async function open(label) {
    await openIssueLinkedTasks(control, target => `${byId('independent-issue-dialog')} ${target}`)
    await click(control, 'cloud-todo-create-task')
    await wait(control, input, { visible: true })
    if (previous) {
      await wait(control, receipt + '[data-run-id="' + previous + '"][data-status="completed"]', {
        visible: true,
        timeoutMs: 5000,
      })
      assert.equal(
        await control.command('getText', receipt + ' p'),
        PLUGIN_REFINEMENT_COMPLETION_TEXT
      )
    }
    await capture(label)
  }
  async function close(label) {
    await click(control, 'ai-chat-modal-close')
    await wait(control, input, { visible: false })
    await capture(label)
  }
  async function sendTurn(turn) {
    await control.command('fill', input, { value: PLUGIN_REFINEMENT_PROMPT })
    await wait(control, send + ':enabled', { visible: true })
    await capture('recipient-task-ready-' + turn)
    await click(control, 'issue-agent-run-send')
    const fresh =
      receipt + '[data-run-id]' + (previous ? ':not([data-run-id="' + previous + '"])' : '')
    await wait(control, fresh, { visible: true, timeoutMs: MODEL_REQUEST_TIMEOUT_MS })
    const id = await control.command('getAttribute', fresh, { value: 'data-run-id' })
    assert.match(id, /^[a-f0-9-]{36}$/i)
    assert.notEqual(id, previous)
    await capture('recipient-task-submitted-' + turn)
    await wait(control, fresh + ':not([data-status="running"])', {
      visible: true,
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
    })
    await capture('recipient-task-result-' + turn)
    assert.equal(
      await control.command('getAttribute', fresh, { value: 'data-status' }),
      'completed'
    )
    assert.equal(await control.command('getText', fresh + ' p'), PLUGIN_REFINEMENT_COMPLETION_TEXT)
    const runs = '/api/v1/personal-issues/' + issue.id + '/agents/' + supplied + '/runs/'
    assert.deepEqual(await request(runs + id), {
      run_id: id,
      status: 'completed',
      output: PLUGIN_REFINEMENT_COMPLETION_TEXT,
    })
    previous = id
  }
  await open('recipient-task-open')
  for (const turn of [1, 2]) {
    await wait(control, byId('issue-run-model-readonly'), { visible: true, text: name })
    await wait(control, byId('issue-run-device'), { visible: true, text: '当前设备' })
    await sendTurn(turn)
  }
  await close('recipient-task-closed')
  const withdrawModel = await story.startPeer(deviceEnvironment)
  const peer = byId('issue-run-device-readonly')
  await open('recipient-both-open')
  await wait(control, peer, { visible: true, text: 'provider-' + process.pid })
  await wait(control, byId('issue-run-model-readonly'), { visible: true, text: name })
  await actions.absent('issue-run-device')
  await actions.absent('issue-run-model')
  // A recipient can independently replace both offers without modifying the sharing grant.
  await click(control, 'issue-run-device-source')
  await wait(control, byId('issue-run-device'), {
    visible: true,
    text: '当前设备',
    timeoutMs: 5000,
  })
  await click(control, 'issue-run-model-source')
  await choosePersonalModel(control, actions, story.recipient, 'recipient-own-resources')
  await sendTurn('own-resources')
  await click(control, 'issue-run-model-source')
  await wait(control, byId('issue-run-model-readonly'), {
    visible: true,
    text: name,
    timeoutMs: 5000,
  })
  await click(control, 'issue-run-device-source')
  await wait(control, peer, { visible: true, text: 'provider-' + process.pid, timeoutMs: 5000 })
  await sendTurn(3)
  await close('recipient-both-closed')
  await withdrawModel()
  await open('recipient-device-only-open')
  await wait(control, peer, { visible: true, text: 'provider-' + process.pid })
  await actions.absent('issue-run-device')
  await actions.absent('issue-run-model-readonly')
  await choosePersonalModel(control, actions, story.recipient)
  await sendTurn(4)
  await close('recipient-device-only-closed')
  await verifyInboxHistory(control, actions, issue.id, previous)
}

async function verifyInboxHistory(control, { click, wait, story, request }, issueId, previous) {
  const address = await story.publishInbox()
  const contact = 'issue-contact-agent-' + story.supplied
  await click(control, contact)
  const result = byId('issue-agent-result')
  const completed = id => result + '[data-status="completed"][data-run-id="' + id + '"]'
  await wait(control, completed(previous), { visible: true })
  await wait(control, byId('issue-run-device') + ':enabled', { visible: true })
  await click(control, 'issue-run-device')
  await wait(control, '[role="listbox"]', { visible: true })
  await control.command('clickElementWithText', '[role="listbox"] [role="option"]', {
    text: 'provider-' + process.pid,
    visible: true,
    timeoutMs: 5000,
  })
  await wait(control, '[role="listbox"]', { visible: false })
  await control.command('fill', byId('issue-agent-message'), { value: PLUGIN_REFINEMENT_PROMPT })
  await click(control, 'issue-agent-send')
  const fresh = result + '[data-run-id]:not([data-run-id="' + previous + '"])'
  await wait(control, fresh + '[data-status]:not([data-status="running"])', {
    visible: true,
    timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
  })
  const run = await control.command('getAttribute', fresh, { value: 'data-run-id' })
  assert.equal(
    await control.command('getAttribute', fresh, { value: 'data-status' }),
    'completed',
    'Expected a completed inbox delivery for run ' + run
  )
  assert.equal(await control.command('getText', fresh + ' p'), PLUGIN_REFINEMENT_COMPLETION_TEXT)
  const latest = await request(
    '/api/v1/personal-issues/' + issueId + '/agents/' + story.supplied + '/runs?history=true'
  )
  assert.equal(latest.run_id, run)
  assert.equal(latest.instance_id, address)
  assert.equal(latest.previous_receipt_id, previous)
  assert.equal(latest.previous_run_id, null)
  await click(control, 'issue-agent-previous')
  await wait(control, completed(previous), { visible: true })
  await click(control, 'issue-agent-latest')
  await wait(control, completed(latest.run_id), { visible: true })
  await click(control, contact)
}

export async function verifyRecipientStory(
  control,
  { story, click, wait, capture, request, deviceEnvironment, project }
) {
  const { definition, supplied, name } = story
  const visible = (id, text) => wait(control, byId(id), { visible: true, ...(text && { text }) })
  const card = id => 'collaboration-agents-row-' + id
  const absent = async id =>
    assert.equal(
      Number(await control.command('getElementCount', byId(id))),
      0,
      id + ' must be absent'
    )
  const filter = async (key, pressed) => {
    const id = 'collaboration-agents-filter-' + key
    await click(control, id)
    await wait(control, byId(id) + `[aria-pressed="${pressed}"]`, { visible: true })
  }
  await click(control, 'collaboration-agent-profile-back')
  await visible('collaboration-agents-scope-shared')
  await capture('recipient-market')
  await click(control, 'collaboration-agents-scope-shared')
  await visible('collaboration-agents-panel-shared')
  await visible(card(definition))
  await visible(card(supplied))
  await capture('recipient-shared')
  await filter('model', true)
  await visible(card(supplied))
  await absent(card(definition))
  await capture('recipient-model-only')
  await filter('device', true)
  await absent(card(supplied))
  await absent(card(definition))
  await capture('recipient-intersection')
  await filter('device', false)
  await visible(card(supplied))
  await capture('recipient-model-restored')
  await click(control, 'collaboration-agents-profile-' + supplied)
  await visible('collaboration-agent-profile-delegate-' + supplied)
  await absent('collaboration-agent-profile-manage-' + supplied)
  await capture('recipient-details')
  await story.verifyInvitation(control, click, wait, project)
  await click(control, 'collaboration-agent-profile-delegate-' + supplied)
  await visible('issue-run-model-readonly', name)
  await visible('issue-run-device')
  await absent('issue-run-model')
  await absent('issue-run-device-readonly')
  await capture('recipient-delegate')
  await click(control, 'issue-run-device')
  await wait(control, '[role="listbox"]', { visible: true })
  await capture('recipient-choose-device')
  await control.command('clickElementWithText', '[role="listbox"] [role="option"]', {
    text: '当前设备',
    visible: true,
    timeoutMs: 5000,
  })
  await wait(control, '[role="listbox"]', { visible: false })
  await visible('issue-run-model-readonly', name)
  await visible('issue-run-device', '当前设备')
  await capture('recipient-device-selected')
  await verifyRecipientRuns(control, {
    click,
    wait,
    capture,
    request,
    story,
    deviceEnvironment,
    absent,
  })
  await click(control, 'independent-issue-close')
  await wait(control, byId('independent-issue-dialog'), { visible: false })
  await capture('recipient-back')
}

async function createParticipants(request, cloud) {
  const createUser = name =>
    request(
      '/api/admin/users',
      'POST',
      {
        user_name: name,
        password: 'personal-issues-e2e-only',
        role: 'user',
        auth_source: 'password',
      },
      cloud.authToken,
      201
    )
  const participant = await createUser(`personal-participant-${process.pid}`)
  const outsider = await createUser(`personal-outsider-${process.pid}`)
  const login = async user => {
    const result = await request('/api/auth/login', 'POST', {
      user_name: user.user_name,
      password: 'personal-issues-e2e-only',
    })
    assert.ok(result.access_token)
    return result.access_token
  }
  const participantToken = await login(participant)
  const outsiderToken = await login(outsider)
  const offers = await prepareSharingStory(
    request,
    participant,
    participantToken,
    cloud.modelServerUrl
  )
  return { participant, participantToken, outsiderToken, offers }
}
export async function prepareIssueActors(request, cloud) {
  const { participant, participantToken, outsiderToken, offers } = await createParticipants(
    request,
    cloud
  )
  const project = await request(
    '/api/v1/cloud-projects',
    'POST',
    {
      name: `Association target ${process.pid}`,
      task_provider: 'local',
      visibility: 'private',
    },
    cloud.authToken,
    201
  )
  const bot = await request(
    '/api/bots',
    'POST',
    {
      name: `personal-issue-bot-${process.pid}`,
      shell_name: 'Codex',
      namespace: 'default',
      agent_config: { bind_model: 'desktop-e2e-cloud-responses', bind_model_type: 'public' },
      system_prompt: 'Handle the invited Issue when explicitly requested.',
    },
    cloud.authToken,
    201
  )
  const createAgent = (name, botId = bot.id, token = cloud.authToken) =>
    request(
      '/api/teams',
      'POST',
      {
        name,
        workflow: { mode: 'solo', leader_bot_id: botId },
        bots: [{ bot_id: botId, role: 'leader', bot_prompt: '' }],
        namespace: 'default',
        bind_mode: ['task'],
        requires_workspace: false,
        is_active: true,
      },
      token,
      201
    )
  const agent = await createAgent(`personal-issue-agent-${process.pid}`)
  const reviewer = await createAgent(`personal-issue-reviewer-${process.pid}`)
  const leader = { kind: 'agent', id: String(reviewer.id), name: reviewer.name }
  await request(
    `/api/v1/workspaces/${project.workspace_id}/agents`,
    'POST',
    { team_id: reviewer.id },
    cloud.authToken,
    201
  )
  const owner = await request('/api/users/me')
  const recipientStory = await prepareRecipientStory({
    request,
    createAgent,
    token: participantToken,
    recipient: owner.id,
    modelServerUrl: cloud.modelServerUrl,
  })
  return {
    participant,
    participantToken,
    outsiderToken,
    offers,
    project,
    agent,
    owner,
    recipientStory,
    async createDeviceAgent(device) {
      const name = `personal-device-reviewer-${process.pid}`
      const worker = await request(
        '/api/bots',
        'POST',
        {
          name,
          shell_name: 'Codex',
          namespace: 'default',
          execution_policy: { mode: 'fixed', environment_id: String(device.id) },
          model_policy: { mode: 'user_select' },
          agent_config: {},
          system_prompt: 'Review a task on the selected device.',
        },
        cloud.authToken,
        201
      )
      return createAgent(name, worker.id)
    },
    leader,
  }
}

export async function enableIssueDevice(
  control,
  deviceEnvironment,
  wait,
  captureScreenshot,
  workbenchReadyTimeoutMs
) {
  const sharingDevice = await deviceEnvironment.waitForConnectedAppDevice()
  // Device consent is local to this isolated installation and separate from agent grants.
  await control.command('navigate', 'body', { value: '/settings/connections' })
  const consent = '[data-testid="remote-task-access-toggle"]'
  await wait(control, consent + '[aria-checked="false"]', { visible: true })
  await captureScreenshot(control, 'device-consent-before.png')
  await control.command('clickWhenEnabled', consent)
  await waitForValue(
    () => deviceEnvironment.devices(),
    devices =>
      devices.some(
        device =>
          device.id === sharingDevice.id &&
          device.runtime_features?.remoteTaskAccess?.enabled === true &&
          device.runtime_features?.remoteTaskAccess?.taskCreation === true
      ),
    'Device owner consent must reach the inventory before sharing the device',
    workbenchReadyTimeoutMs
  )
  await captureScreenshot(control, 'device-consent-after.png')
  await control.command('navigate', 'body', { value: '/' })
  return sharingDevice
}
