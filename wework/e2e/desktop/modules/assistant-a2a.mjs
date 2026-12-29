import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { client, endpoint, waitForReceipt } from './a2a-client.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { modelMessageText } from './response-protocol.mjs'
import { CLOUD_PUBLIC_MODEL_NAME } from './shared.mjs'
import { waitForValue } from './wait.mjs'

const greeting = '你好，我是评审小组的林青。'
const greetingReply = '林青你好，很高兴认识你。'
const followUp = [
  { text: '请把我刚才的问候翻译成指定语言。' },
  { data: { language: 'English', history: [], targets: [] } },
]
const translation = [
  { text: 'Hello, I am Lin Qing from the review group.' },
  { data: { language: 'English' } },
]
const evidenceQuestion = 'A2A_SELECT_PUBLISHED_REVIEW'

// Only the upstream model is scripted. Message data cannot change routing or history.
export function recipientDecision(body, input) {
  if (![greeting, followUp[0].text, evidenceQuestion].some(text => input.includes(text)))
    return null
  assert.equal(body.model, 'desktop-e2e-public-upstream-model')
  assert.deepEqual(body.tools ?? [], [])
  assert.equal(body.input.length, 1)
  const turn = JSON.parse(modelMessageText(body.input[0]))
  if (turn.message === evidenceQuestion) {
    assert.ok(input.includes('Published review'))
    assert.equal(turn.history, undefined)
    return { selected: [0] }
  }
  if (turn.message === greeting) {
    assert.deepEqual(turn, { message: greeting, history: [] })
    return { answer: greetingReply }
  }
  assert.deepEqual(turn, {
    message: followUp,
    history: [{ question: greeting, answer: greetingReply }],
  })
  return { answer: translation }
}

// The group owner can read the member's published work, never their private chat.
async function prepareGroupOwner(cloud, member) {
  const admin = client(cloud)
  const credentials = { user_name: 'reviewer-' + process.pid, password: randomUUID() }
  const user = await admin.request(
    '/api/admin/users',
    'POST',
    {
      ...credentials,
      role: 'user',
      auth_source: 'password',
    },
    201
  )
  const login = await admin.request('/api/auth/login', 'POST', credentials)
  const sender = client({ backendUrl: cloud.backendUrl, authToken: login.access_token })
  const groupName = 'review-' + process.pid
  await cloud.executeDatabaseTransaction([
    {
      sql: `INSERT INTO namespace(name,display_name,owner_user_id,visibility,description,level,is_active)
           VALUES (%s,%s,%s,'private','','group',TRUE)`,
      params: [groupName, groupName, user.id],
    },
    { sql: 'SET @review_group=LAST_INSERT_ID()' },
    {
      sql: `INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,\`role\`,status,invited_by_user_id,requested_at,created_at,updated_at)
           VALUES ('Namespace',@review_group,'user',%s,'Owner','approved',%s,NOW(),NOW(),NOW()),
                  ('Namespace',@review_group,'user',%s,'Developer','approved',%s,NOW(),NOW(),NOW())`,
      params: [String(user.id), user.id, String(member), user.id],
    },
    {
      sql: `INSERT INTO kinds(user_id,kind,name,namespace,is_active,json,created_at,updated_at)
           VALUES (%s,'KnowledgeBase','reviews','default',TRUE,JSON_OBJECT(),NOW(),NOW())`,
      params: [member],
    },
    { sql: 'SET @reviews=LAST_INSERT_ID()' },
    {
      sql: `INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,\`role\`,status,invited_by_user_id,requested_at,created_at,updated_at)
          VALUES ('KnowledgeBase',@reviews,'user',%s,'Reporter','approved',%s,NOW(),NOW(),NOW())`,
      params: [String(user.id), member],
    },
    {
      sql: `INSERT INTO knowledge_documents(kind_id,attachment_id,name,file_extension,file_size,status,user_id,is_active,index_status,index_generation,splitter_config,source_type,source_config,origin,folder_id,created_at,updated_at)
          VALUES (@reviews,0,'Published review','txt',1,'enabled',%s,TRUE,'success',1,JSON_OBJECT(),'text',JSON_OBJECT(),'user',0,NOW(),NOW())`,
      params: [member],
    },
  ])
  const groups = await sender.request(endpoint + '/cards?groups=true')
  const { groupId } = groups.items.find(item => item.name === groupName)
  const cards = await sender.request(endpoint + '/cards?groupId=' + groupId)
  const { address, userId } = cards.items.find(item => item.userId === String(member))
  assert.ok(address)
  assert.equal(cards.sharedSources, undefined)
  return { sender, target: { kind: 'assistant', groupId, userId, address } }
}

