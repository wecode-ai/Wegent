import assert from 'node:assert/strict'
import test from 'node:test'
import { activeAccountIdentity } from './delegated-reads.js'
import { createProvider, normalizeMessages } from './provider.js'
const conversation = (id, direct, sender) => ({
  openConversationId: id,
  singleChat: direct,
  messages: [
    {
      senderOpenDingTalkId: sender,
      content: 'Review this',
      openMessageId: `${id}:${sender}`,
      createTime: '2026-10-23 12:00:00',
    },
  ],
})

test('DingTalk collection preserves the host read classification without provider-specific retries', async () => {
  for (const code of [
    'connection_cli_request_unavailable',
    'connector_auth_required',
    'connection_cli_failed',
    'dingtalk_response_invalid',
    'forbidden',
  ]) {
    const failure = Object.assign(new Error('Read failed'), {
      code,
      ...(code === 'connection_cli_request_unavailable'
        ? { retryAfterMs: 30000, providerCode: 'request_failed' }
        : {}),
    })
    const ctx = {
      cli: {
        callTool: async () => {
          throw failure
        },
      },
    }
    const provider = createProvider()
    await assert.rejects(
      provider.collect(ctx, {
        source: {
          id: 'group',
          profile: 'account',
          kind: 'group',
          enabledAfter: '2026-10-01T00:00:00Z',
        },
        checkpoint: {},
      }),
      error => {
        assert.equal(error, failure)
        return true
      }
    )
  }
})

test('preserves group and sender boundaries and excludes automated self replies', () => {
  const response = {
    result: {
      conversationMessagesList: [
        conversation('selected', false, 'alice'),
        conversation('other', false, 'alice'),
        conversation('selected', false, 'me'),
        conversation('dm-a', true, 'alice'),
        conversation('dm-b', true, 'bob'),
      ],
    },
  }
  const group = normalizeMessages({ kind: 'group', id: 'selected' }, response, 'me')
  assert.equal(group.length, 1)
  assert.equal(group[0].conversationId, 'selected')
  const direct = normalizeMessages({ kind: 'direct', id: 'alice' }, response, 'me')
  assert.equal(direct.length, 1)
  assert.equal(direct[0].conversationId, 'dm-a')
  const manual = conversation('selected', false, 'me')
  manual.messages[0].sendType = 'user'
  const automated = structuredClone(manual)
  automated.messages[0].messageAiSendFlag = 'DWS'
  assert.equal(
    normalizeMessages(
      { kind: 'group', id: 'selected' },
      { result: { conversationMessagesList: [manual, automated] } },
      'me'
    ).length,
    1
  )
})

test('collection preserves each original send timestamp and rejects invalid timestamps', () => {
  const group = conversation('selected', false, 'alice')
  group.messages.push({
    ...group.messages[0],
    openMessageId: 'second',
    createTime: '2026-10-23T12:00:01.123456+08:00',
  })
  const source = { kind: 'group', id: 'selected' }
  const response = { result: { conversationMessagesList: [group] } }
  assert.deepEqual(
    normalizeMessages(source, response, 'own').map(message => message.at),
    group.messages.map(message => message.createTime)
  )
  group.messages[1].createTime = 'invalid'
  assert.throws(() => normalizeMessages(source, response, 'own'), {
    code: 'dingtalk_response_invalid',
  })
})

test('accepts successful empty pages and rejects incomplete provider responses', () => {
  assert.deepEqual(
    normalizeMessages(
      { kind: 'group', id: 'selected' },
      { success: true, result: { hasMore: false, nextCursor: '0' } },
      'me'
    ),
    []
  )
  for (const response of [
    { success: false },
    { success: true, result: { hasMore: true, nextCursor: 'next' } },
    {
      result: {
        conversationMessagesList: [
          {
            openConversationId: 'selected',
            singleChat: false,
            messages: [{ senderOpenDingTalkId: 'alice' }],
          },
        ],
      },
    },
  ]) {
    assert.throws(
      () => normalizeMessages({ kind: 'group', id: 'selected' }, response, 'me'),
      error => error.code === 'dingtalk_response_invalid'
    )
  }
})

test('keeps the collection window while paging and never advances a stalled cursor', async () => {
  let stalled = false
  const calls = []
  const ctx = {
    cli: {
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(input)
        if (input.tool === 'listProfiles')
          return { profiles: [{ profile: 'corp:user', userName: 'Alice', userId: 'me' }] }
        if (input.tool === 'searchUsers')
          return { result: [{ userId: 'me', openDingTalkId: 'own' }] }
        return {
          result: {
            conversationMessagesList: [conversation('selected', false, 'alice')],
            hasMore: true,
            nextCursor: stalled ? '2' : '3',
          },
        }
      },
    },
  }
  const provider = createProvider()
  const source = {
    kind: 'group',
    id: 'selected',
    profile: 'corp:user',
    enabledAfter: '2026-10-01T00:00:00Z',
  }
  const checkpoint = { after: '2026-10-24T00:00:00Z', until: '2026-10-25T00:00:00Z', cursor: '2' }
  const page = await provider.collect(ctx, { source, checkpoint })
  assert.deepEqual(page.nextCheckpoint, { ...checkpoint, cursor: '3' })
  assert.deepEqual(calls.at(-1), {
    tool: 'listMentions',
    arguments: {
      group: 'selected',
      start: checkpoint.after,
      end: checkpoint.until,
      limit: '100',
      cursor: '2',
      profile: 'corp:user',
    },
  })
  stalled = true
  await assert.rejects(provider.collect(ctx, { source, checkpoint }), /cursor did not advance/)
})

