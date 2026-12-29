export const editionStore = { scope: 'project', collection: 'hot_desk_v1' }
export const signalStore = { scope: 'project', collection: 'hot_desk_state_v1' }
const validTime = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/
const digest = /^[a-f0-9]{64}$/
const states = new Set(['pending', 'selected', 'held'])

export function ensure(ok, message = '选题数据格式不正确，请检查文件或重新读取。') {
  if (!ok) throw Object.assign(new Error(message), { name: 'InputError' })
}

export function plain(value, max) {
  ensure(typeof value === 'string' && value.trim() && value.length <= max)
  return value.trim()
}

export function stamp(value) {
  ensure(typeof value === 'string' && validTime.test(value))
  const date = new Date(value.replace(' ', 'T') + 'Z')
  ensure(
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value
  )
  return value
}

function readTrail(points, duration) {
  ensure(Array.isArray(points) && points.length >= 2 && points.length <= 11)
  ensure(points.length === 1 + duration / 60000 && points.at(-1) != null)
  return points.map(sample => {
    if (sample === null) return null
    ensure(Array.isArray(sample) && sample.length === 2)
    const [rank, heat] = sample
    ensure(
      Number.isInteger(rank) && rank >= 1 && rank <= 50 && Number.isSafeInteger(heat) && heat >= 0
    )
    return [rank, heat]
  })
}

export function boardStory(name, samples, duration) {
  const topic = plain(name, 80)
  const trail = readTrail(samples, duration)
  const first = trail[0]
  const [rank, heat] = trail.at(-1)
  const before = first ? first[0] : '未在前50'
  const heatBefore = first ? first[1] + ' → ' : ''
  const fact = topic + ' · 主榜 ' + before + ' → ' + rank + ' · 热度值 ' + heatBefore + heat
  return {
    topic,
    trail,
    sourceOnly: true,
    facts: [fact],
    drafts: [],
    blocked: false,
    state: 'pending',
  }
}

export function readBoard(raw) {
  ensure(raw?.version === 1 && Array.isArray(raw.topics) && raw.topics.length === 50)
  const start = stamp(raw.start)
  const end = stamp(raw.end)
  const duration =
    Date.parse(end.replace(' ', 'T') + 'Z') - Date.parse(start.replace(' ', 'T') + 'Z')
  ensure(duration === 9 * 60000)
  const unique = new Set()
  const stories = raw.topics.map((row, index) => {
    const story = boardStory(row?.topic, row?.trail, duration)
    ensure(!unique.has(story.topic) && story.trail.at(-1)[0] === index + 1)
    unique.add(story.topic)
    return story
  })
  return { start, end, stories }
}

export function storyData(item, shared, duration) {
  const topic = plain(item?.topic, 80)
  const angle = plain(item.angle, 260)
  const verify = plain(item.verify, 200)
  const blocked = item.blocked
  ensure(typeof blocked === 'boolean')
  ensure(Array.isArray(item.facts) && item.facts.length > 0 && item.facts.length <= 5)
  const facts = item.facts.map(fact => plain(fact, 180))
  ensure(Array.isArray(item.drafts) && item.drafts.length <= (blocked ? 0 : 2))
  const drafts = item.drafts.map(row => ({
    label: plain(row?.label, 18),
    text: plain(row.text, 500),
  }))
  ensure(drafts.length < 2 || drafts[0].text !== drafts[1].text)
  const story = { topic, angle, verify, blocked, facts, drafts, state: 'pending' }
  if (item.trail !== undefined) story.trail = readTrail(item.trail, duration)
  if (!shared || item.state == null) return story
  ensure(states.has(item.state) && (!blocked || item.state === 'pending'))
  if (item.state === 'pending') return story
  story.state = item.state
  story.editor = plain(item.editor, 80)
  story.decidedAt = plain(item.decidedAt, 32)
  ensure(Number.isFinite(Date.parse(story.decidedAt)))
  story.choice = item.choice
  ensure(story.choice === 0 || (story.choice === 1 && drafts.length === 2))
  story.text = plain(item.text, 500)
  return story
}

// Imports never restore another person's approval, identity or live-source badge.
export function readEdition(raw, shared = false) {
  ensure(raw?.version === 1 && digest.test(plain(raw.signature, 64)))
  const start = stamp(raw.start)
  const end = stamp(raw.end)
  ensure(start < end)
  const origin = shared ? raw.origin : 'replay'
  ensure(origin === 'replay' || origin === 'live' || origin === 'snapshot')
  ensure(Array.isArray(raw.stories) && raw.stories.length >= 1 && raw.stories.length <= 5)
  const duration =
    Date.parse(end.replace(' ', 'T') + 'Z') - Date.parse(start.replace(' ', 'T') + 'Z')
  const stories = raw.stories.map(item => {
    if (item?.sourceOnly !== true) return storyData(item, shared, duration)
    ensure(shared && origin === 'live' && item.blocked === false && raw.stories.length === 1)
    return boardStory(item.topic, item.trail, duration)
  })
  ensure(new Set(stories.map(x => x.topic)).size === stories.length)
  const value = { version: 1, start, end, signature: raw.signature, origin, stories }
  if (shared && raw.omitted !== undefined) {
    ensure(
      Number.isSafeInteger(raw.omitted) && raw.omitted > 0 && raw.omitted + stories.length <= 5
    )
    value.omitted = raw.omitted
  }
  if (shared && raw.model) value.model = plain(raw.model, 128)
  if (shared && raw.popular) {
    const { id, score, author, excerpt, count } = raw.popular
    ensure(/^\d{1,25}$/.test(plain(id, 25)) && Number.isFinite(score))
    ensure(Number.isSafeInteger(count) && count > 0 && count <= 100)
    value.popular = { id, score, count, author: plain(author, 121), excerpt: plain(excerpt, 108) }
  }
  ensure(JSON.stringify(value).length <= 15400, '单期内容过长，请减少选题或缩短文案。')
  return value
}

export function decide(value, index, choice, copy, selected, userId, now) {
  const story = value.stories[index]
  ensure(story && !story.blocked, '该选题需要核实，不能直接选用。')
  const stories = value.stories.slice()
  stories[index] = {
    ...story,
    state: selected ? 'selected' : 'held',
    choice,
    text: plain(copy, 500),
    editor: userId,
    decidedAt: now,
  }
  return readEdition({ ...value, stories }, true)
}

export function editionKey(value) {
  const time = value.end.replace(/\D/g, '')
  const descending = String(99999999999999 - Number(time)).padStart(14, '0')
  return descending + '-' + value.origin + '-' + value.signature
}

export function stateName(story) {
  if (story.blocked) return '待核实'
  if (story.state === 'selected') return '已选用'
  return story.state === 'held' ? '已暂缓' : '待选'
}

export function canWrite(context) {
  return (
    context.capabilities.includes('data.write') &&
    ['Owner', 'Maintainer', 'Developer'].includes(context.user.role)
  )
}
