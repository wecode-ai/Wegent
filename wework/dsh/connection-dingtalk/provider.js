import { buildNextCheckpoint, resolveCollectionWindow } from './collection-window.js'
import {
  accountProfiles,
  activeAccountIdentity,
  exactConversation,
  validateDelegatedSource,
  verifiedProfile,
  verifyAccountToken,
} from './delegated-reads.js'
import { createReadCursor } from './read-cursor.js'
import { readImages } from './read-images.js'

const PROVIDER_ID = '@wegent/dsh-connection-dingtalk/dingtalk'
const COMPONENT_ERROR_CODES = new Set([
  'connection_cli_unavailable',
  'connection_cli_request_unavailable',
  'connection_cli_request_failed',
  'connection_cli_failed',
  'dingtalk_component_unavailable',
  'dependency_missing',
  'component_update_required',
  'component_update_failed',
])
const READINESS_ERRORS = new Map([
  ['connector_auth_required', 'auth_required'],
  ['dingtalk_credentials_unavailable', 'auth_required'],
  ['dingtalk_account_changed', 'identity_required'],
  ['dingtalk_permissions_required', 'permissions_required'],
  ...[...COMPONENT_ERROR_CODES].map(code => [code, 'component_unavailable']),
])

export function createProvider() {
  const identities = new Map()
  const displayNames = new Map()
  const readCursors = createReadCursor()
  return {
    async check(ctx, input) {
      if (input?.readiness === true) return connectionReadiness(ctx, input, displayNames)
      let authTarget
      try {
        authTarget = await ctx.cli.describe('dingtalk')
        await requireAuthentication(ctx)
        const account = await enrichAccountDisplay(
          ctx,
          activeAccountIdentity(await readTool(ctx, 'listProfiles')),
          displayNames
        )
        return { status: 'ready', authTarget, ...accountDisplay(account) }
      } catch (error) {
        return {
          status: error.code === 'connector_auth_required' ? 'auth_required' : 'error',
          code: error.code,
          authTarget,
        }
      }
    },
    async listResources(ctx, input) {
      const selected =
        input.profile === undefined
          ? undefined
          : await verifiedProfile(ctx, input.profile, readTool)
      const { profile, accountId } =
        selected ?? activeAccountIdentity(await readTool(ctx, 'listProfiles'))
      if (!selected) await requireAuthentication(ctx)
      const kind = input.kind
      if (!['group', 'direct'].includes(kind)) throw invalid('Invalid conversation kind')
      if (input.scope === 'all') {
        return {
          items: [
            {
              providerId: PROVIDER_ID,
              profile,
              kind,
              id: '*',
              scope: 'all',
              name: kind === 'group' ? '所有群聊中 @我' : '所有联系人私聊',
            },
          ],
          hasMore: false,
        }
      }
      const query = required(input, 'query')
      if (query.length > 256) throw invalid('Search query is too long')
      const args = { query, profile }
      if (kind === 'group' && input.cursor) args.cursor = input.cursor
      let response
      try {
        response = await readTool(ctx, kind === 'group' ? 'searchGroups' : 'searchUsers', args)
      } catch (error) {
        if (
          !['connection_cli_request_unavailable', 'connection_cli_request_failed'].includes(
            error.code
          )
        )
          throw error
        // A token can expire between connection checks. Re-read auth state before
        // showing a generic provider failure.
        if (selected) await verifyAccountToken(ctx, selected, readTool)
        else await requireAuthentication(ctx)
        throw error
      }
      const rows = kind === 'group' ? response.result?.groups : response.result
      if (!Array.isArray(rows)) throw invalid('Invalid search response')
      if (selected) await verifyAccountToken(ctx, selected, readTool)
      return {
        items: rows.map(row => ({
          id: required(row, kind === 'group' ? 'openConversationId' : 'openDingTalkId'),
          name: required(row, kind === 'group' ? 'title' : 'name'),
          kind,
          profile,
          ...(accountId && { accountId }),
          providerId: PROVIDER_ID,
        })),
        hasMore: response.result?.hasMore === true,
        nextCursor: response.result?.nextCursor,
      }
    },
    async validate(ctx, input) {
      required(input, 'id')
      if (
        (input.scope === 'all') !== (input.id === '*') ||
        (input.scope !== undefined && input.scope !== 'all')
      )
        throw invalid('Invalid resource scope')
      required(input, 'profile')
      if (!['group', 'direct'].includes(input.kind)) throw invalid('Invalid conversation kind')
      validateCollection(input)
      if (input.delegated === true) throw invalid('DingTalk delegation has been removed')
      if (input.inquiryScope === true) await verifyInquiryAccount(ctx, input)
      await ownIdentity(ctx, input, identities)
      return input
    },
    async initialize(_ctx, input) {
      return { after: required(input, 'enabledAfter'), cursor: '0' }
    },
    async readSource(ctx, input) {
      const { source } = input
      if (
        source?.providerId !== PROVIDER_ID ||
        !['group', 'direct'].includes(source.kind) ||
        source.scope !== undefined ||
        required(source, 'id') === '*' ||
        /[,\r\n]/.test(source.id)
      )
        throw invalid('Read an exact connected conversation')
      if (source.delegated === true) throw invalid('DingTalk delegation has been removed')
      const state =
        input.cursor === undefined
          ? { ...readWindow(input.query ?? {}), issuedAt: Date.now() }
          : readCursors.decode(source, { ...input.query, cursor: input.cursor })
      if (state.training) {
        const selfId = await reviewOwnerId(ctx, source, identities)
        return trainingHistory(ctx, source, state, selfId, readCursors)
      }
      const selfId = await ownIdentity(ctx, source, identities)
      const page = await readNativePage(ctx, source, state)
      const since = Date.parse(state.start)
      const until = Date.parse(state.end)
      const messages = page.messages.map(message =>
        nativeMessage(message, source, selfId, state.limit)
      )
      const reachedStart = messages.some(message => Date.parse(message.at) < since)
      const items = messages.filter(
        message => Date.parse(message.at) >= since && Date.parse(message.at) <= until
      )
      const hasMore = page.hasMore && !reachedStart
      if (state.includeImages) {
        const originals = new Map()
        for (const message of page.messages) {
          if (!originals.has(message.messageId)) originals.set(message.messageId, message)
        }
        for (const item of items) {
          item.images = await readImages(ctx, source, originals.get(item.id), readTool)
        }
      }
      const time = hasMore ? nextNativeTime(page, state) : undefined
      return {
        items,
        range: { since: state.start, until: state.end },
        hasMore,
        ...(hasMore ? { nextCursor: readCursors.encode(source, { ...state, time }) } : {}),
        contextComplete: !hasMore,
        readOnly: true,
      }
    },
    async collect(ctx, { source, checkpoint }) {
      if (source.delegated === true) throw invalid('DingTalk delegation has been removed')
      validateCollection(source)
      const inquiryAccount =
        source.inquiryScope === true ? await verifyInquiryAccount(ctx, source) : undefined
      const selfId = await ownIdentity(
        ctx,
        inquiryAccount?.accountId ? { ...source, accountId: inquiryAccount.accountId } : source,
        identities
      )
      const now = Date.now()
      const windowState = resolveCollectionWindow(source, checkpoint, now, required)
      const { events, hasMore, nextCursor } = await readMessagePage(
        ctx,
        inquiryAccount ? { ...source, organizationId: inquiryAccount.organizationId } : source,
        {
          start: windowState.start,
          end: windowState.until,
          limit: 100,
          cursor: windowState.cursor,
        },
        selfId,
        windowState.seen
      )
      if (inquiryAccount) await verifyAccountToken(ctx, inquiryAccount, readTool)
      const nextCheckpoint = buildNextCheckpoint(windowState, { events, hasMore, nextCursor }, now)
      return {
        events,
        nextCheckpoint,
        hasMore: hasMore || windowState.catchingUp,
      }
    },
  }
}

