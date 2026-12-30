import assert from 'node:assert/strict'
import {
  MODEL_API_KEY,
  MODEL_REQUEST_TIMEOUT_MS,
  PLUGIN_REFINEMENT_PROMPT,
  PLUGIN_REFINEMENT_COMPLETION_TEXT,
} from './shared.mjs'
import { waitForValue } from './wait.mjs'
import { checkCloudDefinition } from './workspace-agent-setup.mjs'

const byId = id => `[data-testid="${id}"]`
const base = '/api/v1/collaboration-agents'
const market = '/api/v1/resources?catalog=agents'

export function seedStoryModel(request, modelServerUrl, name, namespace, token) {
  return request(
    `/api/v1/namespaces/${namespace}/models`,
    'POST',
    {
      kind: 'Model',
      metadata: { name, namespace },
      spec: {
        protocol: 'openai-responses',
        apiFormat: 'responses',
        modelType: 'llm',
        isWeworkAvailable: true,
        modelConfig: {
          env: {
            model: 'openai',
            model_id: name,
            api_key: MODEL_API_KEY,
            base_url: new URL('/v1', modelServerUrl).href,
          },
        },
      },
    },
    token,
    201
  )
}

// Groups must exist before the workbench loads the creator's save locations.
export async function prepareSharingStory(request, participant, participantToken, modelServerUrl) {
  const name = `review-model-${process.pid}`
  const group = await request(
    '/api/groups',
    'POST',
    { name: `agent-readers-${process.pid}` },
    undefined,
    201
  )
  await request(
    `/api/groups/${group.name}/members`,
    'POST',
    { user_id: participant.id, role: 'Maintainer' },
    undefined,
    201
  )
  // The same label must never conflate a private and a group-owned resource.
  const seed = (namespace, token) => seedStoryModel(request, modelServerUrl, name, namespace, token)
  await seed('default')
  await seed(group.name, participantToken)
  const path = base + '/resource-options?namespace=' + group.name
  const inventory = await request(path)
  const model = namespace =>
    inventory.models.find(row => row.namespace === namespace && row.name === name)?.id
  const personal = model('default')
  const shared = model(group.name)
  assert.ok(
    personal && shared && personal !== shared,
    `Group owner must be able to distinguish both offers: ${JSON.stringify(inventory.models)}`
  )
  const reader = await request(path, 'GET', undefined, participantToken)
  assert.ok(
    !reader.models.some(row => [shared, personal].includes(row.id)),
    'Creating a group model does not grant onward sharing rights'
  )
  return { group, personal, shared }
}

export function sharingSteps(control, { click, wait, captureScreenshot }) {
  let index = 0
  const capture = name =>
    captureScreenshot(
      control,
      'agent-sharing-' + String(++index).padStart(2, '0') + '-' + name + '.png'
    )
  async function select(field, id, description) {
    const option = field + '-option-' + (id || 'empty')
    await wait(control, byId(field), { visible: true })
    await control.command('focus', byId(field))
    await control.command('pointerClick', byId(field))
    await wait(control, byId(option), { visible: true })
    await capture(description + '-options')
    await control.command('clickWhenEnabled', byId(option), { visible: true })
    await wait(control, byId(field) + `[data-value="${id}"]`, { visible: true })
    await wait(control, byId(field) + '[aria-expanded="false"]', { visible: true })
    await capture(description)
  }
  return { capture, select }
}

