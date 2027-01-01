import { expect, test } from 'vitest'
import { runtimeItem } from '@/features/notifications/standInNotifications.fixtures'
import { createHandoffSession } from './standInHandoffSession'
import { handoffPreview, handoffState, handoffSuggestions, receiptRun } from './standInHandoffModel'
import { activityOutcome, buildReport, groupReportRows } from './standInReportModel'

const day = new Date(2026, 11, 22).getTime()
const now = day + 30_000
const origin = {
  ...(runtimeItem.task.runtimeHandle?.origin as object),
  type: 'issue_dispatch',
  userId: 7,
}

test('reused Issue counts once per period and keeps its old outcome during another execution', () => {
  const item = {
    ...runtimeItem,
    task: {
      ...runtimeItem.task,
      updatedAt: now,
      runtimeHandle: {
        origin,
        standInPreviousAt: day - 2000,
        standInLastRun: [day, day + 2000, 1000, 'failed'],
        standInTiming: { start: day + 10_000, wait: 1000, waitingSince: day + 25_000 },
      },
    },
  }
  expect(buildReport([item], 'today', now + 9000, undefined, true)).toMatchObject({
    live: false,
    total: 22000,
    wait: 7000,
  })
  const history = new Map([[item.key, [[day - 7000, day - 2000, 300, 'done']]]])
  expect(buildReport([item], 'yesterday', now)).toMatchObject({
    missingHistory: true,
    counts: { all: 0 },
  })
  const yesterday = buildReport([item], 'yesterday', now, history)
  expect(yesterday).toMatchObject({
    live: false,
    total: 5000,
    wait: 300,
    counts: { completed: 1, all: 1 },
  })
  expect(buildReport([item], 'today', now)).toMatchObject({
    live: true,
    total: 22000,
    wait: 7000,
    counts: { running: 1, all: 1 },
  })
  expect(buildReport([item], 'week', now, history)).toMatchObject({
    total: 27000,
    wait: 7300,
    counts: { all: 1, running: 1 },
  })
})

test('old tasks without timing, private conversations and delegated branches cannot inflate durations', () => {
  const task = { ...runtimeItem.task, status: 'done', running: false, completedAt: now }
  const items = [
    origin,
    { ...origin, type: 'stand_in_identity' },
    { ...origin, type: 'connection_work' },
    { ...origin, roleDelegation: { root: 'a' } },
  ].map(source => ({ ...runtimeItem, task: { ...task, runtimeHandle: { origin: source } } }))
  expect(buildReport(items, 'today', now)).toMatchObject({
    measured: 0,
    counts: { all: 1, completed: 1 },
  })
})

test('filters by the actual connection, status and keyword even when identical titles mention another source', () => {
  const providers = [
    ['github', '@wegent/dsh-connection-git/github'],
    ['gitlab', '@wegent/dsh-connection-git/gitlab'],
    ['email', '@wegent/dsh-connection-runtime/email'],
    ['other', 'custom/connector'],
  ] as const
  const inbox = providers.map(([id, sourceProvider]) => ({
    ...runtimeItem,
    key: id,
    projectName: 'Payments',
    task: {
      ...runtimeItem.task,
      title: 'DingTalk follow-up',
      running: false,
      status: 'done',
      completedAt: now,
      runtimeHandle: {
        origin: { ...origin, type: 'connection_work', inboxWorkId: id, sourceProvider },
      },
    },
  }))
  const report = buildReport(inbox, 'today', now)
  const matched = groupReportRows(report.rows, 'completed', 'payments')
  expect(matched.get('all')).toHaveLength(4)
  for (const [key] of providers) expect(matched.get(key)?.map(row => row.item.key)).toEqual([key])
  expect(matched.has('dingtalk')).toBe(false)
  expect(groupReportRows(report.rows, 'running', 'payments').get('all')).toEqual([])
  expect(groupReportRows(report.rows, 'completed', 'absent').get('all')).toEqual([])
})

test('automatic runs count the business outcome separately from successful execution', () => {
  const items = ['needs_owner', 'risk', 'unconfirmed', 'tracking', 'waiting_reply', 'done'].map(
    outcome => ({
      ...runtimeItem,
      key: outcome,
      task: {
        ...runtimeItem.task,
        running: false,
        status: 'done',
        completedAt: now,
        runtimeHandle: { origin, standInLastRun: [day, day + 2000, 300, outcome] },
      },
    })
  )
  expect(
    items.filter(item => handoffState(item, day + 2000).pending).map(item => item.key)
  ).toEqual(['needs_owner', 'risk', 'unconfirmed'])
  expect(handoffState(items[0], day + 1000).pending).toBe(false)
  const beforeRunEnd = new Date(day + 1000).toISOString()
  const afterRunEnd = new Date(day + 3000).toISOString()
  expect(receiptRun(items[0], undefined, beforeRunEnd)).toBe(0)
  expect(receiptRun(items[0], undefined, afterRunEnd)).toBe(day + 2000)
  expect(receiptRun(items[0], day + 1000, afterRunEnd)).toBe(day + 1000)
  expect(receiptRun(items[0], 'invalid', afterRunEnd)).toBe(0)
  const report = buildReport(items, 'today', now)
  expect(report.counts).toMatchObject({ all: 6, completed: 1, waiting: 3, running: 2 })
  expect(report.completed.map(row => row.item.key)).toEqual(['done'])
  expect(
    groupReportRows(report.rows, 'waiting', '')
      .get('all')
      ?.map(row => row.item.key)
      .sort()
  ).toEqual(['needs_owner', 'risk', 'unconfirmed'])
  expect(report.total).toBe(12000)
  expect(report.carried).toEqual([])
  const later = buildReport(items, 'today', now + 9 * 86400000)
  expect(later.counts.all).toBe(0)
  expect(later.total).toBe(0)
  expect(later.carried.map(row => activityOutcome(row.item))).toEqual([
    'needs_owner',
    'risk',
    'unconfirmed',
    'tracking',
    'waiting_reply',
  ])
  expect(buildReport(items, 'yesterday', now + 9 * 86400000).carried).toEqual([])
  items[0].task.runtimeHandle.standInLastRun[3] = 'done'
  items[1].task.status = 'archived'
  expect(buildReport(items, 'today', now + 9 * 86400000).carried).toHaveLength(3)
  const failed = items[0]
  failed.task.status = 'failed'
  failed.task.runtimeHandle.standInLastRun[3] = 'failed'
  expect(handoffState(failed).pending).toBe(true)
  expect(buildReport([failed], 'today', now + 86400000).carried).toHaveLength(1)
})

