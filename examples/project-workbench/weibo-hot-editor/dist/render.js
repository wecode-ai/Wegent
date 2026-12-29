import { stateName } from './weiboEdition.js'
import { phaseNames, verbs, activityLimit } from './weiboTeam.js'

export const el = id => document.getElementById(id)
export const text = (id, value) => {
  el(id).textContent = value
}
export const viewNames = {
  feed: '热点选题',
  mine: '我的稿件',
  review: '待我复审',
  team: '团队进度',
  ready: '待发',
}
export const fields = Object.keys(verbs)
const origin = value => ({ replay: '导入回放', live: '热搜榜', snapshot: '历史采样' })[value.origin]
const when = value => value.end.slice(5, 16) + ' · ' + origin(value)
const zoned = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Shanghai',
})
const clock = input => zoned.format(new Date(input))
const phase = item =>
  item.edition.stories[0].blocked && item.phase === 'open' ? 'blocked' : item.phase
const status = item =>
  phase(item) === 'blocked'
    ? '待核实'
    : item.phase === 'ready' && item.publisher
      ? '跟进中'
      : phaseNames[item.phase]

function node(tag, label, cls) {
  const n = document.createElement(tag)
  if (label != null) n.textContent = label
  if (cls) n.className = cls
  return n
}

function action(testId, name, press, selected) {
  const b = node('button', name)
  b.type = 'button'
  b.dataset.testid = 'editor-' + testId
  b.setAttribute('aria-pressed', String(selected))
  b.onclick = press
  return b
}

function metric(story) {
  const source = story.facts[0]
  const prefix = story.topic + ' · 主榜 '
  if (!source.startsWith(prefix)) return source.startsWith('上升词 · ') ? { label: '上升词' } : null
  const match = /^(未在前50|\d+) → (\d+) · 热度值 (?:(\d+) → )?(\d+)$/.exec(
    source.slice(prefix.length)
  )
  if (!match) return null
  const [, before, rank, previous, count] = match
  const gain = Number(before) - Number(rank)
  const label =
    before === '未在前50'
      ? '新上榜'
      : gain > 0
        ? '升 ' + gain + ' 位'
        : gain < 0
          ? '降 ' + -gain + ' 位'
          : '持平'
  const heat = Number(count).toLocaleString('zh-CN')
  const change = previous > 0 ? Math.round((Number(count) / Number(previous) - 1) * 100) : 0
  return { rank, label, heat, change, positive: before === '未在前50' || gain > 0 }
}

export function renderNavigation(desk, localIssue, size, disabled) {
  const view = desk.view
  const p = desk.pagination
  for (const id of Object.keys(viewNames)) {
    const b = el(id)
    b.setAttribute('aria-pressed', String(view === id))
    b.disabled = disabled || !!localIssue
    if (id === 'feed') continue
    const count = desk.count(id)
    b.lastElementChild.textContent = count ? String(count) : ''
    b.title = desk.hasMoreTeam ? '当前页共 ' + count + ' 条，更多稿件可翻页查看' : ''
  }
  const ranking = desk.ranking && !localIssue
  el('sections').hidden = view !== 'feed' || !!localIssue || !desk.board
  el('rank').setAttribute('aria-pressed', String(ranking))
  el('suggest').setAttribute('aria-pressed', String(!ranking))
  text('suggested-count', desk.recommended || '')
  el('search').hidden = !ranking
  const options = el('editions')
  options.hidden = view !== 'feed' || ranking
  options.replaceChildren(
    new Option(localIssue ? '本机预览' : p.cursors.length > 1 ? '往期选题' : '近期热点', '')
  )
  if (!localIssue) for (const row of desk.issues) options.add(new Option(when(row.value), row.key))
  options.value = localIssue ? '' : desk.period
  el('page-title').hidden = !options.hidden || ranking
  text('page-title', viewNames[view])
  text('period', (view !== 'feed' && desk.hasMoreTeam ? '本页 ' : '') + size + ' 条')
  el('previous').hidden = p.cursors.length === 1
  el('next').hidden = !p.next
  el('paging').hidden = !!localIssue || ranking || (!p.next && p.cursors.length === 1)
  text('page-info', '第 ' + p.cursors.length + ' 页')
}

export function filterQueue() {
  const term = el('search').hidden ? '' : el('search').value.trim().toLocaleLowerCase()
  let results = 0
  for (const button of el('queue').children) {
    button.hidden = !!term && !button.dataset.topic.includes(term)
    if (!button.hidden) results++
  }
  text('period', term ? results + ' 条' : el('period').dataset.total)
  el('no-match').hidden = !term || results > 0
}