async function verifyInquiryAccount(ctx, source) {
  const identity = await verifiedProfile(ctx, required(source, 'profile'), readTool)
  if (identity.accountId !== required(source, 'accountId'))
    throw Object.assign(new Error('The inquiry DingTalk account changed'), {
      code: 'dingtalk_account_changed',
    })
  if (source.scope === 'all' || source.id === '*')
    throw invalid('An inquiry requires one exact chat')
  return identity
}

function messageSentAt(message) {
  const at = required(message, 'createTime')
  if (!Number.isFinite(Date.parse(at))) throw invalid('Invalid DingTalk message send time')
  return at
}

function nativeMessage(message, source, ownId, limit) {
  const text = required(message, 'text')
  const budget = Math.min(20000, Math.floor(24000 / limit))
  const conversationId = required(message, 'conversationId')
  if (source.kind === 'group' && conversationId !== source.id)
    throw invalid('Native message belongs to another conversation')
  return {
    id: required(message, 'messageId'),
    eventType: 'message.received',
    at: messageSentAt(message),
    text: text.slice(0, budget),
    truncated: text.length > budget,
    senderId: message.senderId ?? null,
    senderName: message.sender ?? null,
    isOwn: message.senderId === ownId,
    isSelfConversation: source.kind === 'direct' && source.id === ownId,
    conversationId,
    topicId: message.threadId ?? null,
    ...(message.quotedMessage ? { quotedMessage: boundedQuote(message.quotedMessage) } : {}),
  }
}