test('searches resources through declared generic CLI operations and preserves pagination', async () => {
  const calls = []
  const ctx = {
    cli: {
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(input)
        if (input.tool === 'authStatus') return { authenticated: true, token_valid: true }
        if (input.tool === 'listProfiles') return { currentProfile: 'corp:user' }
        if (input.tool === 'searchGroups')
          return {
            result: {
              groups: [{ openConversationId: 'group-1', title: 'Team' }],
              hasMore: true,
              nextCursor: 'next',
            },
          }
        if (input.tool === 'searchUsers')
          return { result: [{ openDingTalkId: 'user-1', name: 'Alice' }] }
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }
  const provider = createProvider()
  const groups = await provider.listResources(ctx, { kind: 'group', query: 'Team', cursor: '2' })
  assert.equal(groups.items[0].id, 'group-1')
  assert.equal(groups.nextCursor, 'next')
  assert.deepEqual(calls.at(-1), {
    tool: 'searchGroups',
    arguments: { query: 'Team', profile: 'corp:user', cursor: '2' },
  })
  const users = await provider.listResources(ctx, { kind: 'direct', query: 'Alice' })
  assert.equal(users.items[0].id, 'user-1')
  assert.deepEqual(calls.at(-1), {
    tool: 'searchUsers',
    arguments: { query: 'Alice', profile: 'corp:user' },
  })
})

test('collects direct messages with sender filtering through the generic CLI bridge', async () => {
  const calls = []
  const ctx = {
    cli: {
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(input)
        if (input.tool === 'listProfiles')
          return { profiles: [{ profile: 'corp:user', userName: 'Me', userId: 'me' }] }
        if (input.tool === 'searchUsers')
          return { result: [{ userId: 'me', openDingTalkId: 'own' }] }
        return {
          result: {
            conversationMessagesList: [
              conversation('dm-a', true, 'alice'),
              conversation('dm-b', true, 'bob'),
            ],
            hasMore: false,
            nextCursor: '0',
          },
        }
      },
    },
  }
  const source = {
    kind: 'direct',
    id: 'alice',
    profile: 'corp:user',
    enabledAfter: '2026-10-01T00:00:00Z',
  }
  const page = await createProvider().collect(ctx, {
    source,
    checkpoint: { after: source.enabledAfter, until: '2026-10-25T00:00:00Z', cursor: '0' },
  })
  assert.equal(page.events.length, 1)
  assert.equal(page.events[0].senderId, 'alice')
  assert.equal(calls.at(-1).tool, 'searchMessages')
  assert.equal(calls.at(-1).arguments.senderIds, 'alice')
  assert.deepEqual(page.nextCheckpoint, { after: '2026-10-25T00:00:00Z', cursor: '0' })
})

