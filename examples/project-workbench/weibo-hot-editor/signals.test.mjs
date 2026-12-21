import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  allowed,
  assignmentKey,
  changePitch,
  hasReceipt,
  membersById,
  pitch,
  readTicket,
  visibleIn,
} from './lib/weiboTeam.js'
import { projectBatch } from './lib/weiboBatch.js'
import { newsroom } from './lib/newsroom.js'
import { teamPageSize, teamStore } from './lib/weiboTeam.js'
import { readBoard, readEdition } from './lib/weiboEdition.js'
import { analyze, changes, fromModel, hottest, modelInput, prepare } from './lib/weiboSignals.js'

test('a model fence must close, including after a long whitespace prefix', () => {
  const answer = '```json\n' + ' '.repeat(27000) + '[]'
  assert.equal(fromModel({}, answer + '\n```'), null)
  assert.throws(() => fromModel({}, answer), SyntaxError)
})

test('the model cites only the posts in its prompt and preserves their exact IDs', () => {
  const id = '9007199254740993'
  const bundle = {
    start: '2026-12-20 00:00:00',
    end: '2026-12-20 00:09:00',
    signature: 'a'.repeat(64),
    moves: [
      { topic: '观测', fact: '主榜变动' },
      { topic: '其他', fact: '另一信号' },
      { topic: '另一个话题', fact: '第三个信号' },
    ],
    early: [],
    posts: [
      { id: '9007199254740992', excerpt: '无关材料', score: 1 },
      { id, excerpt: '观测记录', score: 2 },
    ],
  }
  const context = modelInput(bundle)
  assert.deepEqual(context.input.topics[0].posts, [{ ref: 'P0', excerpt: '观测记录', score: 2 }])
  assert.ok(!JSON.stringify(context.input).includes(id))
  const parse = (ref, topic = '观测', angle = topic + '角度') =>
    fromModel(
      bundle,
      JSON.stringify([
        {
          topic,
          postIds: [ref],
          angle,
          verify: '核实',
          blocked: true,
          drafts: [],
        },
      ]),
      context
    )
  assert.deepEqual(parse('P0').stories[0].facts, ['主榜变动', '热门微博 ' + id + ' · 分值 2'])
  assert.throws(() => parse('P0', '其他'), /引用/)
  const blocked = parse('P0', '观测', '需要核对原始材料').stories[0]
  assert.equal(blocked.blocked, true)
  assert.deepEqual(blocked.drafts, [])
  const check = pitch(bundle, blocked)
  const may = allowed(check, { user: { id: '1', role: 'Developer' }, capabilities: ['data.write'] })
  assert.ok(may.has('assign') && may.has('claim') && !may.has('pick'))
  assert.throws(() => parse('P0', '观测', '另一个话题'), /文案/)
  for (const ref of ['P1', id, Number(id)]) assert.throws(() => parse(ref), /引用/)
  const rows = [
    {
      topic: '观测',
      postIds: ['P0'],
      angle: '提问',
      verify: '核对出处',
      blocked: true,
      drafts: [],
    },
    { topic: '其他', postIds: ['P0'], angle: '其他', verify: '核对', blocked: true, drafts: [] },
  ]
  const partial = fromModel(bundle, JSON.stringify(rows), context)
  assert.deepEqual(
    partial.stories.map(story => story.topic),
    ['观测']
  )
  assert.equal(partial.omitted, 1)
  const advice = drafts =>
    fromModel(bundle, JSON.stringify([{ ...rows[0], blocked: false, drafts }]), context).stories[0]
  assert.deepEqual(advice([]).drafts, [])
  assert.equal(advice([{ label: '观察', text: '观测记录' }]).drafts.length, 1)
  const unsafe = { ...rows[0], drafts: [{ label: '禁止', text: '未核实的内容' }] }
  assert.deepEqual(fromModel(bundle, JSON.stringify([unsafe]), context).stories[0].drafts, [])
  assert.throws(() => advice([{ label: '错误', text: '另一个话题' }]), /文案/)
  assert.throws(() => fromModel(bundle, JSON.stringify([rows[1]]), context), /引用/)
})

test('an exact tag after the sample cutoff is eligible without duplicating main-board topics', () => {
  const rising = Array.from({ length: 58 }, (_, index) => ({ word: '话题' + index }))
  const last = new Map([['话题56', {}]])
  const popular = [{ weibo_id: '1', score: 3, text: '#话题56##话题57# #话题57#' }]

  const { early, signature } = prepare({ last, moves: [] }, rising, popular)
  const topics = early.map(row => row.topic)

  assert.equal(topics.length, 48)
  assert.equal(new Set(topics).size, 48)
  assert.ok(topics.includes('话题57'))
  assert.ok(!topics.includes('话题56'))
  // An existing host batch must still deduplicate analysis from an opaque frame.
  const content = JSON.stringify([[], topics.sort(), ['1']])
  assert.equal(signature, createHash('sha256').update(content).digest('hex'))
})