export function renderQueue(desk, entries, active, open, local) {
  const ranked = desk.ranking && !local
  el('period').dataset.total = el('period').textContent
  el('queue').classList.toggle('ranked', ranked)
  const list = entries.map((candidate, index) => {
    const row = candidate.unresolved && candidate.key === active?.key ? active : candidate
    const { story, item, key } = row
    const b = action('story-' + index, null, () => open(row), active?.key === key)
    b.dataset.topic = story.topic.toLocaleLowerCase()
    const signal = metric(story)
    const meta = node('span', null, 'line meta')
    if (desk.view === 'feed' && signal) {
      if (signal.rank && !ranked) meta.append(node('b', '第 ' + signal.rank + ' 位'))
      if (ranked) meta.append(node('span', signal.heat))
      if (signal.label !== '持平' || !ranked)
        meta.append(node('span', signal.label, signal.positive === false ? '' : 'rising'))
    }
    if (item.owner) meta.append(node('span', desk.name(item.publisher || item.owner)))
    else if (!ranked)
      meta.append(node('span', (row.issue?.value ?? item.edition).end.slice(11, 16)))
    const state = node(
      'span',
      local ? stateName(story) : row.unresolved ? '查看进度' : status(item),
      'state'
    )
    state.dataset.phase = phase(item)
    if (!ranked || row.unresolved || phase(item) !== 'open') meta.append(state)
    else if (!item.edition.stories[0].sourceOnly)
      meta.append(
        item.edition.end === desk.board.end
          ? node('span', '有建议', 'recommend')
          : node('span', item.edition.end.slice(11, 16) + ' 建议', 'state')
      )
    if (ranked) {
      const order = node('span', signal.rank, 'rank-order')
      order.setAttribute('aria-label', '第 ' + signal.rank + ' 位')
      b.append(order)
    }
    b.append(node('span', story.topic, 'title'), meta)
    return b
  })
  el('queue').replaceChildren(...list)
  filterQueue()
}

export function renderEmpty(desk, current) {
  el('loading').hidden = true
  el('workspace').hidden = false
  el('detail').hidden = !current
  el('empty').hidden = !!current
  if (current) return
  const [title, tip] = {
    feed: [
      '还没有新选题',
      '热搜有变化时，分析完成的选题会出现在这里。项目管理员可以在「系统接入」检查采集安排。',
    ],
    mine: ['手头没有在编稿件', '遇到值得跟的热点，点「我来写」就可以接手。'],
    review: ['没有等你复审的稿件', '同事送审后，你可以在这里核对依据、提出修改意见或确认待发。'],
    team: ['团队还没有开始选稿', '认领、分配或讨论选题后，进展会汇总到这里。'],
    ready: ['还没有待发内容', '直接选用或复审通过的稿件会集中在这里。'],
  }[desk.view]
  text('empty-title', title)
  text(
    'empty-tip',
    desk.view !== 'feed' && desk.hasMoreTeam ? '当前页没有匹配的稿件，可翻页继续查找。' : tip
  )
  el('to-feed').hidden = desk.view === 'feed'
}

function renderTrend(issue, points) {
  const plot = el('plot')
  plot.replaceChildren()
  const present = points?.filter(Boolean) ?? []
  el('trend').hidden = present.length < 2
  if (present.length < 2) return
  const peak = Math.max(...present.map(sample => sample[1]))
  const low = Math.min(...present.map(sample => sample[1]))
  const start = Date.parse(issue.start.replace(' ', 'T') + '+08:00')
  const summary =
    '峰值 ' +
    peak.toLocaleString('zh-CN') +
    (present.length !== points.length ? ' · 空缺时未进前 50' : '')
  const reset = () => text('trend-summary', summary)
  const scale = Math.max(peak - low, 1)
  text('from', issue.start.slice(11, 16))
  text('to', issue.end.slice(11, 16))
  reset()
  // Rank gaps have no plotted heat. Segments never bridge a missing minute.
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 400 54')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  let line = ''
  const targets = points.map((sample, i) => {
    const t = clock(start + i * 60000)
    const label =
      t +
      ' · ' +
      (sample ? '第 ' + sample[0] + ' 位 · 热度 ' + sample[1].toLocaleString('zh-CN') : '未进前 50')
    const y = !sample || peak === low ? 27 : 48 - (42 * (sample[1] - low)) / scale
    const x = (400 * (i + 0.5)) / points.length
    if (sample) line += (points[i - 1] ? 'L' : 'M') + x + ' ' + y + ' '
    const b = node('button')
    b.dataset.testid = 'editor-trend-' + i
    b.setAttribute('aria-label', label)
    if (sample) {
      b.style.setProperty('--y', (y / 54) * 100 + '%')
      b.append(node('span'))
    }
    b.onpointerenter = b.onfocus = b.onclick = () => text('trend-summary', label)
    b.onblur = reset
    return b
  })
  path.setAttribute('d', line)
  path.setAttribute('vector-effect', 'non-scaling-stroke')
  svg.append(path)
  plot.append(svg, ...targets)
  plot.onpointerleave = reset
}