function boundedQuote(value) {
  const json = JSON.stringify(value)
  return { text: json.slice(0, 2000), truncated: json.length > 2000 }
}

function readWindow(input) {
  const now = Date.now()
  const start = input.since === undefined ? new Date(now - 86400000).toISOString() : input.since
  const since = typeof start === 'string' ? Date.parse(start) : NaN
  const limit = input.limit === undefined ? 20 : input.limit
  const includeImages = input.includeImages ?? false
  if (
    typeof includeImages !== 'boolean' ||
    !Number.isFinite(since) ||
    (input.trainingUntil === undefined && since < now - 7 * 86400000) ||
    since > now ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 20
  )
    throw invalid('Read at most twenty messages from the past seven days')
  if (input.trainingUntil !== undefined) {
    const end = Date.parse(input.trainingUntil)
    if (!Number.isFinite(end) || end <= since || end > now || includeImages)
      throw invalid('Invalid training window')
    const earliest = now - 7 * 86400000
    return {
      start: new Date(Math.max(since, earliest)).toISOString(),
      requestedStart: start,
      end: input.trainingUntil,
      limit,
      training: true,
      ...(since < earliest ? { coverageGap: { since, through: Math.min(earliest, end) } } : {}),
    }
  }
  return { start, end: new Date(now).toISOString(), limit, includeImages }
}

async function readNativePage(ctx, source, state) {
  const group = source.kind === 'group'
  const page = await readTool(ctx, group ? 'listConversation' : 'listDirectConversation', {
    [group ? 'group' : 'peer']: source.id,
    profile: source.profile,
    time: state.time ?? state.end,
    limit: String(state.limit),
  })
  validateNativePage(page, state.limit)
  return page
}

function nextNativeTime(page, state) {
  const time = required(page.nextPage, 'time')
  if (!Number.isFinite(Date.parse(time)) || time === (state.time ?? state.end))
    throw invalid('Invalid native conversation pagination')
  return time
}

async function trainingHistory(ctx, source, state, ownId, readCursors) {
  const mentions = source.kind === 'group' && source.collectionKey !== 'all-messages'
  const coverage = {
    reviewCoverage: mentions || state.coverageGap ? 'partial' : 'complete',
    ...(state.coverageGap ? { coverageGap: state.coverageGap } : {}),
  }
  if (Date.parse(state.start) >= Date.parse(state.end))
    return { items: [], hasMore: false, ...coverage }
  const { rows, conversationId, continuation } = mentions
    ? await trainingMentions(ctx, source, state)
    : await trainingConversation(ctx, source, state)
  const budget = Math.min(20000, Math.floor(24000 / Math.max(1, rows.length)))
  const items = rows.map(message =>
    trainingItem(message, source, state, ownId, conversationId, budget)
  )
  return {
    items,
    hasMore: Boolean(continuation),
    ...coverage,
    ...(continuation
      ? { nextCursor: readCursors.encode(source, { ...state, ...continuation }) }
      : {}),
  }
}

async function trainingConversation(ctx, source, state) {
  const page = await readNativePage(ctx, source, state)
  const start = Date.parse(state.start)
  const end = Date.parse(state.end)
  const conversationId =
    source.kind === 'group' ? source.id : (page.messages[0]?.conversationId ?? state.conversationId)
  if (state.conversationId && conversationId !== state.conversationId)
    throw invalid('Native conversation changed between review pages')
  const ids = new Set()
  let reachedStart = false
  for (const message of page.messages) {
    if (!conversationId || message.conversationId !== conversationId)
      throw invalid('Native message belongs to another conversation')
    const at = Date.parse(messageSentAt(message))
    if (at < start) reachedStart = true
    if (at < start || at >= end) continue
    const id = required(message, 'messageId')
    if (/[,\r\n]/.test(id) || ids.has(id)) throw invalid('Invalid native message identity')
    ids.add(id)
  }
  const continuation =
    page.hasMore && !reachedStart ? { time: nextNativeTime(page, state), conversationId } : null
  if (!ids.size) return { rows: [], conversationId, continuation }
  const response = await readTool(ctx, 'listMessagesByIds', {
    profile: source.profile,
    ids: [...ids].join(','),
  })
  const details = response.result?.messages
  if (!Array.isArray(details) || details.length !== ids.size)
    throw invalid('Incomplete native message details')
  for (const message of details) {
    if (message.openConversationId !== conversationId || !ids.delete(message.openMessageId))
      throw invalid('Message details do not match the native page')
  }
  return { rows: details, conversationId, continuation }
}