test('top post uses the full sample even when the highest score has no usable excerpt', () => {
  const sample = Array.from({ length: 41 }, (_, i) => ({
    weibo_id: String(i),
    score: i,
    text: '正文',
  }))
  sample[40].text = 'https://example.invalid/post'
  const post = hottest(sample)
  assert.equal(post.id, '40')
  assert.equal(post.score, 40)
  assert.equal(post.count, 41)
})

function liveRank() {
  const rows = Array.from({ length: 50 }, (_, index) => ({
    word: '热搜' + index,
    num: 2000 - 10 * index,
  }))
  const times = Array.from({ length: 10 }, (_, i) => '2026-12-20 00:0' + i + ':00')
  const history = Object.fromEntries(
    times.map((t, i) => [
      t,
      i === 0 || i === 6 ? rows : [{ word: '新上榜', num: 2300 + i }, ...rows.slice(1)],
    ])
  )
  const { board } = changes(history)
  const { start, end, stories } = readBoard(board)
  const value = {
    version: 1,
    origin: 'live',
    signature: 'a'.repeat(64),
    start,
    end,
    stories: [stories[0]],
  }
  return { history, board, edition: readEdition(value, true) }
}

test('a rejected citation keeps only the verified live board, with no completed analysis signature', async () => {
  const { history, board } = liveRank()
  const sources = {
    rankHistory: history,
    rising: [],
    popular: [{ weibo_id: '123', score: 40, text: '无关微博' }],
  }
  const app = {
    context: {
      capabilities: ['connectors.invoke', 'agents.invoke'],
      settings: {
        connectors: { hot: { rankHistory: 'history', rising: 'rise', popular: 'posts' } },
      },
    },
    connectors: {
      invoke: async ({ operation }) => ({ structured_content: { data: sources[operation] } }),
    },
    agents: { invoke: async () => ({ text: '[{"topic":"新上榜","postIds":["P0"]}]' }) },
  }
  const result = await analyze(app, new Set(), Date.parse('2026-12-20T00:10:00+08:00'))
  assert.equal(result.incomplete, 'model')
  assert.match(result.notice, /引用/)
  assert.deepEqual(result.board, board)
  assert.equal(result.signature, undefined)
  assert.equal(result.edition, undefined)
})

test('the full board keeps ranking gaps and separates manual work from advice, imports and the next day', () => {
  const { board, edition } = liveRank()
  const [story] = edition.stories
  assert.equal(board.topics.length, 50)
  assert.deepEqual(story.trail.slice(5, 8), [[1, 2305], null, [1, 2307]])
  assert.equal(story.sourceOnly, true)
  assert.deepEqual(story.drafts, [])
  const key = assignmentKey(edition, story)
  assert.equal(
    assignmentKey({ ...edition, end: '2026-12-20 23:59:00' }, { topic: '#新上榜#' }),
    key
  )
  assert.notEqual(assignmentKey({ ...edition, origin: 'snapshot' }, story), key)
  assert.notEqual(assignmentKey({ ...edition, end: '2026-12-21 00:00:00' }, story), key)
  assert.throws(() => readEdition(edition))
  board.topics[2].trail[9][0] = 1
  assert.throws(() => readBoard(board))
})