test('auth and business failures never advance checkpoints or trigger a fallback', async () => {
  const source = {
    kind: 'group',
    id: 'selected',
    profile: 'corp:user',
    enabledAfter: '2026-10-01T00:00:00Z',
  }
  const checkpoint = { after: source.enabledAfter, cursor: '0' }
  for (const code of ['need_login', 'NETWORK_ERROR', 'FORBIDDEN']) {
    let calls = 0
    const ctx = {
      cli: {
        async describe() {
          return { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-local' }
        },
        async callTool() {
          calls++
          return { success: false, error: { code } }
        },
      },
    }
    const provider = createProvider()
    const status = await provider.check(ctx)
    assert.equal(status.status, code === 'need_login' ? 'auth_required' : 'error')
    await assert.rejects(provider.collect(ctx, { source, checkpoint }), {
      code: code === 'need_login' ? 'connector_auth_required' : 'dingtalk_response_invalid',
    })
    assert.deepEqual(checkpoint, { after: source.enabledAfter, cursor: '0' })
    assert.equal(calls, 2)
  }
})

test('discovers authorization identity from the exact installed dependency', async () => {
  const target = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-local' }
  const status = await createProvider().check({
    cli: {
      describe: async () => target,
      callTool: async (_alias, input) =>
        input.tool === 'authStatus' ? { authenticated: true } : { currentProfile: '' },
    },
  })
  assert.equal(status.status, 'auth_required')
  assert.deepEqual(status.authTarget, target)
})

function readinessFixture() {
  const provider = createProvider()
  const calls = []
  const accounts = [
    {
      profile: 'org-a:owner',
      userId: 'owner',
      userName: 'Owner',
      corpId: 'org-a',
      corpName: 'Organization A',
      status: 'active',
      isCurrent: true,
      isOrgCurrent: true,
    },
    {
      profile: 'org-b:owner',
      userId: 'owner',
      userName: 'Owner',
      corpId: 'org-b',
      corpName: 'Organization B',
      status: 'active',
      isCurrent: false,
      isOrgCurrent: false,
    },
  ]
  const state = {}
  const authTarget = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-local' }
  const ctx = {
    cli: {
      describe: async () => authTarget,
      async callTool(_alias, input) {
        calls.push(input)
        if (input.tool === 'componentInfo') {
          if (state.componentError) throw state.componentError
          return { componentSource: 'managed', version: '1.0.57' }
        }
        if (input.tool === 'listProfiles')
          return { currentProfile: accounts[0].profile, profiles: accounts }
        if (input.tool === 'authStatus') {
          const selected = accounts.find(account => account.profile === input.arguments.profile)
          assert.ok(selected)
          if (state.credentialFailure) {
            return {
              authenticated: false,
              token_valid: false,
              reason: state.credentialFailure,
            }
          }
          return {
            authenticated: true,
            token_valid: true,
            user_id: selected.userId,
            corp_id: state.tokenOrganization ?? selected.corpId,
          }
        }
        if (input.tool === 'conversationInfo')
          return {
            success: true,
            result: state.conversationInfo ?? { openConversationId: 'direct' },
          }
        if (input.tool === 'listMentions' || input.tool === 'searchMessages') {
          if (state.denied)
            throw Object.assign(new Error('Read permission missing'), {
              code: 'dingtalk_permissions_required',
            })
          state.afterMessageRead?.()
          if (
            typeof state.scopedSearch === 'function' ||
            (input.tool === 'searchMessages' && state.scopedSearch)
          )
            return typeof state.scopedSearch === 'function'
              ? state.scopedSearch(input)
              : state.scopedSearch
          return {
            success: true,
            result: {
              conversationMessagesList: state.unexpected
                ? [conversation('unexpected', false, 'p')]
                : [],
              hasMore: false,
              nextCursor: '0',
            },
          }
        }
        if (input.tool === 'searchUsers') {
          return { result: [{ userId: 'owner', openDingTalkId: 'owner-id', name: 'Owner' }] }
        }
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }
  return { ctx, provider, calls, accounts, authTarget, state }
}

test('reuses the W90 account fingerprint and only selects an unambiguous current profile', async () => {
  const { ctx, provider, accounts, calls, authTarget } = readinessFixture()
  const baseIdentity = activeAccountIdentity({
    currentProfile: accounts[0].profile,
    profiles: accounts,
  })
  const ready = await provider.check(ctx, { readiness: true })
  assert.equal(ready.status, 'ready')
  assert.equal(ready.identity.accountId, baseIdentity.accountId)
  assert.equal(ready.identity.organizationId, 'org-a')
  assert.equal(ready.identity.userId, undefined)
  assert.deepEqual(ready.component, { source: 'managed', version: '1.0.57' })
  assert.deepEqual(ready.authTarget, authTarget)
  assert.deepEqual(ready.permissions, { read: 'unchecked', reply: 'unverified' })
  accounts[1].isCurrent = true
  calls.length = 0
  const ambiguous = await provider.check(ctx, { readiness: true })
  assert.equal(ambiguous.status, 'identity_required')
  assert.deepEqual(
    ambiguous.candidates.map(row => row.organizationName),
    ['Organization A', 'Organization B']
  )
  assert.deepEqual(
    calls.map(call => call.tool),
    ['componentInfo', 'listProfiles']
  )
})

for (const reason of ['dek_missing', 'ciphertext_key_mismatch', 'keychain_unavailable']) {
  test(`offers reauthorization when DingTalk credentials cannot be read (${reason})`, async () => {
    const { ctx, provider, calls, authTarget, state } = readinessFixture()
    state.credentialFailure = reason

    const result = await provider.check(ctx, { readiness: true })

    assert.equal(result.status, 'auth_required')
    assert.equal(result.code, 'dingtalk_credentials_unavailable')
    assert.deepEqual(result.authTarget, authTarget)
    assert.deepEqual(
      calls.map(call => call.tool),
      ['componentInfo', 'listProfiles', 'authStatus']
    )
  })
}
test('keeps component readiness failures distinct and preserves the available host context', async () => {
  for (const code of [
    'connection_cli_unavailable',
    'connection_cli_request_failed',
    'dependency_missing',
    'component_update_failed',
  ]) {
    const { ctx, provider, authTarget, state } = readinessFixture()
    state.componentError = Object.assign(new Error('Plugin runtime is unavailable'), { code })

    const readiness = await provider.check(ctx, { readiness: true })

    assert.equal(readiness.status, 'component_unavailable')
    assert.equal(readiness.code, code)
    assert.deepEqual(readiness.authTarget, authTarget)
    assert.equal(readiness.component, undefined)
  }
})

test('probes only selected conversations and reports denied reads and mismatched profile tokens', async () => {
  const { ctx, provider, calls, state } = readinessFixture()
  const profile = 'org-b:owner'
  const input = {
    readiness: true,
    profile,
    sources: [
      { id: 'group', kind: 'group' },
      { id: 'peer', kind: 'direct' },
    ],
  }
  const result = await provider.check(ctx, input)
  assert.equal(result.status, 'ready')
  assert.equal(result.permissions.read, 'verified')
  assert.equal(result.identity.organizationId, 'org-b')
  assert.equal(calls.find(call => call.tool === 'listMentions').arguments.group, 'group')
  assert.equal(calls.find(call => call.tool === 'conversationInfo').arguments.peer, 'peer')
  const read = calls.find(call => call.tool === 'searchMessages').arguments
  assert.equal(read.profile, profile)
  assert.equal(read.conversationIds, 'direct')
  assert.equal(read.senderIds, 'peer')

  state.denied = true
  const denied = await provider.check(ctx, input)
  assert.equal(denied.status, 'permissions_required')
  assert.equal(denied.permissions, undefined)
  state.denied = false
  state.unexpected = true
  assert.equal((await provider.check(ctx, input)).status, 'error')

  state.unexpected = false
  state.afterMessageRead = () => {
    state.tokenOrganization = 'org-a'
  }
  calls.length = 0
  assert.equal((await provider.check(ctx, input)).status, 'identity_required')
  assert.equal(calls.at(-1).tool, 'authStatus')

  state.tokenOrganization = 'org-a'
  calls.length = 0
  assert.equal((await provider.check(ctx, input)).status, 'identity_required')
  assert.deepEqual(
    calls.map(call => call.tool),
    ['componentInfo', 'listProfiles', 'authStatus']
  )
})

test('search and collection keep using the explicitly selected organization profile', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-24T00:10:00Z') })
  const { ctx, provider, calls, state } = readinessFixture()
  const profile = 'org-b:owner'
  const { identity } = await provider.check(ctx, { readiness: true, profile })
  const page = await provider.listResources(ctx, { kind: 'direct', query: 'Owner', profile })
  assert.equal(page.items[0].accountId, identity.accountId)
  assert.equal(page.items[0].profile, profile)
  const source = {
    providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
    profile,
    accountId: identity.accountId,
    organizationId: identity.organizationId,
    id: 'peer',
    kind: 'direct',
    enabledAfter: '2026-11-24T00:00:00Z',
  }
  assert.deepEqual((await provider.collect(ctx, { source })).events, [])
  assert.equal(calls.find(call => call.tool === 'searchMessages').arguments.profile, profile)
  state.tokenOrganization = 'org-a'
  await assert.rejects(provider.listResources(ctx, { kind: 'direct', query: 'Owner', profile }), {
    code: 'dingtalk_account_changed',
  })
})

test('inquiry collection verifies the exact chat and receives group quotes without mentions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-24T00:10:00Z') })
  const { ctx, provider, calls, state, accounts } = readinessFixture()
  const profile = accounts[0].profile
  const { accountId } = activeAccountIdentity({ currentProfile: profile, profiles: accounts })
  const direct = {
    profile,
    accountId,
    kind: 'direct',
    id: 'peer',
    inquiryScope: true,
    enabledAfter: '2026-11-24T00:00:00Z',
  }
  const response = conversation('direct', true, 'peer')
  response.messages[0].quotedMessage = { openMessageId: 'outbound' }
  state.scopedSearch = {
    success: true,
    result: { conversationMessagesList: [response], hasMore: false, nextCursor: '0' },
  }
  const page = await provider.collect(ctx, { source: direct })
  assert.equal(page.events[0].quotedMessageId, 'outbound')
  assert.equal(
    calls.find(call => call.tool === 'searchMessages').arguments.conversationIds,
    'direct'
  )
  response.openConversationId = 'foreign'
  await assert.rejects(provider.collect(ctx, { source: direct }), /verify its exact conversation/)
  const group = {
    ...direct,
    kind: 'group',
    id: 'group',
    collectionKey: 'all-messages',
    inquiryRecipientId: 'peer',
  }
  const groupMessage = conversation('group', false, 'peer')
  groupMessage.messages[0].quotedMessage = { openMessageId: 'group-outbound' }
  state.scopedSearch = {
    success: true,
    result: {
      conversationMessagesList: [groupMessage, conversation('group', false, 'other')],
      hasMore: false,
      nextCursor: '0',
    },
  }
  const groupPage = await provider.collect(ctx, { source: group })
  assert.deepEqual(
    groupPage.events.map(event => event.quotedMessageId),
    ['group-outbound']
  )
  assert.equal(
    calls.filter(call => call.tool === 'searchMessages').at(-1).arguments.senderIds,
    'peer'
  )
  assert.ok(!calls.some(call => call.tool === 'listMentions'))
  state.afterMessageRead = () => {
    state.tokenOrganization = 'org-b'
  }
  await assert.rejects(provider.collect(ctx, { source: group }), {
    code: 'dingtalk_account_changed',
  })
})

