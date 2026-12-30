import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatEmailReviewRow,
  isValidEmail,
  normalizeMessageTime,
  parseHeaderIds,
  parseSingleAddress,
  readEmailWindow,
} from './email-helpers.js'

test('isValidEmail validates syntax and rejects header injection or oversized inputs', () => {
  assert.equal(isValidEmail('alice@example.com'), true)
  assert.equal(isValidEmail('alice+tag@sub.example.co'), true)
  for (const invalid of [
    '',
    'not-an-email',
    'alice@localhost',
    ' alice@example.com',
    'alice@example.com\r\nBcc: bob@example.com',
    'alice@example.com\0',
    'a@b.c,d@e.f',
    `${'a'.repeat(1020)}@example.com`,
    null,
    42,
  ]) {
    assert.equal(isValidEmail(invalid), false)
  }
})

test('parseSingleAddress parses single mailbox headers and rejects multi-recipient strings', () => {
  assert.deepEqual(parseSingleAddress('alice@example.com'), {
    address: 'alice@example.com',
    name: '',
  })
  assert.deepEqual(parseSingleAddress('Alice Example <alice@example.com>'), {
    address: 'alice@example.com',
    name: 'Alice Example',
  })
  assert.deepEqual(parseSingleAddress('"Example, \\"Alice\\"" <alice@example.com>'), {
    address: 'alice@example.com',
    name: 'Example, "Alice"',
  })
  assert.deepEqual(parseSingleAddress('"Alice\\\\" <alice@example.com>'), {
    address: 'alice@example.com',
    name: 'Alice\\',
  })
  assert.deepEqual(parseSingleAddress({ address: ' bob@example.com ', name: ' Bob ' }), {
    address: 'bob@example.com',
    name: 'Bob',
  })
  for (const invalid of [
    '',
    'alice@example.com, bob@example.com',
    'Alice, Bob <bob@example.com>',
    'Alice <alice@example.com>\r\n',
    '"Alice\\" <alice@example.com>',
    '"Alice\\\\\\" <alice@example.com>',
    '"Alice\x07" <alice@example.com>',
    '"Alice\x1f" <alice@example.com>',
    '"Alice\x7f" <alice@example.com>',
    { address: 'bob@example.com', name: 'Bob\x07' },
    'Alice <bad>',
    { address: 'invalid' },
    null,
  ]) {
    assert.equal(parseSingleAddress(invalid), null)
  }
})

test('parseHeaderIds extracts unique RFC 5322 message ids and ignores malformed tokens', () => {
  assert.deepEqual(parseHeaderIds('<root@example.com> <parent@example.com> <root@example.com>'), [
    '<root@example.com>',
    '<parent@example.com>',
  ])
  assert.deepEqual(parseHeaderIds(['<a@x.test> invalid', '<b@x.test>', null]), [
    '<a@x.test>',
    '<b@x.test>',
  ])
  assert.deepEqual(parseHeaderIds(`invalid <> <${'a'.repeat(997)}>`), [])
})

test('normalizeMessageTime converts Date, ISO, RFC 2822, and Unix timestamps to ISO strings', () => {
  const expected = '2026-01-02T03:04:05.000Z'
  const ms = Date.parse(expected)
  assert.equal(normalizeMessageTime(new Date(ms)), expected)
  assert.equal(normalizeMessageTime(expected), expected)
  assert.equal(normalizeMessageTime('Fri, 02 Jan 2026 03:04:05 +0000'), expected)
  assert.equal(normalizeMessageTime(ms), expected)
  assert.equal(normalizeMessageTime(Math.floor(ms / 1000)), expected)
  assert.equal(normalizeMessageTime(String(ms)), expected)
  assert.equal(normalizeMessageTime(String(Math.floor(ms / 1000))), expected)
  for (const invalid of ['', 'not-a-date', Number.NaN, Number.POSITIVE_INFINITY, null, {}]) {
    assert.equal(normalizeMessageTime(invalid), null)
  }
})

test('readEmailWindow validates bounds and clamps review history to seven days', () => {
  const now = Date.parse('2026-06-15T12:00:00.000Z')
  const defaultWindow = readEmailWindow({}, { now })
  assert.equal(defaultWindow.review, false)
  assert.equal(defaultWindow.limit, 20)
  assert.equal(defaultWindow.since.toISOString(), '2026-06-14T12:00:00.000Z')
  assert.equal(defaultWindow.until.toISOString(), '2026-06-15T12:00:00.000Z')

  const reviewWindow = readEmailWindow(
    {
      since: '2026-05-01T00:00:00.000Z',
      trainingUntil: '2026-06-15T00:00:00.000Z',
      limit: 5,
    },
    { now }
  )
  assert.equal(reviewWindow.review, true)
  assert.equal(reviewWindow.requestedStart, Date.parse('2026-05-01T00:00:00.000Z'))
  assert.equal(reviewWindow.since.toISOString(), '2026-06-08T12:00:00.000Z')
  assert.equal(reviewWindow.until.toISOString(), '2026-06-15T00:00:00.000Z')
  assert.equal(reviewWindow.limit, 5)

  assert.throws(() => readEmailWindow({ since: '2026-06-01T00:00:00.000Z' }, { now }), {
    code: 'email_read_range_invalid',
  })
  assert.throws(() => readEmailWindow({ limit: 0 }, { now }), { code: 'email_read_range_invalid' })
  assert.throws(() => readEmailWindow({ trainingUntil: '2026-06-16T00:00:00.000Z' }, { now }), {
    code: 'email_read_range_invalid',
  })
})

test('formatEmailReviewRow threads messages, marks owner candidates, and enforces text budgets', () => {
  const row = formatEmailReviewRow(
    {
      messageId: '<reply@example.com>',
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
    },
    {
      id: 'fallback:1',
      at: '2026-06-15T10:00:00.000Z',
      from: 'Owner@Example.com',
      text: 'x'.repeat(2000),
      truncated: false,
    },
    'owner@example.com',
    20
  )
  assert.deepEqual(row, {
    id: '<reply@example.com>',
    at: '2026-06-15T10:00:00.000Z',
    text: 'x'.repeat(1200),
    truncated: true,
    author: 'accountCandidate',
    conversationId: '<root@example.com>',
    topicId: '<root@example.com>',
    quotedMessageId: '<parent@example.com>',
  })

  const fallback = formatEmailReviewRow(
    { messageId: 'bad-id' },
    { id: 'uid:2', at: '2026-06-15T10:00:00.000Z', from: 'owner@example.com', text: 'hello' },
    'owner@example.com',
    1
  )
  assert.equal(fallback.id, 'uid:2')
  assert.equal(fallback.author, 'unknown')
  assert.equal(fallback.conversationId, 'uid:2')
  assert.equal(fallback.quotedMessageId, null)
  assert.equal(fallback.truncated, false)
})