// The recipient can use both offers for one Issue without acquiring the owner's device.
async function verifyRecipientRun(
  teamId,
  { request, participant, participantToken, outsiderToken }
) {
  const recipient = (path, method = 'GET', body, status = 200) =>
    request(path, method, body, participantToken, status)
  const route = base + '/' + teamId + '/routing'
  const { offered_device: device, offered_model: model } = await recipient(route)
  for (const offer of [device, model]) {
    assert.deepEqual(Object.keys(offer).sort(), ['grant_id', 'name'])
    assert.match(offer.grant_id, /^[1-9]\d*$/)
  }
  assert.notEqual(device.grant_id, model.grant_id)
  const issue = await recipient('/api/v1/personal-issues', 'POST', {
    title: 'Review project status ' + process.pid,
    resource_participants: [{ kind: 'agent', id: teamId }],
  })
  assert.equal(issue.creator_id, participant.id)
  const runs = '/api/v1/personal-issues/' + issue.id + '/agents/' + teamId + '/runs'
  // Reuse the server's deterministic single-turn Responses exchange.
  const body = {
    message: PLUGIN_REFINEMENT_PROMPT,
    device_grant_id: device.grant_id,
    model_grant_id: model.grant_id,
  }
  await recipient(runs, 'POST', { ...body, model_grant_id: device.grant_id }, 422)
  const run = await recipient(runs, 'POST', body)
  assert.equal(run.status, 'running')
  const receipt = runs + '/' + run.run_id
  const result = await waitForValue(
    () => recipient(receipt),
    row => row.status !== 'running',
    'The recipient must receive the shared agent reply on their independent Issue',
    MODEL_REQUEST_TIMEOUT_MS
  )
  assert.deepEqual(result, {
    run_id: run.run_id,
    status: 'completed',
    output: PLUGIN_REFINEMENT_COMPLETION_TEXT,
  })
  for (const token of [undefined, outsiderToken]) {
    await request(receipt, 'GET', undefined, token, 404)
  }
  return async () => {
    await recipient(route, 'GET', undefined, 404)
    await recipient(runs, 'POST', body, 404)
  }
}

export async function verifyGroupCreation(control, { click, wait, sharing }) {
  const {
    request,
    participant,
    participantToken,
    outsiderToken,
    group,
    shared,
    personal,
    device,
    select,
    capture,
    uiTimeoutMs,
  } = sharing
  const name = 'Group review ' + process.pid
  const target = 'user-' + participant.id
  const field = key => 'agent-access-' + key + '-' + target
  const openAccess = async () => {
    await click(control, 'agent-studio-tab-access')
    await wait(control, byId('agent-access-owner'), { visible: true })
  }
  const basics = async () => {
    await click(control, 'agent-studio-tab-basics')
    await wait(control, byId('wework-agent-owner'), { visible: true })
    await capture('back-to-basics')
  }
  await checkCloudDefinition(control, uiTimeoutMs)
  await control.command('fill', byId('wework-agent-display-name'), { value: name })
  await capture('name')
  await select('wework-agent-owner', group.name, 'group-owner')
  await openAccess()
  await capture('draft-private')
  await click(control, 'agent-access-selected')
  await wait(control, byId('agent-access-search'), { visible: true })
  await capture('specify-members')
  await control.command('fill', byId('agent-access-search'), { value: participant.user_name })
  const add = 'agent-access-add-' + target
  await wait(control, byId(add), { visible: true })
  await capture('search-user')
  await click(control, add)
  await wait(control, byId(field('device_id')) + '[data-value=""]', { visible: true })
  await capture('definition-only')
  await select(field('device_id'), device, 'personal-device')
  await select(field('model_id'), shared, 'group-model')
  await basics()
  await select('wework-agent-owner', 'default', 'change-owner')
  await openAccess()
  await wait(control, byId(field('device_id')) + `[data-value="${device}"]`, { visible: true })
  await wait(control, byId(field('model_id')) + '[data-value=""]', { visible: true })
  await capture('group-offer-cleared')
  await click(control, field('model_id'))
  await wait(control, byId(field('model_id') + '-option-' + personal), { visible: true })
  assert.equal(
    Number(await control.command('getElementCount', byId(field('model_id') + '-option-' + shared))),
    0
  )
  await capture('personal-models-only')
  await click(control, field('model_id') + '-option-empty')
  await wait(control, byId(field('model_id') + '-menu'), { visible: false })
  await capture('model-unset')
  await basics()
  await select('wework-agent-owner', group.name, 'restore-group')
  await openAccess()
  await wait(control, byId(field('model_id')) + '[data-value=""]', { visible: true })
  await capture('no-implicit-regrant')
  await select(field('model_id'), shared, 'offer-group-model')
  await click(control, 'wework-agent-resource-create')
  await wait(control, byId('agent-access-save'), { visible: true })
  await wait(control, byId(field('model_id')) + `[data-value="${shared}"]`, { visible: true })
  await capture('saved-group-agent')
  const lookup = async token =>
    (await request(market, 'GET', undefined, token)).agents.find(row => row.name === name)
  const created = await lookup(participantToken)
  assert.ok(created?.can_delegate && created.has_fixed_device && created.has_fixed_model)
  assert.equal(await lookup(outsiderToken), undefined)
  assert.notEqual(created.owner_id, String(participant.id))
  const team = await request('/api/teams/' + created.team_id)
  assert.equal(team.namespace, group.name)
  assert.equal(team.bots[0].bot.execution_policy.mode, 'user_select')
  assert.equal(team.bots[0].bot.model_policy.mode, 'user_select')
  const endpoint = base + '/' + created.team_id + '/access'
  const { items } = await request(endpoint)
  assert.equal(items.length, 1)
  assert.equal(items[0].device_id, device)
  assert.equal(items[0].model_id, shared)
  const verifyRevoked = await verifyRecipientRun(created.team_id, sharing)
  await click(control, field('remove'))
  await wait(control, byId(field('remove')), { visible: false })
  await capture('remove-recipient')
  await click(control, 'agent-access-save')
  await wait(control, byId('agent-access-panel') + ' [role="status"]', { visible: true })
  assert.equal(await lookup(participantToken), undefined)
  await verifyRevoked()
  await capture('group-grant-revoked')
}