function messageTo(target, parts, contextId) {
  return {
    message: {
      messageId: randomUUID(),
      contextId,
      role: 'ROLE_USER',
      parts: [...parts, { data: { deviceId: 'group-owner', targets: [target] } }],
    },
  }
}

async function verifyMemberExchange({ rpc, request }, target) {
  let contextId
  for (const [round, parts, answer] of [
    ['member greeting', [{ text: greeting }], greetingReply],
    ['structured follow-up', followUp, translation],
  ]) {
    const accepted = await rpc('SendMessage', messageTo(target, parts, contextId))
    const receipt = await waitForReceipt(rpc, accepted, round)
    assert.equal(receipt.status.state, 'TASK_STATE_COMPLETED', round)
    assert.ok(receipt.contextId)
    if (contextId) assert.equal(receipt.contextId, contextId)
    contextId = receipt.contextId
    const [result] = receipt.artifacts[0].parts[0].data.results
    assert.equal(result.address, target.address)
    assert.deepEqual(result.answer, answer)
    assert.equal(result.items, undefined)
  }

  const sources = await request(endpoint + '/cards?sources=true')
  const { knowledgeBaseId } = sources.items.find(item => item.name === 'reviews')
  const capability = {
    kind: 'publishedReferences',
    source: { knowledgeBaseId },
    start: new Date(Date.now() - 86400000).toISOString(),
    end: new Date(Date.now() + 86400000).toISOString(),
  }
  const query = id => messageTo({ ...target, capability }, [{ text: evidenceQuestion }], id)
  await rpc('SendMessage', query(contextId), 404)
  const accepted = await rpc('SendMessage', query())
  const receipt = await waitForReceipt(rpc, accepted, 'published references')
  assert.equal(receipt.status.state, 'TASK_STATE_COMPLETED')
  assert.notEqual(receipt.contextId, contextId)
  const [result] = receipt.artifacts[0].parts[0].data.results
  assert.deepEqual(
    result.items.map(item => item.title),
    ['Published review']
  )
  assert.equal(result.answer, undefined)
  console.log(
    '[desktop-e2e] A2A member greeting, multipart follow-up and reference isolation passed'
  )
}

export async function verifyRecipientInference(control, cloud, timeoutMs) {
  const { id: userId } = await client(cloud).request('/api/users/me')
  const { sender, target } = await prepareGroupOwner(cloud, userId)
  const rpc = (method, params) => requestExecutor(control, method, params, timeoutMs)
  const settings = await rpc('runtime.stand_in.personal.get', { userId })
  const model = {
    runtime: 'codex',
    source: 'cloud',
    provider: 'cloud_gateway',
    model_id: CLOUD_PUBLIC_MODEL_NAME,
    cloud_model: {
      name: CLOUD_PUBLIC_MODEL_NAME,
      type: 'public',
      namespace: 'default',
      resource_user_id: 0,
    },
  }
  const device = await cloud.waitForConnectedAppDevice()
  const toggle = '[data-testid="remote-task-access-toggle"]'
  await control.command('navigate', 'body', { value: '/settings/connections' })
  await control.command('waitFor', toggle, { visible: true, timeoutMs })
  const enable = !device.runtime_features?.remoteTaskAccess?.enabled
  if (enable)
    await control.command('clickWhenEnabled', toggle + '[aria-checked="false"]', { timeoutMs })
  try {
    await waitForValue(
      () => cloud.devices(),
      rows => rows.some(d => d.id === device.id && d.runtime_features?.remoteTaskAccess?.enabled),
      'Recipient must accept remote tasks',
      timeoutMs
    )
    await rpc('runtime.stand_in.personal.save', {
      userId,
      settings: { ...settings, primary: { ...settings.primary, model, modelOptions: {} } },
    })
    await verifyMemberExchange(sender, target)
  } finally {
    if (enable)
      await control.command('clickWhenEnabled', toggle + '[aria-checked="true"]', { timeoutMs })
    const latest = await rpc('runtime.stand_in.personal.get', { userId })
    await rpc('runtime.stand_in.personal.save', {
      userId,
      settings: { ...latest, primary: settings.primary },
    })
  }
}