test('ongoing work carries its own target and only AI runs expose a delegated task', () => {
  const address = { taskId: 'specialist', deviceId: 'remote' }
  const items = ['delegated', 'waiting_person', 'waiting_event'].map((status, index) => ({
    ...runtimeItem,
    key: status,
    task: {
      ...runtimeItem.task,
      running: false,
      status: 'done',
      completedAt: now,
      runtimeHandle: {
        origin,
        standInLastRun: [
          day,
          now,
          0,
          status,
          { name: ['Reviewer', 'sifang', 'CI'][index], ...address },
        ],
      },
    },
  }))
  const report = buildReport(items, 'today', now)
  expect(report.counts).toMatchObject({ running: 3, waiting: 0, completed: 0 })
  expect(report.rows.map(row => [row.latest.target, row.latest.delegation])).toEqual([
    ['Reviewer', address],
    ['sifang', undefined],
    ['CI', undefined],
  ])
  expect(items.some(item => handoffState(item).pending)).toBe(false)
  items[0].task.runtimeHandle.standInLastRun = [day, now, 0, 'done']
  expect(buildReport(items, 'today', now).rows[0].latest.delegation).toBeUndefined()
})

test('only bounded standalone drafts are offered and a credential-bearing PR URL cannot become a shortcut', () => {
  const proposal = '【建议操作】核对提交 | 核对最新提交'
  const cut = '【建议操作】批准 | 仅批准 CI'
  const prefix = 'x'.repeat(4096 - proposal.length - cut.length - 2) + '\n' + proposal + '\n' + cut
  const complete = [{ label: '核对提交', draft: '核对最新提交' }]
  expect(handoffSuggestions(prefix + '，不合并 PR。').choices).toEqual(complete)
  expect(handoffSuggestions(prefix, true).choices).toEqual(complete)
  expect(handoffSuggestions(cut, true).choices).toEqual([])
  const links = '[Issue](https://example.org/issue/7) [PR](https://github.com/a/b/pull/5478)'
  expect(handoffSuggestions(links).change?.number).toBe('5478')
  expect(handoffSuggestions(links + ' [PR](https://github.com/a/b/pull/2)').change).toBeNull()
  expect(
    handoffPreview('【需要接手】\n**[PR #5478](https://github.com/a/b/pull/5478)** 缺少 CI\n详情')
  ).toBe('PR #5478 缺少 CI')
  expect(
    handoffSuggestions(
      [
        '> 【建议操作】引用 | quoted',
        '【建议操作】核对提交｜核对最新提交',
        '【建议操作】核对提交 | duplicate',
        '[Suggested action] Stop | Do not merge',
        '[Suggested action] Hidden | hidden\u202etext',
        '[Suggested action] Long | ' + 'x'.repeat(281),
        '[PR](https://github.com@other.example/a/b/pull/5478)',
      ].join('\n')
    )
  ).toEqual({
    choices: [
      { label: '核对提交', draft: '核对最新提交' },
      { label: 'Stop', draft: 'Do not merge' },
    ],
    change: null,
  })
})

test('cancelling a resumed edit restores deferral across remounts and failed sends', () => {
  const session = createHandoffSession()
  const alert = session('device/task', 12)
  alert.update({ later: true })
  alert.beginEdit('Review the draft')
  alert.update({ draft: 'Review the final document' })
  const report = session('device/task', 12)
  report.cancelEdit()
  expect(alert.getSnapshot()).toEqual({ later: true })

  report.beginEdit('Continue')
  expect(alert.submit()).toBe('Continue')
  report.cancelEdit()
  expect(alert.getSnapshot().delivery).toBe('sending')
  alert.update({ draft: 'Continue', delivery: 'failed' })
  report.cancelEdit()
  expect(alert.getSnapshot()).toEqual({ later: true })
})

test('remounted alerts share one submission with the report and ignore late results from older runs', () => {
  const session = createHandoffSession()
  const alert = session('device/task', 12)
  alert.update({ draft: 'Only review this commit' })
  const report = session('device/task', 12)
  expect(report.submit()).toBe('Only review this commit')
  expect(alert.submit()).toBeUndefined()
  expect(session('other/task', 12).getSnapshot()).toEqual({})
  const next = session('device/task', 13)
  expect(next.getSnapshot()).toEqual({})
  next.update({ draft: 'New instruction' })
  alert.update({ delivery: 'submitted' })
  expect(next.getSnapshot()).toEqual({ draft: 'New instruction' })
  next.cancelEdit()
  expect(next.getSnapshot()).toEqual({})
  alert.update({ draft: 'Only review this commit', delivery: 'failed' })
  expect(alert.getSnapshot()).toEqual({})
})
