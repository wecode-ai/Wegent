import assert from 'node:assert/strict'
import test from 'node:test'
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createEmailAccounts, leapfrogSearch, selectQuerySearchGrams } from './email-accounts.js'
import { createCloudEmailAccounts } from './email-cloud-accounts.js'
import { loadRuntimeModule, mailError } from './email-client.js'
import { createOrderedBTree } from './email-ordered-btree.js'
import { createFileSecureStorage } from './email-storage.js'
import { apply as applyEmailRuntime, inject as emailRuntimeInject } from './index.js'

function storage() {
  const values = new Map()
  return {
    get: async key => values.get(key),
    set: async (key, value) => values.set(key, value),
    delete: async key => values.delete(key),
    values,
  }
}

const config = {
  email: 'owner@example.com',
  username: 'owner@example.com',
  password: 'test-only',
  imap: { host: 'imap.example.com', port: 993, secure: true },
  smtp: { host: 'smtp.example.com', port: 465, secure: true },
}

test('ordered B+tree preserves sorted order, lower-bound seeks, and range scans across splits and merges', () => {
  const tree = createOrderedBTree()
  const reference = new Map()
  for (let i = 0; i < 120; i++) {
    const key = ((i * 37) % 120) + 1
    tree.set(key, `v-${key}`)
    reference.set(key, `v-${key}`)
  }
  assert.equal(tree.size, reference.size)
  for (let i = 1; i <= 120; i += 2) {
    assert.equal(tree.delete(i), true)
    reference.delete(i)
  }
  assert.equal(tree.delete(999), false)
  for (let i = 1; i <= 40; i += 4) {
    tree.set(i, `re-${i}`)
    reference.set(i, `re-${i}`)
  }
  const expectedKeys = [...reference.keys()].sort((a, b) => a - b)
  assert.equal(tree.size, expectedKeys.length)
  assert.deepEqual(
    tree.values(),
    expectedKeys.map(key => reference.get(key))
  )
  assert.equal(tree.lowerBoundKey(1), expectedKeys[0])
  assert.equal(
    tree.lowerBoundKey(51),
    expectedKeys.find(key => key >= 51)
  )
  assert.equal(tree.lowerBoundKey(999), undefined)
  assert.deepEqual(tree.keysAfter(40, 5), expectedKeys.filter(key => key > 40).slice(0, 5))
  assert.deepEqual(
    tree.rangeAfter(40, 5),
    expectedKeys
      .filter(key => key > 40)
      .slice(0, 5)
      .map(key => reference.get(key))
  )
})