async function trainingMentions(ctx, source, state) {
  const cursor = state.nativeCursor ?? '0'
  const response = await readTool(ctx, 'listMentions', {
    group: source.id,
    profile: source.profile,
    start: state.start,
    end: state.end,
    limit: String(state.limit),
    cursor,
  })
  const { conversationMessagesList, hasMore, nextCursor } = response.result ?? {}
  if (conversationMessagesList === undefined && response.success === true && hasMore === false)
    return { rows: [], conversationId: source.id, continuation: null }
  if (
    typeof hasMore !== 'boolean' ||
    !Array.isArray(conversationMessagesList) ||
    (hasMore && (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor))
  )
    throw invalid('Incomplete attributed mention history')
  const rows = []
  for (const conversation of conversationMessagesList) {
    if (
      conversation.openConversationId !== source.id ||
      conversation.singleChat !== false ||
      !Array.isArray(conversation.messages)
    )
      throw invalid('Attributed mentions belong to another conversation')
    rows.push(
      ...conversation.messages.filter(message => {
        const at = Date.parse(messageSentAt(message))
        return at >= Date.parse(state.start) && at < Date.parse(state.end)
      })
    )
  }
  if (rows.length > state.limit) throw invalid('Training page exceeds its declared limit')
  return {
    rows,
    conversationId: source.id,
    continuation: hasMore ? { nativeCursor: nextCursor } : null,
  }
}

function trainingItem(message, source, state, ownId, conversationId, budget) {
  const at = Date.parse(messageSentAt(message))
  if (at < Date.parse(state.start) || at >= Date.parse(state.end))
    throw invalid('Attributed message lies outside the native review window')
  const own = message.senderOpenDingTalkId === ownId
  const tagged = message.messageAiSendFlag !== undefined
  let author = 'unknown'
  if (own && tagged) author = 'accountAutomation'
  else if (
    !tagged &&
    message.sendType === 'user' &&
    typeof message.senderOpenDingTalkId === 'string'
  )
    author = own ? 'owner' : 'participant'
  if (typeof message.content !== 'string') throw invalid('Missing attributed message content')
  return {
    id: required(message, 'openMessageId'),
    at: new Date(at).toISOString(),
    text: message.content.slice(0, budget),
    truncated: message.content.length > budget,
    author,
    ...(author === 'participant' ? { participantId: message.senderOpenDingTalkId } : {}),
    conversationId,
    isSelfConversation: source.kind === 'direct' && source.id === ownId,
    quotedMessageId: message.quotedMessage?.openMessageId ?? null,
    topicId: message.openConvThreadId ?? null,
  }
}

async function delegatedMessagePageRequest(ctx, source, window) {
  const conversationId = await exactConversation(
    ctx,
    source,
    window.end,
    readTool,
    validateNativePage
  )
  if (!conversationId) return undefined
  const args = { ...window, limit: String(window.limit), profile: required(source, 'profile') }
  if (source.kind === 'group') {
    return { tool: 'listMentions', args: { ...args, group: conversationId }, conversationId }
  }
  return {
    tool: 'searchMessages',
    args: { ...args, conversationIds: conversationId, senderIds: source.id },
    conversationId,
  }
}