test('rejects a saved automatic delegation before calling the DingTalk connector', async () => {
  const { provider, ctx, calls } = readinessFixture()
  const source = { providerId: '@wegent/dsh-connection-dingtalk/dingtalk', delegated: true }
  await assert.rejects(provider.collect(ctx, { source }), {
    message: 'DingTalk delegation has been removed',
  })
  assert.deepEqual(calls, [])
})

test('verifies private scope using the conversation ID nested by native DWS', async () => {
  const { ctx, provider, calls, state } = readinessFixture()
  const profile = 'org-a:owner'
  const input = { readiness: true, profile, sources: [{ id: 'peer', kind: 'direct' }] }
  state.conversationInfo = { conversationInfo: { openConversationId: 'native-direct' } }

  const ready = await provider.check(ctx, input)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.permissions.read, 'verified')
  assert.deepEqual(calls.find(call => call.tool === 'conversationInfo').arguments, {
    profile,
    peer: 'peer',
  })
  const read = calls.find(call => call.tool === 'searchMessages').arguments
  assert.equal(read.profile, profile)
  assert.equal(read.conversationIds, 'native-direct')
  assert.equal(read.senderIds, 'peer')

  calls.length = 0
  state.conversationInfo.conversationInfo.openConversationId = '*'
  const invalid = await provider.check(ctx, input)
  assert.equal(invalid.status, 'error')
  assert.equal(invalid.code, 'dingtalk_response_invalid')
  assert.ok(!calls.some(call => call.tool === 'searchMessages'))
})