test('file secure storage encrypts credentials at rest, rejects tampering, and blocks path traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-email-storage-'))
  try {
    const store = createFileSecureStorage(root)
    const accounts = store.scope('email-accounts')
    assert.equal(await accounts.get('accounts'), undefined)
    await accounts.set('accounts', JSON.stringify({ id1: { password: 'super-secret-value' } }))
    const encryptedFile = join(root, 'email-accounts.accounts.enc.json')
    const rawOnDisk = await readFile(encryptedFile, 'utf8')
    assert.equal(rawOnDisk.includes('super-secret-value'), false)

    const reopened = createFileSecureStorage(root).scope('email-accounts')
    assert.equal(JSON.parse(await reopened.get('accounts')).id1.password, 'super-secret-value')

    const parsed = JSON.parse(rawOnDisk)
    parsed.data = Buffer.from('tampered').toString('base64')
    await writeFile(encryptedFile, JSON.stringify(parsed))
    await assert.rejects(reopened.get('accounts'), { code: 'email_storage_corrupt' })
    assert.ok(await readFile(encryptedFile, 'utf8'))

    assert.throws(() => store.scope('../escape'), { code: 'email_storage_invalid_namespace' })
    await assert.rejects(accounts.get('..'), { code: 'email_storage_invalid_key' })
    await accounts.delete('accounts')
    assert.equal(await accounts.get('accounts'), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('master key directory fsync failure blocks credential writes on retry until directory sync succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-email-master-sync-'))
  let syncCalls = 0
  let remainingSyncFailures = 2
  const network = {
    imapSession: async (_account, action, signal) => {
      signal?.throwIfAborted()
      return action({ mailboxOpen: async () => {} })
    },
    smtpTransport: async (_account, signal) => {
      signal?.throwIfAborted()
      return { verify: async () => {}, close() {} }
    },
  }
  const store = createCloudEmailAccounts(root, network, {
    syncDir: async () => {
      syncCalls++
      if (remainingSyncFailures > 0) {
        remainingSyncFailures--
        const error = new Error('simulated directory fsync failure')
        error.code = 'EIO'
        throw error
      }
    },
  })
  try {
    // First save links .master.key, then fails directory sync -> must not commit credentials.
    await assert.rejects(
      store.save({ ...config, email: 'sync1@example.com', username: 'sync1@example.com' }),
      { code: 'email_storage_unavailable' }
    )
    assert.equal(syncCalls, 1)
    assert.deepEqual(await store.list(), [])
    // .master.key now exists in page cache; an intervening read must not bypass dir sync for writes.
    await assert.rejects(store.get('missing-account'), { code: 'email_account_missing' })
    // Second save retries directory sync and still refuses to write while sync fails.
    await assert.rejects(
      store.save({ ...config, email: 'sync1@example.com', username: 'sync1@example.com' }),
      { code: 'email_storage_unavailable' }
    )
    assert.equal(syncCalls, 2)
    assert.deepEqual(await store.list(), [])
    // Third save succeeds once directory sync succeeds; subsequent saves reuse durable state.
    const { id } = await store.save({
      ...config,
      email: 'sync1@example.com',
      username: 'sync1@example.com',
      password: 'durable-password',
    })
    assert.equal(syncCalls, 3)
    assert.equal((await store.get(id)).password, 'durable-password')
    await store.save({
      ...config,
      email: 'sync2@example.com',
      username: 'sync2@example.com',
      password: 'durable-password-2',
    })
    assert.equal(syncCalls, 3)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('loadRuntimeModule resolves dependencies from WEWORK_CONNECTION_RUNTIME_ROOT and never falls back to cwd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-email-runtime-root-'))
  try {
    const modDir = join(root, 'node_modules', 'synthetic-mail-dep')
    await mkdir(modDir, { recursive: true })
    await writeFile(join(root, 'package.json'), '{"name":"runtime-root","private":true}\n')
    await writeFile(
      join(modDir, 'package.json'),
      '{"name":"synthetic-mail-dep","version":"1.0.0","main":"index.cjs"}\n'
    )
    await writeFile(join(modDir, 'index.cjs'), 'module.exports = { loadedFromRuntime: true }\n')
    const loaded = loadRuntimeModule('synthetic-mail-dep', root)
    assert.equal(loaded.loadedFromRuntime, true)
    assert.throws(() => loadRuntimeModule('vitest', root), { code: 'MODULE_NOT_FOUND' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('desktop account storage preserves the rollback-compatible accounts key, updates search index incrementally, and honors abort signals', async () => {
  const secret = storage()
  let storageReads = 0
  await secret.set(
    'accounts',
    JSON.stringify({
      existing1: { ...config, id: 'existing1', email: 'Üser@München.example' },
    })
  )
  let abortDuringVerify
  let abortDuringStorageRead
  const guardedStorage = {
    async get(key) {
      storageReads++
      const value = await secret.get(key)
      abortDuringStorageRead?.()
      return value
    },
    set: (key, value) => secret.set(key, value),
    delete: key => secret.delete(key),
  }
  const network = {
    imapSession: async (_account, action, signal) => {
      signal?.throwIfAborted()
      return action({ mailboxOpen: async () => {} })
    },
    smtpTransport: async (_account, signal) => {
      signal?.throwIfAborted()
      return {
        verify: async () => {
          abortDuringVerify?.()
        },
        close() {},
      }
    },
  }
  const accounts = createEmailAccounts(guardedStorage, network)
  const listed = await accounts.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, 'existing1')
  assert.equal(listed[0].password, undefined)

  const { id: secondId } = await accounts.save({
    ...config,
    email: 'second@example.com',
    username: 'second@example.com',
  })
  const { id: thirdId } = await accounts.save({
    ...config,
    email: 'third@example.com',
    username: 'third@example.com',
  })
  // Distinct email casing on the same username/server must create a distinct account instead of overwriting the existing sender address.
  const { id: upperSecondId } = await accounts.save({
    ...config,
    email: 'Second@example.com',
    username: 'second@example.com',
    password: 'upper-password',
  })
  assert.notEqual(upperSecondId, secondId)
  assert.equal((await accounts.get(secondId)).email, 'second@example.com')
  assert.equal((await accounts.get(secondId)).password, config.password)
  assert.equal((await accounts.get(upperSecondId)).email, 'Second@example.com')
  await accounts.remove({ id: upperSecondId })

  // Incremental saves/deletes across >32 accounts exercise B+tree splits and merges with zero extra storage reads.
  const bulkIds = []
  for (let i = 0; i < 40; i++) {
    const { id } = await accounts.save({
      ...config,
      email: `bulk-${String(i).padStart(2, '0')}@corp.example`,
      username: `bulk-${i}`,
    })
    bulkIds.push(id)
  }
  assert.equal((await accounts.listPage({ query: 'bulk-39', limit: 10 })).items[0].id, bulkIds[39])
  for (const id of bulkIds) {
    await accounts.remove({ id })
  }
  assert.deepEqual((await accounts.listPage({ query: 'bulk-39', limit: 10 })).items, [])

  // Desktop continues writing the single legacy 'accounts' key so older builds can read it after rollback.
  const rawAccounts = JSON.parse(await secret.get('accounts'))
  assert.deepEqual(Object.keys(rawAccounts).sort(), ['existing1', secondId, thirdId].sort())

  // Paging across all accounts, Unicode short/non-prefix substring search, and ID lookup reuse the incremental index.
  const readsBeforePaging = storageReads
  const seen = []
  let cursor
  for (;;) {
    const page = await accounts.listPage({ cursor, limit: 1 })
    seen.push(...page.items.map(item => item.id))
    if (!page.hasMore) break
    cursor = page.nextCursor
  }
  assert.deepEqual([...seen].sort(), ['existing1', secondId, thirdId].sort())
  assert.equal((await accounts.listPage({ query: 'üs', limit: 10 })).items[0].id, 'existing1')
  assert.equal((await accounts.listPage({ query: 'U\u0308', limit: 10 })).items[0].id, 'existing1')
  assert.equal((await accounts.listPage({ query: 'nc', limit: 10 })).items[0].id, 'existing1')
  assert.equal((await accounts.listPage({ query: 'münchen', limit: 10 })).items[0].id, 'existing1')
  // Multi-page search pagination on desktop advances cleanly and rejects mismatched query cursors.
  const searchPage1 = await accounts.listPage({ query: 'co', limit: 1 })
  assert.equal(searchPage1.items.length, 1)
  assert.equal(searchPage1.hasMore, true)
  await assert.rejects(
    accounts.listPage({ query: 'example.com', cursor: searchPage1.nextCursor, limit: 1 }),
    { code: 'email_invalid_configuration' }
  )
  const searchPage2 = await accounts.listPage({
    query: 'co',
    cursor: searchPage1.nextCursor,
    limit: 2,
  })
  assert.deepEqual(
    [...searchPage1.items, ...searchPage2.items].map(item => item.id).sort(),
    [secondId, thirdId].sort()
  )
  const lookedUp = await accounts.lookupByIds([thirdId, 'missing-id'])
  assert.deepEqual(
    lookedUp.map(item => item.id),
    [thirdId]
  )
  assert.equal(lookedUp[0].password, undefined)
  assert.equal(
    storageReads,
    readsBeforePaging,
    'Desktop pagination must not re-read storage per page'
  )

  const controller = new AbortController()
  abortDuringVerify = () => controller.abort(mailError('connection_timeout'))
  await assert.rejects(
    accounts.save(
      { ...config, email: 'aborted@example.com', username: 'aborted@example.com' },
      controller.signal
    ),
    { code: 'connection_timeout' }
  )
  abortDuringVerify = undefined
  assert.equal((await accounts.list()).length, 3)

  // Aborting after an async storage read on a cold store must still prevent committing the write or delete.
  const coldAccounts = createEmailAccounts(guardedStorage, network)
  const readAbortController = new AbortController()
  abortDuringStorageRead = () => readAbortController.abort(mailError('connection_timeout'))
  await assert.rejects(
    coldAccounts.save(
      {
        ...config,
        email: 'after-read-abort@example.com',
        username: 'after-read-abort@example.com',
      },
      readAbortController.signal
    ),
    { code: 'connection_timeout' }
  )
  const coldDeleteAccounts = createEmailAccounts(guardedStorage, network)
  const deleteAbortController = new AbortController()
  abortDuringStorageRead = () => deleteAbortController.abort(mailError('connection_timeout'))
  await assert.rejects(coldDeleteAccounts.remove({ id: secondId }, deleteAbortController.signal), {
    code: 'connection_timeout',
  })
  abortDuringStorageRead = undefined
  assert.equal((await accounts.get(secondId)).email, 'second@example.com')
})

test('cloud SQLite account store commits atomically, paginates with keyset cursors, bounds candidate checks, and honors abort signals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wework-cloud-email-accounts-'))
  let abortDuringVerify
  const network = {
    imapSession: async (_account, action, signal) => {
      signal?.throwIfAborted()
      return action({ mailboxOpen: async () => {} })
    },
    smtpTransport: async (_account, signal) => {
      signal?.throwIfAborted()
      return {
        verify: async () => {
          abortDuringVerify?.()
        },
        close() {},
      }
    },
  }
  let store = createCloudEmailAccounts(root, network)
  try {
    const createdIds = []
    for (let index = 1; index <= 5; index++) {
      const { id } = await store.save({
        ...config,
        email: `user${index}@example.com`,
        username: `user${index}@example.com`,
        password: `secret-pass-${index}`,
      })
      createdIds.push(id)
    }

    // Raw SQLite database must never store plaintext passwords.
    const rawDb = await readFile(join(root, 'email-accounts.sqlite'))
    assert.equal(rawDb.includes(Buffer.from('secret-pass-1')), false)

    // Keyset pagination traverses all rows without duplicates or skips.
    const seen = []
    let cursor
    let pages = 0
    for (;;) {
      const page = await store.listPage({ cursor, limit: 2 })
      pages++
      for (const item of page.items) {
        assert.equal(item.password, undefined)
        seen.push(item.id)
      }
      if (!page.hasMore) {
        assert.equal(page.nextCursor, undefined)
        break
      }
      assert.ok(page.nextCursor)
      cursor = page.nextCursor
    }
    assert.equal(pages, 3)
    assert.deepEqual([...seen].sort(), [...createdIds].sort())

    // Distinct email/host casing or TLS mode must never overwrite an existing account or its sender address.
    const { id: casedId } = await store.save({
      ...config,
      email: 'User1@example.com',
      username: 'user1@example.com',
      password: 'cased-secret-password',
    })
    assert.notEqual(casedId, createdIds[0])
    assert.equal((await store.get(createdIds[0])).email, 'user1@example.com')
    assert.equal((await store.get(createdIds[0])).password, 'secret-pass-1')
    assert.equal((await store.get(casedId)).email, 'User1@example.com')
    await store.remove({ id: casedId })

    // Query filtering supports 1/2/3+ char substring search, non-BMP code points, Unicode case-folding, and deep cursor pagination.
    const savedUnicodeIds = []
    for (const [email, username, password] of [
      ['Üser@München.example', 'unicode-user', 'unicode-secret-password'],
      ['ΟΣΑ@example.gr', 'greek-user', 'greek-secret-password'],
      ['İstanbul@example.tr', 'turkish-user', 'turkish-secret-password'],
      ['𠀋a@example.jp', 'astral-user', 'astral-secret-password'],
    ]) {
      savedUnicodeIds.push((await store.save({ ...config, email, username, password })).id)
    }
    const [unicodeId, greekId, turkishId, astralId] = savedUnicodeIds

    const filtered = await store.listPage({ query: 'USER3@EXAMPLE.COM', limit: 10 })
    assert.equal(filtered.items.length, 1)
    assert.equal(filtered.items[0].email, 'user3@example.com')
    assert.equal(filtered.hasMore, false)

    for (const [query, expectedId] of [
      ['3', createdIds[2]],
      ['nc', unicodeId],
      ['mU\u0308nchen', unicodeId],
      ['üs', unicodeId],
      ['ΟΣ', greekId],
      ['is', turkishId],
      ['İ', turkishId],
      ['𠀋a', astralId],
    ]) {
      assert.deepEqual(
        (await store.listPage({ query, limit: 10 })).items.map(item => item.id),
        [expectedId]
      )
    }

    // Multi-page search pagination for both short (<=3 code points) and long (>3 code points) queries.
    for (const searchQuery of ['er', '@example.com']) {
      const pagedIds = []
      let searchCursor
      let searchPages = 0
      for (;;) {
        const page = await store.listPage({ query: searchQuery, cursor: searchCursor, limit: 2 })
        searchPages++
        pagedIds.push(...page.items.map(item => item.id))
        if (!page.hasMore) break
        searchCursor = page.nextCursor
      }
      assert.ok(searchPages >= 3)
      const expected = searchQuery === 'er' ? [...createdIds, unicodeId] : [...createdIds]
      assert.deepEqual(pagedIds, expected)
    }
    const page1ForDigest = await store.listPage({ query: 'er', limit: 2 })
    await assert.rejects(
      store.listPage({ query: '@example.com', cursor: page1ForDigest.nextCursor, limit: 2 }),
      { code: 'email_invalid_configuration' }
    )
    assert.deepEqual(await store.listPage({ query: 'x'.repeat(2050), limit: 10 }), {
      items: [],
      hasMore: false,
    })

    // Non-matching long query terminates via rarest-first trigram miss in O(log n) seeks.
    let leapfrogSeeks = 0
    const realIndex = new Map()
    for (let seq = 1; seq <= 1000; seq++) {
      const addr = `user${String(seq).padStart(4, '0')}@example.com`
      for (let i = 0; i <= addr.length - 3; i++) {
        const tri = addr.slice(i, i + 3)
        let list = realIndex.get(tri)
        if (!list) {
          list = []
          realIndex.set(tri, list)
        }
        if (list.at(-1) !== seq) list.push(seq)
      }
    }
    const missingResult = await leapfrogSearch({
      grams: selectQuerySearchGrams('user-missing@example.com'),
      startPos: 1,
      limit: 10,
      seek: (gram, minPos) => {
        leapfrogSeeks++
        const list = realIndex.get(gram)
        return list?.find(seq => seq >= minPos)
      },
      verifyAt: () => null,
    })
    assert.deepEqual(missingResult, { items: [], hasMore: false, nextPos: undefined })
    assert.ok(leapfrogSeeks <= 10, `expected bounded seeks, got ${leapfrogSeeks}`)

    // Dense false-positive candidates cap work per call and advance cursors cleanly without re-scanning.
    const checkedPerCall = []
    const foundViaResumedCursor = []
    let nextStartPos = 1
    for (;;) {
      let checkedThisCall = 0
      const page = await leapfrogSearch({
        grams: ['exa', 'com'],
        startPos: nextStartPos,
        limit: 10,
        maxCandidates: 40,
        seek: (_gram, minPos) => (minPos <= 200 ? minPos : undefined),
        verifyAt: pos => {
          checkedThisCall++
          return pos === 150 ? `row-${pos}` : null
        },
      })
      checkedPerCall.push(checkedThisCall)
      assert.ok(checkedThisCall <= 40)
      foundViaResumedCursor.push(...page.items)
      if (!page.hasMore) break
      assert.ok(page.nextPos >= nextStartPos)
      nextStartPos = page.nextPos + 1
    }
    assert.deepEqual(foundViaResumedCursor, ['row-150'])
    assert.equal(checkedPerCall.length, 5)
    assert.equal(
      checkedPerCall.reduce((sum, value) => sum + value, 0),
      200
    )

    const exactLookup = await store.lookupByIds([createdIds[2], unicodeId, 'non-existent-id'])
    assert.deepEqual(
      exactLookup.map(item => item.id),
      [createdIds[2], unicodeId]
    )
    assert.equal(exactLookup[0].password, undefined)
    await store.remove({ id: unicodeId })
    await store.remove({ id: greekId })
    await store.remove({ id: turkishId })
    await store.remove({ id: astralId })
    assert.deepEqual((await store.listPage({ query: '𠀋a', limit: 10 })).items, [])

    // Verify fresh schema has no legacy FTS table, cleans up deleted account grams, and uses indexed seeks without SCAN.
    const planDb = new DatabaseSync(join(root, 'email-accounts.sqlite'))
    try {
      const ftsMaster = planDb
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'email_accounts_fts%'")
        .all()
      assert.deepEqual(ftsMaster, [])
      const orphanGrams = planDb
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM email_account_grams g
           LEFT JOIN email_accounts a ON a.seq = g.account_seq
           WHERE a.seq IS NULL`
        )
        .get()
      assert.equal(Number(orphanGrams.cnt), 0)

      const singleGramPlan = planDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT a.seq, a.id
           FROM email_account_grams g
           JOIN email_accounts a ON a.seq = g.account_seq
           WHERE g.gram = ? AND g.account_seq > ?
           ORDER BY g.account_seq ASC LIMIT 10`
        )
        .all('er', 0)
      assert.equal(
        singleGramPlan.some(row => String(row.detail).includes('SCAN')),
        false
      )
      assert.ok(singleGramPlan.some(row => String(row.detail).includes('USING PRIMARY KEY')))

      const seekGramPlan = planDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT account_seq
           FROM email_account_grams
           WHERE gram = ? AND account_seq >= ?
           ORDER BY account_seq ASC LIMIT 1`
        )
        .all('exa', 1)
      assert.equal(
        seekGramPlan.some(row => String(row.detail).includes('SCAN')),
        false
      )
      assert.ok(seekGramPlan.some(row => String(row.detail).includes('USING PRIMARY KEY')))

      const listAfterPlan = planDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, created_at FROM email_accounts
           WHERE (created_at, id) > (?, ?)
           ORDER BY created_at ASC, id ASC LIMIT 10`
        )
        .all(0, '0')
      assert.equal(
        listAfterPlan.some(
          row => String(row.detail).includes('SCAN') || String(row.detail).includes('TEMP B-TREE')
        ),
        false
      )
      assert.ok(listAfterPlan.some(row => String(row.detail).includes('idx_email_accounts_order')))
    } finally {
      planDb.close()
    }

    // Reopening the store restores all encrypted credentials.
    store.close()
    store = createCloudEmailAccounts(root, network)
    assert.equal((await store.get(createdIds[0])).password, 'secret-pass-1')
    const updated = await store.save({
      ...config,
      id: createdIds[0],
      email: 'user1@example.com',
      username: 'user1@example.com',
      password: 'rotated-secret-pass-1',
    })
    assert.equal(updated.id, createdIds[0])
    assert.equal((await store.get(createdIds[0])).password, 'rotated-secret-pass-1')

    // Independent accounts do not serialize behind each other's active use().
    let releaseFirst
    const firstGate = new Promise(resolve => {
      releaseFirst = resolve
    })
    const activeFirst = store.use(createdIds[0], async () => {
      await firstGate
      return 'done-first'
    })
    const secondRead = await store.use(createdIds[1], async account => account.email)
    assert.equal(secondRead, 'user2@example.com')

    // Aborting remove() while waiting for an active use() must not delete the account.
    const removeAbort = new AbortController()
    const abortedRemove = store.remove({ id: createdIds[0] }, removeAbort.signal)
    removeAbort.abort(mailError('connection_timeout'))
    releaseFirst()
    assert.equal(await activeFirst, 'done-first')
    await assert.rejects(abortedRemove, { code: 'connection_timeout' })
    assert.equal((await store.get(createdIds[0])).password, 'rotated-secret-pass-1')

    // Aborting during verification must never write a row.
    const verifyAbort = new AbortController()
    abortDuringVerify = () => verifyAbort.abort(mailError('connection_timeout'))
    await assert.rejects(
      store.save(
        { ...config, email: 'aborted@example.com', username: 'aborted@example.com' },
        verifyAbort.signal
      ),
      { code: 'connection_timeout' }
    )
    abortDuringVerify = undefined
    assert.equal((await store.list()).length, 5)

    // Failed SQLite writes roll back cleanly without corrupting credentials or metadata.
    store.close()
    const triggerDb = new DatabaseSync(join(root, 'email-accounts.sqlite'))
    try {
      triggerDb.exec(
        `CREATE TRIGGER fail_email_writes BEFORE UPDATE ON email_accounts
         BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
         CREATE TRIGGER fail_email_deletes BEFORE DELETE ON email_accounts
         BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;`
      )
    } finally {
      triggerDb.close()
    }
    store = createCloudEmailAccounts(root, network)
    await assert.rejects(
      store.save({
        ...config,
        id: createdIds[0],
        email: 'user1@example.com',
        username: 'user1@example.com',
        password: 'must-not-commit',
      }),
      { code: 'email_storage_unavailable' }
    )
    assert.equal((await store.get(createdIds[0])).password, 'rotated-secret-pass-1')
    await assert.rejects(store.remove({ id: createdIds[0] }), {
      code: 'email_storage_unavailable',
    })
    assert.equal((await store.get(createdIds[0])).password, 'rotated-secret-pass-1')

    // Drop fault triggers and confirm normal deletion succeeds.
    store.close()
    const cleanupDb = new DatabaseSync(join(root, 'email-accounts.sqlite'))
    try {
      cleanupDb.exec('DROP TRIGGER fail_email_writes; DROP TRIGGER fail_email_deletes;')
    } finally {
      cleanupDb.close()
    }
    store = createCloudEmailAccounts(root, network)
    await store.remove({ id: createdIds[0] })
    await assert.rejects(store.get(createdIds[0]), { code: 'email_account_missing' })
    assert.equal((await store.list()).length, 4)

    // Async lock contention respects independent monotonic deadlines without blocking the event loop.
    const locker = new DatabaseSync(join(root, 'email-accounts.sqlite'))
    let timerFiredDuringLockWait = false
    // Production backoff timers are unrefed. Keep the test alive and fail if the deadline stalls.
    const guard = new AbortController()
    const watchdog = setTimeout(() => guard.abort(new Error('SQLite lock deadline stalled')), 2000)
    const timer = setTimeout(() => {
      timerFiredDuringLockWait = true
    }, 10)
    try {
      locker.exec('BEGIN IMMEDIATE')
      await assert.rejects(
        store.save(
          {
            ...config,
            email: 'locked-timeout@example.com',
            username: 'locked-timeout@example.com',
          },
          guard.signal,
          { deadlineAt: performance.now() + 60 }
        ),
        { code: 'connection_timeout' }
      )
      assert.equal(timerFiredDuringLockWait, true)
    } finally {
      clearTimeout(timer)
      clearTimeout(watchdog)
      locker.exec('ROLLBACK')
      locker.close()
    }
    assert.equal((await store.list()).length, 4)

    // Deleting .master.key while encrypted rows exist must fail closed instead of regenerating a mismatched key.
    store.close()
    const keyPath = join(root, '.master.key')
    await rm(keyPath)
    store = createCloudEmailAccounts(root, network)
    await assert.rejects(store.get(createdIds[1]), { code: 'email_storage_corrupt' })
    await assert.rejects(
      store.save({
        ...config,
        email: 'must-not-rekey@example.com',
        username: 'must-not-rekey@example.com',
      }),
      { code: 'email_storage_corrupt' }
    )
    await assert.rejects(access(keyPath), { code: 'ENOENT' })
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('remote connection runtime activates without desktop services and exposes account management', async () => {
  assert.deepEqual(emailRuntimeInject, ['weworkConnections'])
  const home = await mkdtemp(join(tmpdir(), 'wework-remote-email-home-'))
  const previousOwner = process.env.WEWORK_CONNECTION_OWNER_ID
  const previousHome = process.env.HOME
  process.env.WEWORK_CONNECTION_OWNER_ID = '42'
  process.env.HOME = home
  const cleanups = []
  try {
    let registered
    const ctx = {
      effect: callback => cleanups.push(callback),
      weworkConnections: {
        register: async (_owner, _manifestUrl, providers) => {
          registered = providers
        },
      },
    }
    await applyEmailRuntime(ctx)
    assert.equal(typeof registered?.email?.manageAccounts, 'function')
    assert.deepEqual(await registered.email.manageAccounts({ action: 'list' }), {
      items: [],
      hasMore: false,
    })
    await assert.rejects(registered.email.manageAccounts({ action: 'unknown' }), {
      code: 'email_invalid_configuration',
    })
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup()
    if (previousOwner === undefined) delete process.env.WEWORK_CONNECTION_OWNER_ID
    else process.env.WEWORK_CONNECTION_OWNER_ID = previousOwner
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})
