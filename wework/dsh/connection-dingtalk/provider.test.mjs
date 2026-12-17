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

test('direct inquiry collection overlaps recent windows to catch delayed search indexing and deduplicates replies', async t => {
  const startMs = Date.parse('2026-12-07T07:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: startMs + 15_000 })
  const log = t.mock.method(console, 'info', () => {})
  const { ctx, provider, calls, state, accounts } = readinessFixture()
  const profile = accounts[0].profile
  const { accountId } = activeAccountIdentity({ currentProfile: profile, profiles: accounts })
  const source = {
    profile,
    accountId,
    kind: 'direct',
    id: 'peer',
    inquiryScope: true,
    enabledAfter: '2026-12-07T07:00:00.000Z',
  }
  const emptyScoped = {
    result: {
      complete: true,
      conversationMessagesList: [],
      hasMore: false,
      pagesFetched: 1,
    },
    scope: {
      filterApplied: true,
      requestedConversationIds: ['direct'],
      resultsWithinScope: true,
      sourceComplete: true,
      targetsValidated: true,
    },
  }
  const delayedMessage = {
    openMessageId: 'delayed-reply-1',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'Confidential reply text',
    createTime: '2026-12-07T07:00:25.000Z',
  }
  const withReply = {
    ...emptyScoped,
    result: {
      ...emptyScoped.result,
      conversationMessagesList: [
        {
          openConversationId: 'direct',
          singleChat: true,
          messages: [delayedMessage],
        },
      ],
    },
  }

  let checkpoint = await provider.initialize(ctx, source)
  state.scopedSearch = emptyScoped
  const poll1 = await provider.collect(ctx, { source, checkpoint })
  assert.deepEqual(poll1.events, [])
  assert.equal(poll1.nextCheckpoint.after, '2026-12-07T07:00:15.000Z')
  assert.equal(poll1.nextCheckpoint.overlapAfter, '2026-12-07T07:00:00.000Z')
  assert.equal(log.mock.calls.length, 0)
  checkpoint = poll1.nextCheckpoint

  // Reply is sent at 07:00:25, but search index is still empty during the 07:00:30 poll.
  t.mock.timers.tick(15_000)
  const poll2 = await provider.collect(ctx, { source, checkpoint })
  assert.deepEqual(poll2.events, [])
  assert.equal(poll2.nextCheckpoint.after, '2026-12-07T07:00:30.000Z')
  assert.equal(poll2.nextCheckpoint.overlapAfter, '2026-12-07T07:00:00.000Z')
  assert.equal(log.mock.calls.length, 0)
  checkpoint = poll2.nextCheckpoint

  // Reply becomes searchable at 07:00:45 — after watermark 07:00:30 already passed 07:00:25.
  t.mock.timers.tick(15_000)
  state.scopedSearch = withReply
  const poll3 = await provider.collect(ctx, { source, checkpoint })
  assert.equal(
    calls.filter(call => call.tool === 'searchMessages').at(-1).arguments.start,
    '2026-12-07T07:00:00.000Z'
  )
  assert.deepEqual(
    poll3.events.map(event => event.id),
    ['delayed-reply-1']
  )
  assert.ok(poll3.nextCheckpoint.seen['delayed-reply-1'])
  assert.equal(log.mock.calls.length, 1)
  const receivedLog = JSON.parse(log.mock.calls.at(-1).arguments[1])
  assert.equal(receivedLog.kind, 'direct')
  assert.equal(receivedLog.targetId, 'peer')
  assert.equal(receivedLog.conversationId, 'direct')
  assert.equal(receivedLog.inquiryScope, true)
  assert.deepEqual(receivedLog.acceptedMessageIds, ['delayed-reply-1'])
  assert.ok(!JSON.stringify(receivedLog).includes('Confidential reply text'))
  checkpoint = poll3.nextCheckpoint

  // Next poll still overlaps 07:00:25; provider deduplicates silently without idle log noise.
  t.mock.timers.tick(15_000)
  const poll4 = await provider.collect(ctx, { source, checkpoint })
  assert.deepEqual(poll4.events, [])
  assert.equal(log.mock.calls.length, 1)
  checkpoint = poll4.nextCheckpoint

  // After a 20-minute sleep, persisted overlapAfter still covers pre-sleep delayed messages.
  t.mock.timers.tick(20 * 60_000)
  const preSleepDelayed = {
    openMessageId: 'pre-sleep-reply',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'Arrived right before sleep',
    createTime: '2026-12-07T07:00:55.000Z',
  }
  state.scopedSearch = {
    ...emptyScoped,
    result: {
      ...emptyScoped.result,
      conversationMessagesList: [
        {
          openConversationId: 'direct',
          singleChat: true,
          messages: [delayedMessage, preSleepDelayed],
        },
      ],
    },
  }
  const pollAfterWake = await provider.collect(ctx, { source, checkpoint })
  assert.equal(
    calls.filter(call => call.tool === 'searchMessages').at(-1).arguments.start,
    '2026-12-07T07:00:00.000Z'
  )
  assert.deepEqual(
    pollAfterWake.events.map(event => event.id),
    ['pre-sleep-reply']
  )
  const wakeLog = JSON.parse(log.mock.calls.at(-1).arguments[1])
  assert.equal(wakeLog.alreadyCollectedCount, 1)
  assert.deepEqual(wakeLog.acceptedMessageIds, ['pre-sleep-reply'])
  // Both old messages are older than (07:21:00 - 5m - 1m = 07:15:00), so seen is pruned cleanly.
  assert.equal(pollAfterWake.nextCheckpoint.seen, undefined)
  assert.equal(pollAfterWake.nextCheckpoint.overlapAfter, '2026-12-07T07:16:00.000Z')
})

test('hot pagination preserves window bounds and caps checkpoint seen entries by count and bytes', async t => {
  const { MAX_SEEN_BYTES, MAX_SEEN_IDS } = await import('./collection-window.js')
  const baseMs = Date.parse('2026-12-07T07:10:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  t.mock.method(console, 'info', () => {})
  const { ctx, provider, calls, state, accounts } = readinessFixture()
  const profile = accounts[0].profile
  const source = {
    profile,
    kind: 'direct',
    id: 'peer',
    enabledAfter: '2026-12-07T07:00:00.000Z',
  }

  // Page 1 returns 2 messages with hasMore=true; page 2 repeats one message and finishes.
  state.scopedSearch = {
    success: true,
    result: {
      conversationMessagesList: [
        {
          openConversationId: 'direct',
          singleChat: true,
          messages: [
            {
              openMessageId: 'p1-a',
              senderOpenDingTalkId: 'peer',
              sendType: 'user',
              content: 'first',
              createTime: '2026-12-07T07:09:00.000Z',
            },
            {
              openMessageId: 'p1-b',
              senderOpenDingTalkId: 'peer',
              sendType: 'user',
              content: 'second',
              createTime: '2026-12-07T07:09:10.000Z',
            },
          ],
        },
      ],
      hasMore: true,
      nextCursor: 'page-2',
    },
  }
  const page1 = await provider.collect(ctx, {
    source,
    checkpoint: {
      after: '2026-12-07T07:09:45.000Z',
      overlapAfter: '2026-12-07T07:04:45.000Z',
      cursor: '0',
    },
  })
  assert.deepEqual(
    page1.events.map(event => event.id),
    ['p1-a', 'p1-b']
  )
  assert.equal(page1.nextCheckpoint.after, '2026-12-07T07:04:45.000Z')
  assert.equal(page1.nextCheckpoint.until, '2026-12-07T07:10:00.000Z')
  assert.equal(page1.nextCheckpoint.cursor, 'page-2')

  // Page 2 keeps exact [start, until] and deduplicates p1-b across pages.
  t.mock.timers.tick(5_000)
  const overflowMessages = Array.from({ length: MAX_SEEN_IDS + 5 }, (_, index) => ({
    openMessageId: `burst-${index}`,
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: `msg ${index}`,
    createTime: new Date(baseMs - (MAX_SEEN_IDS + 5 - index) * 100).toISOString(),
  }))
  state.scopedSearch = {
    success: true,
    result: {
      conversationMessagesList: [
        {
          openConversationId: 'direct',
          singleChat: true,
          messages: [
            {
              openMessageId: 'p1-b',
              senderOpenDingTalkId: 'peer',
              sendType: 'user',
              content: 'second',
              createTime: '2026-12-07T07:09:10.000Z',
            },
            ...overflowMessages,
          ],
        },
      ],
      hasMore: false,
      nextCursor: '0',
    },
  }
  const page2 = await provider.collect(ctx, { source, checkpoint: page1.nextCheckpoint })
  const lastSearch = calls.filter(call => call.tool === 'searchMessages').at(-1).arguments
  assert.equal(lastSearch.start, '2026-12-07T07:04:45.000Z')
  assert.equal(lastSearch.end, '2026-12-07T07:10:00.000Z')
  assert.equal(lastSearch.cursor, 'page-2')
  assert.ok(!page2.events.some(event => event.id === 'p1-b'))
  assert.equal(page2.events.length, MAX_SEEN_IDS + 5)
  assert.equal(Object.keys(page2.nextCheckpoint.seen).length, MAX_SEEN_IDS)
  assert.ok(Buffer.byteLength(JSON.stringify(page2.nextCheckpoint.seen), 'utf8') <= MAX_SEEN_BYTES)
  // Capping seen and paginating both preserve the full 5-minute lookback window so late-indexed messages are not skipped.
  assert.equal(page2.nextCheckpoint.overlapAfter, '2026-12-07T07:05:00.000Z')

  // Broad wildcard direct scope uses a narrower 60s overlap and honors MAX_SEEN_BYTES for long IDs.
  const longMessages = Array.from({ length: 80 }, (_, index) => ({
    openMessageId: `long-${String(index).padStart(3, '0')}-${'x'.repeat(400)}`,
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'msg',
    createTime: new Date(baseMs - (80 - index) * 200).toISOString(),
  }))
  state.scopedSearch = {
    success: true,
    result: {
      conversationMessagesList: [
        { openConversationId: 'direct', singleChat: true, messages: longMessages },
      ],
      hasMore: false,
      nextCursor: '0',
    },
  }
  const broad = await provider.collect(ctx, {
    source: { ...source, id: '*', scope: 'all' },
    checkpoint: { after: '2026-12-07T07:09:50.000Z', cursor: '0' },
  })
  assert.ok(Buffer.byteLength(JSON.stringify(broad.nextCheckpoint.seen), 'utf8') <= MAX_SEEN_BYTES)
  assert.ok(Object.keys(broad.nextCheckpoint.seen).length < longMessages.length)

  // Escaped characters in message IDs still stay strictly within MAX_SEEN_BYTES.
  const escapedMessages = Array.from({ length: 80 }, (_, index) => ({
    openMessageId: `esc-${String(index).padStart(3, '0')}-${'"\\'.repeat(120)}`,
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'msg',
    createTime: new Date(baseMs - (80 - index) * 200).toISOString(),
  }))
  state.scopedSearch = {
    success: true,
    result: {
      conversationMessagesList: [
        { openConversationId: 'direct', singleChat: true, messages: escapedMessages },
      ],
      hasMore: false,
      nextCursor: '0',
    },
  }
  const escaped = await provider.collect(ctx, {
    source: { ...source, id: '*', scope: 'all' },
    checkpoint: { after: '2026-12-07T07:09:50.000Z', cursor: '0' },
  })
  assert.ok(
    Buffer.byteLength(JSON.stringify(escaped.nextCheckpoint.seen), 'utf8') <= MAX_SEEN_BYTES
  )
})

test('multi-page drain across 30s preserves seen and seen-cap overflow still catches late same-timestamp messages', async t => {
  const { MAX_SEEN_BYTES, MAX_SEEN_IDS } = await import('./collection-window.js')
  const t0 = Date.parse('2026-12-07T07:05:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  t.mock.method(console, 'info', () => {})
  const { ctx, provider, calls, state, accounts } = readinessFixture()
  const profile = accounts[0].profile
  const broadSource = {
    profile,
    kind: 'direct',
    id: '*',
    scope: 'all',
    enabledAfter: '2026-12-07T07:00:00.000Z',
  }

  // Case 1: A broad direct poll drains three pages before an older message becomes searchable.
  const p1Msg = {
    openMessageId: 'broad-1',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'one',
    createTime: '2026-12-07T07:04:50.000Z',
  }
  const p2Msg = {
    openMessageId: 'broad-2',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'two',
    createTime: '2026-12-07T07:04:55.000Z',
  }
  const p3Msg = {
    openMessageId: 'broad-3',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'three',
    createTime: '2026-12-07T07:04:59.000Z',
  }
  const wrap = (messages, hasMore, nextCursor) => ({
    success: true,
    result: {
      conversationMessagesList: [{ openConversationId: 'direct', singleChat: true, messages }],
      hasMore,
      nextCursor,
    },
  })

  state.scopedSearch = wrap([p1Msg], true, 'c1')
  const b1 = await provider.collect(ctx, {
    source: broadSource,
    checkpoint: { after: '2026-12-07T07:04:45.000Z', cursor: '0' },
  })
  t.mock.timers.tick(15_000)
  state.scopedSearch = wrap([p2Msg], true, 'c2')
  const b2 = await provider.collect(ctx, { source: broadSource, checkpoint: b1.nextCheckpoint })
  t.mock.timers.tick(15_000)
  state.scopedSearch = wrap([p3Msg], false, '0')
  const b3 = await provider.collect(ctx, { source: broadSource, checkpoint: b2.nextCheckpoint })
  assert.deepEqual(Object.keys(b3.nextCheckpoint.seen).sort(), ['broad-1', 'broad-2', 'broad-3'])

  t.mock.timers.tick(15_000)
  const lateDirect = {
    ...p3Msg,
    openMessageId: 'broad-late',
    content: 'Task ID and link',
    createTime: '2026-12-07T07:03:30.000Z',
  }
  state.scopedSearch = ({ arguments: { start, end } }) =>
    wrap(
      [p3Msg, p2Msg, p1Msg, lateDirect].filter(
        message => message.createTime >= start && message.createTime < end
      ),
      false,
      '0'
    )
  const b4 = await provider.collect(ctx, { source: broadSource, checkpoint: b3.nextCheckpoint })
  assert.deepEqual(
    b4.events.map(event => [event.id, event.text]),
    [['broad-late', lateDirect.content]]
  )
  assert.equal(b3.nextCheckpoint.overlapAfter, '2026-12-07T07:00:00.000Z')

  // Case 2: 4 pages totaling 301 same-timestamp messages overflow MAX_SEEN_IDS; overlapAfter must
  // stay before that timestamp so a late-indexed 302nd message with the same timestamp is caught.
  const burstNow = Date.parse('2026-12-07T07:10:00.000Z')
  t.mock.timers.setTime(burstNow)
  const exactSource = {
    profile,
    kind: 'direct',
    id: 'peer',
    enabledAfter: '2026-12-07T07:00:00.000Z',
  }
  const sharedTimestamp = '2026-12-07T07:09:50.000Z'
  const sameTsBatch = Array.from({ length: MAX_SEEN_IDS + 1 }, (_, index) => ({
    openMessageId: `same-ts-${index}`,
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: `msg ${index}`,
    createTime: sharedTimestamp,
  }))
  const pages = [
    sameTsBatch.slice(0, 100),
    sameTsBatch.slice(100, 200),
    sameTsBatch.slice(200, 300),
    sameTsBatch.slice(300),
  ]

  let burstCheckpoint = { after: '2026-12-07T07:09:45.000Z', cursor: '0' }
  for (let index = 0; index < pages.length; index++) {
    const hasMore = index < pages.length - 1
    state.scopedSearch = wrap(pages[index], hasMore, hasMore ? `page-${index + 2}` : '0')
    const pageResult = await provider.collect(ctx, {
      source: exactSource,
      checkpoint: burstCheckpoint,
    })
    burstCheckpoint = pageResult.nextCheckpoint
    if (hasMore) t.mock.timers.tick(1_000)
  }

  assert.equal(Object.keys(burstCheckpoint.seen).length, MAX_SEEN_IDS)
  assert.ok(Buffer.byteLength(JSON.stringify(burstCheckpoint.seen), 'utf8') <= MAX_SEEN_BYTES)
  assert.equal(burstCheckpoint.overlapAfter, '2026-12-07T07:05:00.000Z')
  assert.ok(Date.parse(burstCheckpoint.overlapAfter) <= Date.parse(sharedTimestamp))

  // Next poll: a late-indexed message sharing the exact same timestamp arrives and must be collected.
  t.mock.timers.tick(15_000)
  const lateMessage = {
    openMessageId: 'same-ts-late-301',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'delayed index message at shared timestamp',
    createTime: sharedTimestamp,
  }
  state.scopedSearch = wrap([lateMessage], false, '0')
  const followUp = await provider.collect(ctx, {
    source: exactSource,
    checkpoint: burstCheckpoint,
  })
  assert.equal(
    calls.filter(call => call.tool === 'searchMessages').at(-1).arguments.start,
    '2026-12-07T07:05:00.000Z'
  )
  assert.deepEqual(
    followUp.events.map(event => event.id),
    ['same-ts-late-301']
  )

  // Case 3: Exact direct inquiry pagination must keep its full 5-minute lookback window so a reply
  // sent 90 seconds before window end that enters the search index after pagination is still caught.
  const inquiryUntilMs = Date.parse('2026-12-07T07:20:00.000Z')
  t.mock.timers.setTime(inquiryUntilMs)
  const { accountId } = activeAccountIdentity({ currentProfile: profile, profiles: accounts })
  const inquirySource = {
    profile,
    accountId,
    kind: 'direct',
    id: 'peer',
    inquiryScope: true,
    enabledAfter: '2026-12-07T07:00:00.000Z',
  }
  const scopedWrap = (messages, hasMore, nextCursor) => ({
    result: {
      complete: !hasMore,
      conversationMessagesList: messages.length
        ? [{ openConversationId: 'direct', singleChat: true, messages }]
        : [],
      hasMore,
      ...(hasMore ? { nextCursor } : {}),
      pagesFetched: 1,
    },
    scope: {
      filterApplied: true,
      requestedConversationIds: ['direct'],
      resultsWithinScope: true,
      sourceComplete: !hasMore,
      targetsValidated: true,
    },
  })
  const page1Reply = {
    openMessageId: 'inq-page-1',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'page 1 message',
    createTime: '2026-12-07T07:19:50.000Z',
  }
  const page2Reply = {
    openMessageId: 'inq-page-2',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'page 2 message',
    createTime: '2026-12-07T07:19:40.000Z',
  }
  const delayed90sReply = {
    openMessageId: 'inq-delayed-90s',
    senderOpenDingTalkId: 'peer',
    sendType: 'user',
    content: 'sent 90s before window end, indexed after pagination',
    createTime: '2026-12-07T07:18:30.000Z',
  }

  state.scopedSearch = scopedWrap([page1Reply], true, 'inq-cursor-2')
  const iq1 = await provider.collect(ctx, {
    source: inquirySource,
    checkpoint: {
      after: '2026-12-07T07:19:45.000Z',
      overlapAfter: '2026-12-07T07:14:45.000Z',
      cursor: '0',
    },
  })
  t.mock.timers.tick(2_000)
  state.scopedSearch = scopedWrap([page2Reply], false, '0')
  const iq2 = await provider.collect(ctx, {
    source: inquirySource,
    checkpoint: iq1.nextCheckpoint,
  })
  assert.equal(iq2.nextCheckpoint.after, '2026-12-07T07:20:00.000Z')
  assert.equal(iq2.nextCheckpoint.overlapAfter, '2026-12-07T07:15:00.000Z')
  assert.ok(Date.parse(iq2.nextCheckpoint.overlapAfter) <= Date.parse(delayed90sReply.createTime))

  t.mock.timers.tick(15_000)
  state.scopedSearch = scopedWrap([page1Reply, page2Reply, delayed90sReply], false, '0')
  const iq3 = await provider.collect(ctx, {
    source: inquirySource,
    checkpoint: iq2.nextCheckpoint,
  })
  assert.equal(
    calls.filter(call => call.tool === 'searchMessages').at(-1).arguments.start,
    '2026-12-07T07:15:00.000Z'
  )
  assert.deepEqual(
    iq3.events.map(event => event.id),
    ['inq-delayed-90s']
  )

  // Follow-up overlap poll re-fetches all 3 messages and emits zero duplicates.
  t.mock.timers.tick(15_000)
  const iq4 = await provider.collect(ctx, {
    source: inquirySource,
    checkpoint: iq3.nextCheckpoint,
  })
  assert.deepEqual(iq4.events, [])
})