async function readMessagePage(ctx, source, window, ownId, seenIds) {
  let selfConversationId
  if (source.kind === 'direct' && source.scope !== 'all' && source.id === ownId) {
    const page = await readTool(ctx, 'listDirectConversation', {
      peer: ownId,
      profile: required(source, 'profile'),
      time: window.end,
      limit: '1',
    })
    validateNativePage(page, 1)
    if (!page.messages.length) {
      if (page.hasMore) throw invalid('Missing native self conversation message')
      return { events: [], hasMore: false, nextCursor: '0' }
    }
    selfConversationId = required(page.messages[0], 'conversationId')
  }
  const args = { ...window, limit: String(window.limit), profile: required(source, 'profile') }
  const allMessages = source.collectionKey === 'all-messages'
  if (source.scope !== 'all') {
    if (source.kind === 'group')
      args[allMessages ? 'conversationIds' : 'group'] = required(source, 'id')
    else args.senderIds = required(source, 'id')
  }
  if (source.inquiryScope === true) {
    if (source.kind === 'direct') {
      const conversation = await exactConversation(
        ctx,
        source,
        window.end,
        readTool,
        validateNativePage
      )
      if (!conversation) throw invalid('The inquiry conversation is not visible yet')
      args.conversationIds = conversation
    } else {
      args.senderIds = required(source, 'inquiryRecipientId')
    }
  }
  const tool = source.kind === 'group' && !allMessages ? 'listMentions' : 'searchMessages'
  return readCollectedMessagePage(
    ctx,
    source,
    window,
    ownId,
    { tool, args },
    { selfConversationId, seenIds }
  )
}

async function readCollectedMessagePage(ctx, source, window, ownId, { tool, args }, options) {
  const isGroup = source.kind === 'group'
  const poll = {
    ...(isGroup
      ? { groupId: source.id }
      : {
          kind: source.kind,
          targetId: source.id,
          ...(args.conversationIds ? { conversationId: args.conversationIds } : {}),
        }),
    ...(source.inquiryScope === true ? { inquiryScope: true } : {}),
    start: window.start,
    end: window.end,
    firstPage: window.cursor === '0',
    tool,
  }
  if (isGroup) console.info('[wework-dingtalk-collection] poll started', JSON.stringify(poll))
  const filtered = []
  let alreadyCollectedCount = 0
  let returned
  let page
  let errorCode
  try {
    const response = await readTool(ctx, tool, args)
    const conversations = response.result?.conversationMessagesList
    returned = Array.isArray(conversations)
      ? conversations.map(conversation => ({
          conversationId: diagnosticId(conversation?.openConversationId),
          messageIds: Array.isArray(conversation?.messages)
            ? conversation.messages.map(message => diagnosticId(message?.openMessageId))
            : null,
        }))
      : null
    if (source.inquiryScope === true)
      validateInquiryMessagePage(response, args.conversationIds, source.kind)
    const normalized = messagePage(source, response, ownId, window.cursor, {
      ...options,
      reportFilter: entry => filtered.push(entry),
    })
    const events = options.seenIds?.size
      ? normalized.events.filter(event => {
          if (!options.seenIds.has(event.id)) return true
          alreadyCollectedCount++
          return false
        })
      : normalized.events
    page = { ...normalized, events }
    return page
  } catch (error) {
    errorCode = typeof error?.code === 'string' ? error.code : null
    throw error
  } finally {
    const shouldLog =
      isGroup ||
      !page ||
      page.events.length > 0 ||
      page.hasMore ||
      filtered.length > 0 ||
      errorCode !== undefined
    if (shouldLog) {
      console.info(
        '[wework-dingtalk-collection] poll finished',
        JSON.stringify({
          ...poll,
          outcome: page ? 'normalized' : returned === undefined ? 'request_failed' : 'invalid_page',
          ...(errorCode ? { errorCode } : {}),
          returned,
          filtered,
          ...(alreadyCollectedCount > 0 ? { alreadyCollectedCount } : {}),
          acceptedMessageIds: page?.events.map(event => event.id),
          hasMore: page?.hasMore,
        })
      )
    }
  }
}

function diagnosticId(value) {
  return typeof value === 'string' ? value : null
}

function validateCollection(source) {
  if (source.collectionKey === undefined) return
  if (
    source.collectionKey !== 'all-messages' ||
    source.kind !== 'group' ||
    (source.scope === 'all'
      ? required(source, 'id') !== '*'
      : source.scope !== undefined || required(source, 'id') === '*') ||
    /[,\r\n]/.test(source.id)
  )
    throw invalid('Invalid group all-message scope')
}

function validateNativePage(page, limit) {
  if (
    page.contractVersion !== 'im.message-list.v1' ||
    !Array.isArray(page.messages) ||
    page.messages.length > limit ||
    page.paginationKnown !== true ||
    typeof page.hasMore !== 'boolean' ||
    page.failedCount !== 0 ||
    page.partial === true
  )
    throw invalid('Incomplete native conversation response')
}