test('a blank assignment can be written, returned, reviewed and handed over without self-approval or duplicate delivery', () => {
  const { edition } = liveRank()
  const [story] = edition.stories
  const key = assignmentKey(edition, story)
  const context = (id, role = 'Developer') => ({ user: { id, role }, capabilities: ['data.write'] })
  const desk = context('1')
  const author = context('2')
  const other = context('3')
  const reader = context('4', 'Reporter')
  const members = membersById(
    [desk, author, other, reader].map(({ user }) => ({
      user_id: user.id,
      user_name: 'name' + user.id,
      role: user.role,
    }))
  )
  let item = pitch(edition, story)
  let revision = 0
  const act = (who, action, input = {}) => {
    const next = changePitch(
      item,
      who,
      {
        action,
        time: '2026-12-20T00:12:00Z',
        id: String(revision + 1),
        copy: item.copy,
        choice: 0,
        ...input,
      },
      members
    )
    const checked = readTicket({ key, value: next, revision: revision + 1 })
    revision++
    item = checked.value
    return checked
  }
  assert.throws(() => act(reader, 'claim'))
  assert.throws(() => act(desk, 'assign', { to: '4' }))
  const first = act(desk, 'assign', { to: '2', note: '请核对来源' })
  assert.ok(visibleIn(item, 'mine', author))
  assert.throws(() => act(other, 'claim'))
  assert.throws(() => act(author, 'submit', { to: '1' }))
  assert.throws(() => act(author, 'submit', { copy: '自己送审', to: '2' }))
  act(author, 'submit', { copy: '初稿', to: '1' })
  assert.ok(!allowed(item, author).has('approve'))
  assert.throws(() => act(other, 'approve'))
  assert.throws(() => act(desk, 'reject'))
  act(desk, 'reject', { note: '删掉未核实的细节' })
  assert.equal(item.feedback, '删掉未核实的细节')
  act(author, 'save', { copy: '修订稿' })
  assert.equal(item.reviewer, desk.user.id)
  const revised = act(author, 'submit', { to: '1' })
  assert.equal(item.round, 2)
  assert.deepEqual(
    item.history.filter(row => row.action === 'submit').map(row => row.copy),
    ['初稿', '修订稿']
  )
  assert.ok(hasReceipt(revised, { ...first, revision: 0 }))
  act(desk, 'approve')
  assert.equal(item.copy, '修订稿')
  act(other, 'pickup')
  assert.throws(() => act(author, 'pickup'))
  assert.throws(() => act(desk, 'deliver'))
  act(other, 'relinquish')
  act(author, 'pickup')
  act(author, 'deliver')
  assert.equal(visibleIn(item, 'ready', desk), false)
  assert.equal(item.phase, 'delivered')
  assert.throws(() => act(author, 'deliver'))
})

test('a foreground claim releases without clearing the last device result', async () => {
  const previous = { signature: 'earlier', outcome: 'failed', finishedAt: 12 }
  let point = { revision: 2, value: previous }
  const batch = projectBatch(
    async (method, params) => {
      if (params.collection !== 'hot_desk_state_v1') return null
      if (method === 'data.get') return point
      assert.equal(params.revision, point.revision)
      point = { value: params.value, revision: point.revision + 1 }
      return point
    },
    'live',
    new Map()
  )
  assert.equal(await batch.has('different', '2026-12-20 00:10:00'), false)
  assert.equal(point.value.pending, true)
  await batch.finish()
  assert.deepEqual(point.value, previous)
})

test('an observed empty ticket beyond page one picks up a remote claim without rereading history', async () => {
  const { board, edition } = liveRank()
  const group = readBoard(board)
    .stories.map(story => ({ key: assignmentKey(edition, story), story }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))
  const context = { user: { role: 'Developer', id: '1' }, capabilities: ['data.write'] }
  const claimed = ({ key, story }) => ({
    key,
    revision: 1,
    value: changePitch(pitch(edition, story), context, {
      action: 'claim',
      copy: '',
      choice: 0,
      id: key.slice(-8),
      time: '2026-12-20T00:10:00Z',
    }),
  })
  const page = group.slice(0, teamPageSize).map(claimed)
  const target = group.at(-1)
  let detail
  let progress
  let reads = 0
  const desk = newsroom({
    context,
    data: {
      async list({ collection }) {
        if (collection === teamStore.collection) return { items: page, nextCursor: page.at(-1).key }
        if (collection === 'hot_desk_state_v1')
          return {
            items: [{ key: 'board', value: board, revision: 1 }, ...(progress ? [progress] : [])],
          }
        return { items: [] }
      },
      async get({ key }) {
        assert.equal(key, target.key)
        reads++
        return detail
      },
    },
  })
  const find = () => desk.list().find(row => row.key === target.key)
  await desk.refresh(() => true)
  progress = { key: 'live', value: { outcome: 'failed', finishedAt: 123 }, revision: 2 }
  assert.equal(await desk.refresh(() => true, 'hot_desk_state_v1'), false)
  assert.equal(desk.progress.outcome, 'failed')
  assert.equal((await desk.hydrate(find())).item.phase, 'open')
  detail = claimed(target)
  assert.equal(await desk.refresh(() => true, teamStore.collection), true)
  assert.equal((await desk.hydrate(find())).item.owner, '1')
  assert.equal(reads, 2)
  assert.equal(await desk.refresh(() => true, teamStore.collection), false)
  assert.equal(reads, 3)
})