export async function verifyMarketAccess(agent, sharing, device, model) {
  const { participantToken, outsiderToken, request } = sharing
  const entry = async token =>
    (await request(market, 'GET', undefined, token)).agents.find(item => item.team_id === agent.id)
  const row = await entry(participantToken)
  assert.ok(row?.can_delegate)
  assert.equal(row.has_fixed_device, device)
  assert.equal(row.has_fixed_model, model)
  assert.equal(await entry(outsiderToken), undefined)
}

export async function verifyEveryone(control, agent, sharing, { click, wait, save }) {
  const { request, capture, outsiderToken, select, device, personal } = sharing
  const key = 'everyone-all'
  const endpoint = base + '/' + agent.id
  const entry = async () =>
    (await request(market, 'GET', undefined, outsiderToken)).agents.find(
      item => item.team_id === agent.id
    )
  const verify = async (device, model) => {
    const row = await entry()
    assert.equal(row?.can_delegate, true)
    assert.equal(row.can_maintain, false)
    assert.equal(row.has_fixed_device, device)
    assert.equal(row.has_fixed_model, model)
  }
  await click(control, 'agent-access-selected')
  await wait(control, byId('agent-access-add-' + key), { visible: true })
  await capture('everyone-picker')
  await click(control, 'agent-access-add-' + key)
  const field = type => 'agent-access-' + type + '_id-' + key
  for (const type of ['device', 'model']) {
    await wait(control, byId(field(type)) + '[data-value=""]', { visible: true })
  }
  await capture('everyone-definition-only')
  await save()
  await verify(false, false)
  await request(endpoint + '/access', 'GET', undefined, outsiderToken, 404)
  await request(endpoint + '/profile', 'GET', undefined, outsiderToken, 404)
  await select(field('device'), device, 'everyone-device')
  await save()
  await verify(true, false)
  await select(field('model'), personal, 'everyone-model')
  await save()
  await verify(true, true)
  await click(control, 'agent-access-remove-' + key)
  await capture('everyone-remove')
  await save()
  assert.equal(
    await entry(),
    undefined,
    'Removing everyone must revoke discovery for an unrelated account'
  )
}