function messagePage(source, response, ownId, cursor, options) {
  const events = normalizeMessages(source, response, ownId, options.selfConversationId, options)
  if (typeof response.result?.hasMore !== 'boolean') throw invalid('Missing pagination state')
  const hasMore = response.result.hasMore
  const nextCursor = hasMore ? required(response.result, 'nextCursor') : '0'
  if (hasMore && nextCursor === cursor) throw invalid('Pagination cursor did not advance')
  return { events, hasMore, nextCursor }
}

export function normalizeMessages(source, response, ownId, selfConversationId, options = {}) {
  const { reportFilter } = options
  if (
    response.success === true &&
    response.result?.hasMore === false &&
    response.result.conversationMessagesList === undefined &&
    typeof response.result.nextCursor === 'string'
  )
    return []
  const conversations = response.result?.conversationMessagesList
  if (!Array.isArray(conversations)) throw invalid('Missing conversation messages')
  const events = []
  for (const conversation of conversations) {
    if (typeof conversation.singleChat !== 'boolean') throw invalid('Missing conversation kind')
    const direct = conversation.singleChat
    if (direct !== (source.kind === 'direct')) {
      reportFilter?.({
        conversationId: diagnosticId(conversation.openConversationId),
        reason: 'conversation_kind_mismatch',
      })
      continue
    }
    const conversationId = required(conversation, 'openConversationId')
    if (!direct && source.scope !== 'all' && conversationId !== source.id) {
      reportFilter?.({ conversationId, reason: 'group_mismatch' })
      continue
    }
    if (!Array.isArray(conversation.messages)) throw invalid('Missing messages')
    for (const message of conversation.messages) {
      // Bot notifications can come from another account and feed our own task output back in.
      const automated = message.sendType === 'robot' || message.messageAiSendFlag !== undefined
      if (automated) {
        reportFilter?.({
          conversationId,
          messageId: diagnosticId(message.openMessageId),
          reason: message.sendType === 'robot' ? 'robot_message' : 'ai_generated_message',
        })
        continue
      }
      const sender = required(message, 'senderOpenDingTalkId')
      if (source.inquiryScope === true && !direct && sender !== source.inquiryRecipientId) {
        reportFilter?.({
          conversationId,
          messageId: diagnosticId(message.openMessageId),
          reason: 'inquiry_recipient_mismatch',
        })
        continue
      }
      const isOwn = sender === ownId
      const manualSelfMessage =
        message.sendType === 'user' &&
        (!direct ||
          (source.scope !== 'all' && source.id === ownId && conversationId === selfConversationId))
      const filteredOwn = isOwn && !manualSelfMessage
      if (filteredOwn || (direct && source.scope !== 'all' && sender !== source.id)) {
        reportFilter?.({
          conversationId,
          messageId: diagnosticId(message.openMessageId),
          reason: filteredOwn ? 'non_manual_own_message' : 'sender_mismatch',
        })
        continue
      }
      const at = messageSentAt(message)
      const content =
        typeof message.content === 'string' && message.content.trim() ? message.content : undefined
      if (!content && isTextMessage(message)) throw invalid('Missing content')
      events.push({
        id: required(message, 'openMessageId'),
        eventType: 'message.received',
        text: content ?? '[Non-text message]',
        senderId: sender,
        senderName: message.sender ?? null,
        isOwn,
        isSelfConversation: direct && manualSelfMessage && isOwn,
        at,
        conversationId,
        quotedMessageId: message.quotedMessage?.openMessageId ?? null,
        topicId: message.openConvThreadId ?? null,
        ...(source.scope === 'all'
          ? {
              resource: {
                id: direct ? sender : conversationId,
                kind: source.kind,
                name: direct ? message.sender || sender : conversation.title || conversationId,
              },
            }
          : {}),
      })
    }
  }
  return events
}

function validateInquiryMessagePage(response, conversationId, kind) {
  const scoped = verifyScopedMessagePage(response, conversationId)
  const expectSingle = kind === 'direct' ? true : kind === 'group' ? false : null
  if (
    (!scoped && response.success !== true) ||
    response.result?.conversationMessagesList?.some(
      row =>
        row.openConversationId !== conversationId ||
        (expectSingle !== null &&
          typeof row.singleChat === 'boolean' &&
          row.singleChat !== expectSingle)
    )
  )
    throw invalid('DingTalk inquiry read did not verify its exact conversation')
}