export function renderBrief(entry, desk, local) {
  const { item } = entry
  const issue = item.edition
  const story = issue.stories[0]
  const stamp = Date.parse(issue.end.replace(' ', 'T') + '+08:00')
  const older = Date.now() - stamp > 15 * 60000
  const latest = entry.issue?.value
  const pinned = latest && latest.end !== issue.end
  const actual = entry.story.sourceOnly && entry.story.topic === story.topic ? entry.story : story
  const liveRank = actual !== story && pinned
  el('kind').dataset.phase = phase(item)
  text('kind', local ? stateName(story) : status(item))
  text(
    'byline',
    [
      item.owner && desk.name(item.owner) + ' 撰稿',
      item.reviewer && desk.name(item.reviewer) + ' 复审',
      item.publisher && desk.name(item.publisher) + ' 跟进',
    ]
      .filter(Boolean)
      .join(' · ')
  )
  text('topic', story.topic)
  text(
    'stage',
    (older ? issue.end.slice(5, 16) : issue.end.slice(11, 16)) +
      (issue.origin === 'live'
        ? pinned
          ? story.sourceOnly
            ? ' 选题'
            : ' 建议'
          : ' 榜单'
        : ' ' + origin(issue))
  )
  const signal = metric(actual)
  el('signal').replaceChildren()
  el('signal').hidden = !signal
  if (signal) {
    if (signal.rank) el('signal').append(node('b', '热搜第 ' + signal.rank + ' 位'))
    el('signal').append(node('b', signal.label, signal.positive === false ? '' : 'rising'))
    if (!signal.rank) el('signal').append(node('span', '尚未进入主榜前 50'))
    if (signal.heat)
      el('signal').append(
        node(
          'span',
          '热度 ' +
            signal.heat +
            (signal.change ? '（' + (signal.change > 0 ? '+' : '') + signal.change + '%）' : '')
        )
      )
  }
  renderTrend(liveRank ? latest : issue, actual.trail)
  el('recommendation').hidden = el('angle').hidden = !!story.sourceOnly
  text('angle', story.angle ?? '')
  text(
    'verify',
    story.sourceOnly
      ? '仅有榜单数据，撰稿前请核实话题背景和原始出处。'
      : '核实提示 · ' + story.verify.replace(/^(?:核查|核实|核对)[：:]/, '')
  )
  el('copy').placeholder = '围绕「' + story.topic + '」写一条微博…'
  el('facts').replaceChildren(...story.facts.map(f => node('li', f)))
  if (story.facts.length === 1 && !story.sourceOnly)
    el('facts').append(node('li', '这条建议没有引用相关微博原文，请核对事件背景。'))
  if (pinned)
    el('facts').append(
      node('li', '后续榜单 ' + latest.end.slice(11, 16) + ' · ' + entry.story.facts[0])
    )
  text(
    'source-info',
    issue.start +
      ' 至 ' +
      issue.end.slice(11) +
      ' 北京时间' +
      (issue.model ? ' · ' + issue.model + ' 提供建议' : '') +
      (older ? ' · 榜单已超过 15 分钟，请核对最新情况' : '')
  )
  el('compose').hidden = local && story.blocked
  el('select-copy').hidden = item.phase !== 'ready'
  text(
    'copy-title',
    { review: '送审原稿', ready: '待发文案', held: '暂缓稿件', delivered: '交接原稿' }[
      item.phase
    ] ?? '微博文案'
  )
  let decision = ''
  if (story.blocked && (item.phase === 'open' || item.phase === 'writing'))
    decision = local
      ? '关键信息待核实，暂不提供文案。'
      : '关键信息待核实。请核对出处后自行撰稿，由另一位编辑复审。'
  else if (item.phase === 'review')
    decision =
      '第 ' +
      item.round +
      ' 轮复审 · ' +
      (item.owner === desk.me
        ? '请另一位编辑把关，修改前可撤回复审。'
        : '请核对上面的原稿。退回修改时，请在协作记录写明原因。')
  else if (item.phase === 'returned')
    decision =
      '退回意见 · ' +
      (item.feedback ??
        item.history.findLast(e => e.action === 'reject')?.note ??
        '请与复审人确认修改意见。')
  else if (item.phase === 'ready')
    decision = item.reviewer ? '第 ' + item.round + ' 轮复审通过' : '已直接选用，未经团队复审'
  else if (item.phase === 'delivered')
    decision = desk.name(item.publisher) + ' 已完成交接。实际发布情况请在微博核对。'
  else if (story.decidedAt && !item.total)
    decision =
      '编辑 ' + desk.name(story.editor) + ' 于 ' + clock(story.decidedAt) + ' ' + stateName(story)
  if (item.phase === 'ready')
    decision += item.publisher
      ? ' · ' + desk.name(item.publisher) + ' 已接手，请勿重复处理。'
      : ' · 尚未指定跟进人。'
  text('decision', decision)
  el('decision').dataset.warn = String(item.phase === 'returned')
}