test('verifies complete scoped pages from the native DingTalk search', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-24T00:10:00Z') })
  const { ctx, provider, state } = readinessFixture()
  const input = {
    readiness: true,
    profile: 'org-a:owner',
    sources: [{ id: 'peer', kind: 'direct' }],
  }
  state.scopedSearch = {
    result: {
      complete: true,
      conversationMessagesList: [],
      hasMore: false,
      pagesFetched: 1,
    },
    scope: {
      filterApplied: true,
      filterMode: 'local',
      requestedConversationIds: ['direct'],
      resultsWithinScope: true,
      sourceComplete: true,
      targetsValidated: true,
    },
  }

  const ready = await provider.check(ctx, input)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.permissions.read, 'verified')

  state.scopedSearch.result.complete = false
  const incomplete = await provider.check(ctx, input)
  assert.equal(incomplete.status, 'error')
  assert.equal(incomplete.code, 'dingtalk_response_invalid')
})

test('requires reauthorization before contact search when the legacy token cannot refresh', async () => {
  const calls = []
  const target = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-local' }
  const ctx = {
    cli: {
      describe: async () => target,
      async callTool(_alias, input) {
        calls.push(input.tool)
        if (input.tool === 'authStatus')
          return {
            success: true,
            authenticated: false,
            reason: 'token_refresh_failed',
          }
        if (input.tool === 'listProfiles') return { currentProfile: 'corp:user' }
        if (input.tool === 'searchUsers') return { result: [] }
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }
  const provider = createProvider()
  const status = await provider.check(ctx)
  assert.equal(status.status, 'auth_required')
  assert.deepEqual(status.authTarget, target)
  await assert.rejects(provider.listResources(ctx, { kind: 'direct', query: 'qindi' }), {
    code: 'connector_auth_required',
  })
  assert.equal(calls.includes('searchUsers'), false)
})

test('rechecks authorization after a failed contact search', async () => {
  let authChecks = 0
  const ctx = {
    cli: {
      async callTool(_alias, input) {
        if (input.tool === 'listProfiles') return { currentProfile: 'corp:user' }
        if (input.tool === 'authStatus') {
          authChecks += 1
          return { authenticated: authChecks === 1, token_valid: authChecks === 1 }
        }
        if (input.tool === 'searchUsers')
          throw Object.assign(new Error('Plugin tool request failed (request_failed)'), {
            code: 'connection_cli_request_unavailable',
          })
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }
  await assert.rejects(createProvider().listResources(ctx, { kind: 'direct', query: 'qindi' }), {
    code: 'connector_auth_required',
  })
  assert.equal(authChecks, 2)
})

test('all-resource scopes retain the account and separate group and direct resources', async () => {
  for (const kind of ['group', 'direct']) {
    const calls = []
    const ctx = {
      cli: {
        async callTool(_alias, input) {
          calls.push(input)
          if (input.tool === 'authStatus') return { authenticated: true, token_valid: true }
          if (input.tool === 'listProfiles')
            return {
              currentProfile: 'corp:user',
              profiles: [{ profile: 'corp:user', userName: 'Me', userId: 'me' }],
            }
          if (input.tool === 'searchUsers')
            return { result: [{ userId: 'me', openDingTalkId: 'own' }] }
          return {
            result: {
              conversationMessagesList: [
                conversation('group-a', false, 'alice'),
                conversation('group-b', false, 'bob'),
                conversation('dm-a', true, 'alice'),
                conversation('dm-b', true, 'bob'),
                conversation('dm-self', true, 'own'),
              ],
              hasMore: false,
              nextCursor: '0',
            },
          }
        },
      },
    }
    const provider = createProvider()
    const page = await provider.listResources(ctx, { kind, scope: 'all' })
    const source = { ...page.items[0], enabledAfter: '2026-10-01T00:00:00Z' }
    assert.equal(source.scope, 'all')
    assert.equal(source.profile, 'corp:user')
    const result = await provider.collect(ctx, { source, checkpoint: null })
    assert.equal(result.events.length, 2)
    assert.deepEqual(
      result.events.map(event => event.resource.id),
      kind === 'group' ? ['group-a', 'group-b'] : ['alice', 'bob']
    )
    assert.ok(result.events.every(event => event.resource.kind === kind))
    assert.equal(calls.at(-1).arguments.profile, 'corp:user')
    assert.equal(calls.at(-1).arguments.group, undefined)
    assert.equal(calls.at(-1).arguments.senderIds, undefined)
    await assert.rejects(
      provider.validate(ctx, { ...source, scope: undefined }),
      /Invalid resource scope/
    )
  }
})

const readSource = (kind = 'group') => ({
  providerId: '@wegent/dsh-connection-dingtalk/dingtalk',
  kind,
  id: kind === 'group' ? 'selected' : 'alice',
  profile: 'corp:user',
  enabledAfter: '2026-10-01T00:00:00Z',
})
const nativeMessage = (id = 'message', patch = {}) => ({
  messageId: id,
  conversationId: 'selected',
  text: 'Please review',
  senderId: 'alice',
  sender: 'Alice',
  createTime: new Date(Date.now() - 60000).toISOString(),
  ...patch,
})
function readFixture(pages = [{ messages: [] }]) {
  const calls = []
  let index = 0
  const ctx = {
    cli: {
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(structuredClone(input))
        if (input.tool === 'listProfiles')
          return { profiles: [{ profile: 'corp:user', userName: 'Me', userId: 'me' }] }
        if (input.tool === 'searchUsers')
          return { result: [{ userId: 'me', openDingTalkId: 'own' }] }
        assert.ok(['listConversation', 'listDirectConversation'].includes(input.tool))
        return {
          contractVersion: 'im.message-list.v1',
          paginationKnown: true,
          hasMore: false,
          complete: true,
          failedCount: 0,
          failures: [],
          ...pages[index++],
        }
      },
    },
  }
  return { ctx, calls }
}

test('source history directly queries only the exact group or direct peer through the SDK', async () => {
  for (const kind of ['group', 'direct']) {
    const source = Object.freeze(readSource(kind))
    const fixture = readFixture([{ messages: [nativeMessage()] }])
    const result = await createProvider().readSource(fixture.ctx, { source, query: { limit: 2 } })
    assert.equal(result.items.length, 1)
    assert.equal(result.contextComplete, true)
    assert.equal(result.readOnly, true)
    assert.equal(result.nextCheckpoint, undefined)
    assert.deepEqual(fixture.calls.at(-1), {
      tool: kind === 'group' ? 'listConversation' : 'listDirectConversation',
      arguments: {
        [kind === 'group' ? 'group' : 'peer']: source.id,
        profile: source.profile,
        time: result.range.until,
        limit: '2',
      },
    })
    assert.deepEqual(
      fixture.calls.map(call => call.tool),
      [
        'listProfiles',
        'searchUsers',
        kind === 'group' ? 'listConversation' : 'listDirectConversation',
      ]
    )
  }
})

test('native history distinguishes self-chat from own messages to other people or groups', async () => {
  for (const [kind, peer, sender, selfChat] of [
    ['direct', 'own', 'own', true],
    ['direct', 'alice', 'own', false],
    ['direct', 'alice', 'alice', false],
    ['group', 'selected', 'own', false],
  ]) {
    const source = { ...readSource(kind), id: peer, name: 'Same display name' }
    const fixture = readFixture([
      { messages: [nativeMessage('message', { senderId: sender, sender: source.name })] },
    ])
    const result = await createProvider().readSource(fixture.ctx, { source, query: { limit: 2 } })
    assert.equal(result.items[0].isOwn, sender === 'own')
    assert.equal(result.items[0].isSelfConversation, selfChat)
  }
})

test('SDK native continuation preserves precision and same-timestamp messages without rescanning', async () => {
  const source = readSource()
  const time = new Date(Date.now() - 60000).toISOString().replace('Z', '123456Z')
  const stamp = new Date(Date.now() - 120000).toISOString()
  const fixture = readFixture([
    {
      messages: [nativeMessage('one', { createTime: stamp })],
      hasMore: true,
      complete: false,
      nextPage: { time, nextCursor: '123456789', direction: 'older' },
    },
    {
      messages: [
        nativeMessage('two', {
          createTime: stamp,
          senderId: 'own',
          text: 'Handled',
          quotedMessage: { messageId: 'one', text: 'Please review' },
        }),
      ],
    },
  ])
  const provider = createProvider()
  const first = await provider.readSource(fixture.ctx, { source, query: { limit: 1 } })
  const second = await provider.readSource(fixture.ctx, { source, cursor: first.nextCursor })
  assert.equal(fixture.calls.at(-1).arguments.time, time)
  assert.deepEqual(second.range, first.range)
  assert.equal(first.items[0].at, stamp)
  assert.equal(second.items[0].at, stamp)
  assert.equal(second.items[0].id, 'two')
  assert.equal(second.items[0].isOwn, true)
  assert.match(second.items[0].quotedMessage.text, /Please review/)
  assert.equal(second.hasMore, false)
  assert.equal(fixture.calls.filter(call => call.tool === 'listConversation').length, 2)
})

test('native history is bounded to its fixed window and page text budget', async () => {
  const since = new Date(Date.now() - 3600000).toISOString()
  const fixture = readFixture([
    {
      messages: [
        nativeMessage('new', { text: 'x'.repeat(20001) }),
        nativeMessage('old', { createTime: new Date(Date.now() - 7200000).toISOString() }),
      ],
      hasMore: true,
      nextPage: { time: new Date(Date.now() - 7200000).toISOString() },
    },
  ])
  const result = await createProvider().readSource(fixture.ctx, {
    source: readSource(),
    query: { since, limit: 2 },
  })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].text.length, 12000)
  assert.equal(result.items[0].truncated, true)
  assert.equal(result.hasMore, false)
  assert.equal(result.range.since, since)
})

test('invalid scopes and ranges fail before any CLI operation', async () => {
  const { ctx, calls } = readFixture()
  const source = readSource()
  for (const input of [
    { source: { ...source, providerId: 'other' } },
    { source: { ...source, scope: 'all', id: '*' } },
    { source: { ...source, id: '*' } },
    { source: { ...source, id: 'selected,other' } },
    { source: { ...source, kind: 'other' } },
    { source: { ...source, profile: '' } },
    { source, query: { since: '' } },
    { source, query: { since: null } },
    { source, query: { since: 0 } },
    { source, query: { since: new Date(Date.now() - 8 * 86400000).toISOString() } },
    { source, query: { since: new Date(Date.now() + 86400000).toISOString() } },
    ...[0, 21, 1.5, '2', null].map(limit => ({ source, query: { limit } })),
  ])
    await assert.rejects(createProvider().readSource(ctx, input), {
      code: 'dingtalk_response_invalid',
    })
  assert.equal(calls.length, 0)
})

test('invalid SDK pagination, foreign messages and incomplete responses fail without fallback', async () => {
  for (const patch of [
    { contractVersion: 'unknown' },
    { paginationKnown: false },
    { hasMore: undefined },
    { failedCount: 1 },
    { partial: true },
    { hasMore: true, nextPage: {} },
    { messages: [nativeMessage('bad', { createTime: 'invalid' })] },
    { messages: [nativeMessage('foreign', { conversationId: 'other' })] },
    { messages: Array.from({ length: 21 }, () => nativeMessage()) },
  ]) {
    const fixture = readFixture([{ messages: [], ...patch }])
    await assert.rejects(createProvider().readSource(fixture.ctx, { source: readSource() }), {
      code: 'dingtalk_response_invalid',
    })
    assert.equal(fixture.calls.filter(call => call.tool === 'listConversation').length, 1)
  }
  const fixture = readFixture()
  assert.deepEqual(
    (await createProvider().readSource(fixture.ctx, { source: readSource() })).items,
    []
  )
})

test('cursor rejects changed source, account, window, limit, tampering and process restart before CLI', async () => {
  const source = readSource()
  const fixture = readFixture([
    {
      messages: [nativeMessage()],
      hasMore: true,
      nextPage: { time: new Date(Date.now() - 60000).toISOString() },
    },
  ])
  const provider = createProvider()
  const first = await provider.readSource(fixture.ctx, { source, query: { limit: 2 } })
  const before = fixture.calls.length
  for (const input of [
    { source: { ...source, id: 'other' }, cursor: first.nextCursor },
    { source: { ...source, profile: 'another' }, cursor: first.nextCursor },
    { source, cursor: first.nextCursor + 'x' },
    {
      source,
      cursor: first.nextCursor,
      query: { since: new Date(Date.now() - 3600000).toISOString() },
    },
    { source, cursor: first.nextCursor, query: { limit: 3 } },
  ])
    await assert.rejects(provider.readSource(fixture.ctx, input), {
      code: 'source_read_cursor_invalid',
    })
  await assert.rejects(
    createProvider().readSource(fixture.ctx, { source, cursor: first.nextCursor }),
    { code: 'source_read_cursor_invalid' }
  )
  assert.equal(fixture.calls.length, before)
})

test('read operations preserve collection checkpoints and actual native errors', async () => {
  const source = readSource(),
    checkpoint = Object.freeze({ after: source.enabledAfter, cursor: '2' })
  const fixture = readFixture([{ messages: [nativeMessage()] }])
  await createProvider().readSource(fixture.ctx, { source, checkpoint })
  assert.deepEqual(checkpoint, { after: source.enabledAfter, cursor: '2' })
  for (const code of [
    'connector_auth_required',
    'connection_cli_failed',
    'forbidden',
    'ECONNRESET',
  ]) {
    const error = Object.assign(new Error('Business read failed'), { code })
    await assert.rejects(
      createProvider().readSource(
        {
          cli: {
            callTool: async () => {
              throw error
            },
          },
        },
        { source }
      ),
      value => value === error
    )
  }
})

test('resolves own identity through getSelf when listProfiles omits userName', async () => {
  const calls = []
  const ctx = {
    cli: {
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(structuredClone(input))
        if (input.tool === 'listProfiles')
          return {
            currentProfile: 'corp:user',
            profiles: [
              {
                profile: 'corp:user',
                corpId: 'corp',
                userId: 'user',
                isCurrent: true,
                isOrgCurrent: true,
                status: 'active',
              },
            ],
          }
        if (input.tool === 'getSelf')
          return {
            success: true,
            result: [{ orgEmployeeModel: { openDingTalkId: 'own-from-get-self' } }],
          }
        if (input.tool === 'listMentions')
          return {
            result: {
              conversationMessagesList: [
                conversation('selected', false, 'alice'),
                conversation('selected', false, 'own-from-get-self'),
              ],
              hasMore: false,
              nextCursor: '0',
            },
          }
        if (input.tool === 'listConversation')
          return {
            contractVersion: 'im.message-list.v1',
            paginationKnown: true,
            hasMore: false,
            complete: true,
            failedCount: 0,
            failures: [],
            messages: [
              nativeMessage('own-msg', { senderId: 'own-from-get-self' }),
              nativeMessage('other-msg', { senderId: 'alice' }),
            ],
          }
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }
  const source = readSource('group')
  const provider = createProvider()
  assert.deepEqual(await provider.validate(ctx, source), source)
  const collected = await provider.collect(ctx, {
    source,
    checkpoint: { after: source.enabledAfter, until: '2026-10-25T00:00:00Z', cursor: '0' },
  })
  assert.equal(collected.events.length, 1)
  assert.equal(collected.events[0].senderId, 'alice')
  const history = await provider.readSource(ctx, { source, query: { limit: 2 } })
  assert.equal(history.items.length, 2)
  assert.equal(history.items.find(item => item.id === 'own-msg')?.isOwn, true)
  assert.equal(history.items.find(item => item.id === 'other-msg')?.isOwn, false)
  assert.equal(calls.filter(call => call.tool === 'searchUsers').length, 0)
  assert.equal(calls.filter(call => call.tool === 'getSelf').length, 1)
})

test('check and readiness enrich missing account display names via getSelf with cache and fallback', async () => {
  const authTarget = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk-access' }
  const calls = []
  let failGetSelf = false
  const ctx = {
    cli: {
      async describe(alias) {
        assert.equal(alias, 'dingtalk')
        return authTarget
      },
      async callTool(alias, input) {
        assert.equal(alias, 'dingtalk')
        calls.push(input.tool)
        if (input.tool === 'componentInfo') return { version: '1.0.58', componentSource: 'managed' }
        if (input.tool === 'authStatus')
          return {
            success: true,
            authenticated: true,
            token_valid: true,
            corp_id: 'corp',
            user_id: 'user',
          }
        if (input.tool === 'listProfiles')
          return {
            currentProfile: 'corp:user',
            profiles: [
              {
                profile: 'corp:user',
                corpId: 'corp',
                userId: 'user',
                isCurrent: true,
                isOrgCurrent: true,
                status: 'active',
              },
            ],
          }
        if (input.tool === 'getSelf') {
          if (failGetSelf) throw new Error('temporary network error')
          return {
            success: true,
            result: [
              {
                orgEmployeeModel: {
                  openDingTalkId: 'own-from-get-self',
                  orgUserName: 'Alice Zhang',
                  orgName: 'Acme Corp',
                },
              },
            ],
          }
        }
        assert.fail(`Unexpected operation: ${input.tool}`)
      },
    },
  }

  const provider = createProvider()
  const first = await provider.check(ctx)
  assert.equal(first.status, 'ready')
  assert.equal(first.profile, 'corp:user')
  assert.equal(first.accountName, 'Alice Zhang')
  assert.equal(first.organizationName, 'Acme Corp')

  const second = await provider.check(ctx)
  assert.equal(second.accountName, 'Alice Zhang')
  assert.equal(second.organizationName, 'Acme Corp')
  assert.equal(calls.filter(tool => tool === 'getSelf').length, 1)

  const readiness = await provider.check(ctx, { readiness: true })
  assert.equal(readiness.status, 'ready')
  assert.equal(readiness.identity.accountName, 'Alice Zhang')
  assert.equal(readiness.identity.organizationName, 'Acme Corp')
  assert.equal(calls.filter(tool => tool === 'getSelf').length, 1)

  failGetSelf = true
  const fallback = await createProvider().check(ctx)
  assert.equal(fallback.status, 'ready')
  assert.equal(fallback.profile, 'corp:user')
  assert.equal(fallback.accountName, undefined)
  assert.equal(fallback.organizationName, undefined)
})