function verifyScopedMessagePage(response, conversationId) {
  const { result, scope } = response
  if (response.partial === true || result?.partial === true)
    throw invalid('DingTalk returned partial conversation history')
  if (scope === undefined && result?.complete === undefined) return false

  // DWS verifies the requested conversation and aggregates scoped searches without a success flag.
  const requested = scope?.requestedConversationIds
  if (
    response.success === false ||
    response.ok === false ||
    response.error != null ||
    response.errorCode != null ||
    scope?.filterApplied !== true ||
    scope.targetsValidated !== true ||
    scope.resultsWithinScope !== true ||
    !Array.isArray(requested) ||
    requested.length !== 1 ||
    requested[0] !== conversationId ||
    !Array.isArray(result?.conversationMessagesList) ||
    !Number.isSafeInteger(result.pagesFetched) ||
    result.pagesFetched < 1
  )
    throw invalid('DingTalk could not verify the exact search scope')

  if (result.hasMore === false && result.complete === true && scope.sourceComplete === true)
    return true
  if (
    result.hasMore === true &&
    typeof result.complete === 'boolean' &&
    typeof scope.sourceComplete === 'boolean' &&
    typeof result.nextCursor === 'string' &&
    result.nextCursor.trim()
  )
    return true
  throw invalid('DingTalk scoped search did not finish or supply a continuation')
}

function isTextMessage(message) {
  const type = message.messageType ?? message.msgType ?? message.contentType
  return type === undefined || (typeof type === 'string' && type.toLowerCase() === 'text')
}

function accountDisplay({ profile, accountId, accountName, organizationId, organizationName }) {
  return { profile, accountId, accountName, organizationId, organizationName }
}

function nonEmptyDisplayText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

async function enrichAccountDisplay(ctx, account, cache) {
  if (!account?.profile || (account.accountName && account.organizationName)) return account
  const cached = cache?.get(account.profile)
  if (cached && cached.expiresAt > Date.now()) {
    return {
      ...account,
      accountName: account.accountName ?? cached.accountName,
      organizationName: account.organizationName ?? cached.organizationName,
    }
  }
  try {
    const result = await readTool(ctx, 'getSelf', { profile: account.profile })
    const employee = Array.isArray(result?.result) ? result.result[0]?.orgEmployeeModel : undefined
    const accountName =
      account.accountName ??
      nonEmptyDisplayText(employee?.orgUserName) ??
      nonEmptyDisplayText(employee?.name) ??
      nonEmptyDisplayText(employee?.nick)
    const organizationName = account.organizationName ?? nonEmptyDisplayText(employee?.orgName)
    if (cache && (accountName || organizationName)) {
      cache.set(account.profile, {
        accountName,
        organizationName,
        expiresAt: Date.now() + 5 * 60_000,
      })
    }
    return { ...account, accountName, organizationName }
  } catch {
    return account
  }
}

async function connectionReadiness(ctx, { profile, sources }, displayNames) {
  const details = {}
  try {
    details.authTarget = await ctx.cli.describe('dingtalk')
    const component = await readTool(ctx, 'componentInfo')
    if (!['managed', 'bundled', 'external'].includes(component.componentSource))
      throw componentUnavailable('Missing component source')
    if (typeof component.version !== 'string' || !component.version.trim())
      throw componentUnavailable('Missing component version')
    details.component = {
      source: component.componentSource,
      version: component.version,
    }

    const profiles = accountProfiles(await readTool(ctx, 'listProfiles'))
    const current = [...profiles.values()].filter(({ row }) => row.isCurrent === true)
    details.candidates = [...profiles.values()]
      .filter(({ row }) => row.status === 'active')
      .map(({ identity }) => readinessIdentity(identity))
    const selected =
      profile === undefined
        ? current.length === 1 && current[0].row.isOrgCurrent === true
          ? current[0]
          : undefined
        : profiles.get(profile)
    if (!selected)
      return {
        ...details,
        status: details.candidates.length ? 'identity_required' : 'auth_required',
      }
    details.identity = readinessIdentity(selected.identity)
    await verifyAccountToken(ctx, selected.identity, readTool)
    const enriched = await enrichAccountDisplay(ctx, selected.identity, displayNames)
    details.identity = readinessIdentity(enriched)
    const read = await verifyMessageRead(ctx, selected.identity, sources)
    if (read === 'verified') await verifyAccountToken(ctx, selected.identity, readTool)
    return { ...details, status: 'ready', permissions: { read, reply: 'unverified' } }
  } catch (error) {
    return {
      ...details,
      status: READINESS_ERRORS.get(error.code) ?? 'error',
      code: error.code ?? 'dingtalk_response_invalid',
    }
  }
}