export function variants(item, choice, editable, select) {
  const host = el('variants')
  host.replaceChildren()
  const drafts = item.edition.stories[0].drafts
  if (editable && drafts.length > 1)
    drafts.forEach((d, i) => {
      const saved = item.copy !== d.text && item.choice === i
      host.append(action('variant-' + i, saved ? '当前稿' : d.label, () => select(i), choice === i))
    })
  el('copy').value = item.choice === choice ? item.copy : (drafts[choice]?.text ?? '')
}

export function renderActivity(item, desk) {
  const entries = item.history.toReversed().map((e, i) => {
    const li = node('li')
    const who = desk.name(e.actor)
    const avatar = node(
      'span',
      Array.from(who)[0].toUpperCase(),
      'avatar' + (e.actor === desk.me ? ' self' : '')
    )
    avatar.setAttribute('aria-hidden', 'true')
    const body = node('div')
    const line = node('div', null, 'line')
    const time = node('time', clock(e.time))
    time.dateTime = e.time
    time.title = new Date(e.time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    line.append(node('strong', who), time)
    const round = ['approve', 'submit', 'reject', 'withdraw'].includes(e.action)
      ? '第 ' + e.round + ' 轮 · '
      : ''
    body.append(
      line,
      node('small', round + verbs[e.action] + (e.to ? '给 ' + desk.name(e.to) : ''))
    )
    if (e.note) body.append(node('p', e.note))
    if (e.action === 'submit') {
      const version = node('details')
      const summary = node('summary', '查看送审稿')
      summary.dataset.testid = 'editor-version-' + i
      version.append(summary, node('p', e.copy))
      body.append(version)
    }
    li.append(avatar, body)
    return li
  })
  el('activity').replaceChildren(...entries)
  text(
    'history-info',
    !entries.length
      ? '还没有协作记录。认领、留言和审稿意见会显示在这里。'
      : item.total > activityLimit
        ? '共 ' + item.total + ' 条记录，保留最近 ' + activityLimit + ' 条。'
        : ''
  )
}

export function analysisStatus(fresh, desk, local) {
  const status = desk.progress
  const displayed = []
  if (
    status &&
    Number.isSafeInteger(status.finishedAt) &&
    status.finishedAt > 0 &&
    status.finishedAt < 8640000000000000
  ) {
    const time = new Date(status.finishedAt).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Shanghai',
      hourCycle: 'h23',
    })
    if (status.outcome === 'failed') displayed.push(time + ' 选题分析未完成，已保留上一批。')
    if (status.outcome === 'empty') displayed.push(time + ' 暂无合适的预热建议，可从榜单直接写稿。')
  }
  if (!displayed.length && fresh?.omitted)
    displayed.push('本批有 ' + fresh.omitted + ' 条建议未通过核对，已隐藏。')
  el('analysis').hidden = !displayed.length || desk.view !== 'feed' || local || !!desk.period
  el('analysis').dataset.warn = String(status?.outcome === 'failed')
  text('analysis', displayed.join(' '))
}