function readinessIdentity(identity) {
  return {
    ...accountDisplay(identity),
    accountName: identity.accountName ?? identity.userId,
    organizationName: identity.organizationName ?? identity.organizationId,
  }
}

async function verifyMessageRead(ctx, identity, sources) {
  if (sources === undefined) return 'unchecked'
  if (!Array.isArray(sources) || !sources.length) throw invalid('Select a conversation')
  const end = Date.now()
  const window = {
    start: new Date(end - 1000).toISOString(),
    end: new Date(end).toISOString(),
    limit: 1,
    cursor: '0',
  }
  for (const item of sources) {
    const source = { ...item, ...accountDisplay(identity), delegated: true }
    validateDelegatedSource(source)
    const request = await delegatedMessagePageRequest(ctx, source, window)
    if (!request) throw invalid('Message read permission could not be verified')
    const { tool, args, conversationId } = request
    const response = await readTool(ctx, tool, args)
    const { hasMore, conversationMessagesList, nextCursor } = response.result ?? {}
    const scoped = verifyScopedMessagePage(response, conversationId)
    if (
      response.success === true &&
      hasMore === false &&
      conversationMessagesList === undefined &&
      typeof nextCursor === 'string'
    )
      continue
    if (
      (!scoped && response.success !== true) ||
      typeof hasMore !== 'boolean' ||
      !Array.isArray(conversationMessagesList) ||
      conversationMessagesList.some(
        conversation =>
          conversation.openConversationId !== conversationId ||
          conversation.singleChat !== (source.kind === 'direct') ||
          !Array.isArray(conversation.messages)
      )
    )
      throw invalid('Message read permission could not be verified')
  }
  return 'verified'
}

async function requireAuthentication(ctx) {
  const response = await readTool(ctx, 'authStatus')
  if (response.authenticated !== true || response.token_valid === false)
    throw Object.assign(new Error('Authorize the account'), {
      code: 'connector_auth_required',
    })
  return response
}

async function reviewOwnerId(ctx, source, cache) {
  const profile = required(source, 'profile')
  const cached = cache.get(profile)
  if (cached && cached.expiresAt > Date.now()) return cached.id
  const result = await readTool(ctx, 'getSelf', { profile })
  if (!Array.isArray(result.result) || result.result.length !== 1)
    throw invalid('Cannot verify the connected DingTalk account')
  const id = required(result.result[0].orgEmployeeModel, 'openDingTalkId')
  cache.set(profile, { id, expiresAt: Date.now() + 60_000 })
  return id
}

async function ownIdentity(ctx, source, cache) {
  const profile = required(source, 'profile')
  const cacheKey = source.accountId ? `${profile}:${source.accountId}` : profile
  const cached = cache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.id
  const account = (await readTool(ctx, 'listProfiles')).profiles?.find(
    row => row.profile === profile
  )
  if (!account)
    throw Object.assign(new Error('Authorize the account'), {
      code: 'connector_auth_required',
    })
  if (typeof account.userName !== 'string' || !account.userName.trim())
    return reviewOwnerId(ctx, source, cache)
  const users = await readTool(ctx, 'searchUsers', {
    query: account.userName,
    profile,
  })
  const user = users.result?.find(row => row.userId === account.userId)
  const id = required(user, 'openDingTalkId')
  cache.set(cacheKey, { id, expiresAt: Date.now() + 60_000 })
  return id
}

function required(value, key) {
  if (typeof value?.[key] !== 'string' || !value[key].trim()) throw invalid(`Missing ${key}`)
  return value[key]
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'dingtalk_response_invalid' })
}

function componentUnavailable(message) {
  return Object.assign(new Error(message), { code: 'dingtalk_component_unavailable' })
}

async function readTool(ctx, tool, args = {}) {
  const response = await ctx.cli.callTool('dingtalk', { tool, arguments: args })
  if (
    !response ||
    typeof response !== 'object' ||
    response.success === false ||
    response.ok === false
  ) {
    const code = response?.error?.code ?? response?.errorCode ?? response?.code
    if (['need_login', 'AUTH_REQUIRED', 'connector_auth_required', 'NOT_LOGGED_IN'].includes(code))
      throw Object.assign(new Error('Authorize the account'), {
        code: 'connector_auth_required',
      })
    throw invalid('DingTalk tool request failed')
  }
  return response
}
