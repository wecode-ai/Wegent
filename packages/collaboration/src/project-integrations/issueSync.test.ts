import { describe, expect, it, vi } from 'vitest'
import type { CollaborationIssue } from '../types'
import { IssueConflict, type Change, type Link } from './contract'
import { definition } from './definition'
import { applyPlan, type Run } from './effects'
import { digest, permissions, validatePlan } from './projection'
import { newReport } from './report'

const binding = {
  definition: definition({
    version: 1,
    id: 'sync',
    name: 'Example',
    program: { url: 'https://internal.example/data' },
    issues: true,
  }),
  revision: 1,
}

const row = { key: 'one', title: 'Application', description: 'Evidence', status: 'inbox' }
const key = digest([binding.definition.id, row.key])
const created = { trigger: 'create', from_status: '', to_status: row.status }
const assigned = { from_status: row.status, to_status: 'in_progress', trigger: 'assignment' }
const automation = { rule_id: 'rule', rule_name: 'Intake', run_id: 'run' }

function intake(store: 'local' | 'backend', overrides: object = {}, source = row) {
  const transition = { from_status: source.status, to_status: 'in_progress' }
  const issue = {
    ...source,
    id: 'i',
    cloud_project_id: '12',
    version: 2,
    status: 'in_progress',
    assignee_agent_id: 'agent',
    assignment_history: [],
    status_history: [
      { ...created, to_status: source.status },
      store === 'local'
        ? { ...transition, trigger: 'local_status_change', by_user_id: null }
        : { ...transition, trigger: 'assignment', automation },
    ],
    ...overrides,
  } as unknown as CollaborationIssue
  const links: Record<string, Link> = {}
  const changed = vi.fn()
  const issues = {
    create: vi.fn(async () => issue),
    get: vi.fn(async () => issue),
    update: vi.fn(),
  }
  const run = {
    report: newReport('sync'),
    signal: new AbortController().signal,
    binding,
    grants: permissions(binding),
    observed: new Map(),
    progress: () => {},
    target: {
      project: { id: '12', project_store: store },
      changed,
      device: {
        links: async () => links,
        commit: async (_: unknown, updates: object) => Object.assign(links, updates),
      },
      api: { issues },
    },
  } as unknown as Run
  const sync = (next: Change = source) =>
    applyPlan(run, { issues: [next], data: [], actions: [], state: { cursor: 1 } }, {}, false)
  return { issue, issues, links, changed, run, sync }
}

describe('project integration Issue sync', () => {
  it('links the dispatched Issue after a failed record write without rerunning its tag rule', async () => {
    const { run, issues } = intake('backend')
    const put = vi.fn().mockRejectedValueOnce(new Error('conflict')).mockResolvedValue(true)
    run.data = { put, status: {} } as unknown as Run['data']
    const change = {
      key: 'record',
      collection: 'requests',
      issueKey: row.key,
      revision: 0,
      value: {},
    }
    const parse = (data: object, createTags = ['review']) =>
      validatePlan(
        { issues: [{ ...row, createTags }], data: [data] },
        binding,
        new Set(['inbox']),
        {},
        { ...run.grants, collections: new Set(['requests']) }
      )
    expect(() => parse({ ...change, issueKey: 'unknown' })).toThrow('invalidOutput')
    expect(() => parse({ ...change, value: { issueId: 'forged' } })).toThrow('invalidOutput')
    expect(() => parse(change, ['review', ' review '])).toThrow('invalidOutput')
    const plan = parse(change)
    await applyPlan(run, plan, {}, true)
    expect(put).not.toHaveBeenCalled()
    expect(issues.create).not.toHaveBeenCalled()
    await expect(applyPlan(run, plan, {}, false)).rejects.toThrow('conflict')
    await applyPlan(run, plan, {}, false)
    expect(issues.create).toHaveBeenCalledExactlyOnceWith(
      '12',
      expect.objectContaining({ tags: ['review'], requestId: key }),
      run.signal
    )
    expect(put).toHaveBeenLastCalledWith({ ...change, value: { issueId: 'i' } })
    expect(issues.update).not.toHaveBeenCalled()
  })

  it.each([
    ['backend', 'inbox'],
    ['backend', 'pending'],
    ['local', 'inbox'],
  ] as const)(
    'links an immediately dispatched %s Issue from %s without resetting or redispatching it',
    async (store, status) => {
      const source = { ...row, status }
      const { issue, issues, links, changed, run, sync } = intake(store, {}, source)
      expect(await sync()).toMatchObject({
        items: [{ issueId: issue.id, status: 'in_progress', result: 'created' }],
        state: { cursor: 1 },
        report: { outcome: 'complete', issues: 1 },
      })
      expect(changed).toHaveBeenCalledWith([issue])
      expect(links[key]).toEqual({ id: issue.id, digest: digest(source) })
      expect((await sync()).items[0].result).toBe('unchanged')
      run.observed.set(key, issue)
      expect((await sync()).items[0].result).toBe('unchanged')
      expect(issues.create).toHaveBeenCalledOnce()
      expect(issues.get).not.toHaveBeenCalled()
      expect(issues.update).not.toHaveBeenCalled()
      expect(changed).toHaveBeenCalledOnce()
    }
  )

  it.each([
    ['manual assignment', 'backend', { status_history: [created, assigned] }],
    ['manual local assignment', 'local', { assignment_history: [{ action: 'assign' }] }],
    ['unassigned local move', 'local', { assignee_agent_id: null }],
    ['missing history', 'backend', { status_history: [] }],
    [
      'later manual changes',
      'backend',
      {
        status_history: [
          created,
          { ...assigned, automation },
          { trigger: 'edit', to_status: 'pending' },
          { trigger: 'edit', to_status: 'in_progress' },
        ],
      },
    ],
    ['edited title', 'backend', { title: 'Manual title' }],
    ['edited description', 'local', { description: 'Manual evidence' }],
  ] as const)(
    'preserves a conflicting Issue on request ID replay with %s',
    async (_, store, overrides) => {
      const { issues, links, sync } = intake(store, overrides)
      await expect(sync()).rejects.toBeInstanceOf(IssueConflict)
      expect(links).toEqual({})
      expect(issues.update).not.toHaveBeenCalled()
    }
  )

  it('does not move an assigned Issue back to the inbox when the source changes', async () => {
    const { issues, sync } = intake('backend')
    await sync()
    await expect(sync({ ...row, title: 'New title' })).rejects.toBeInstanceOf(IssueConflict)
    expect(issues.update).not.toHaveBeenCalled()
  })

  it('still checks the exact status returned by updates to linked Issues', async () => {
    const { issue, issues, links, sync } = intake('backend')
    const prior = { ...row, status: 'pending' }
    const link = { id: issue.id, digest: digest(prior) }
    links[key] = link
    issues.get.mockResolvedValue({ ...issue, status: prior.status, status_history: [] })
    issues.update.mockResolvedValue(issue)
    await expect(sync()).rejects.toThrow('conflict')
    expect(links[key]).toEqual(link)
  })

  it('requires the displayed source and exact reviewed version when recovering a link on a new device', async () => {
    const prior = {
      id: 'i',
      cloud_project_id: '12',
      title: 'draft',
      description: 'edited',
      status: 'open',
      version: 2,
    }
    const next = {
      key: 'key',
      title: 'new',
      description: 'generated',
      status: 'open',
    }
    const plan = { issues: [next], data: [], actions: [], state: {} }
    const run = {
      report: newReport('sync'),
      signal: new AbortController().signal,
      binding,
      grants: permissions(binding),
      observed: new Map(),
      progress: () => {},
      target: {
        project: { id: '12' },
        changed: () => {},
        device: { links: async () => ({}), commit: async () => {} },
        api: {
          issues: {
            create: async () => prior,
            get: async () => prior,
            update: async (_: string, input: object) => Object.assign(prior, input),
          },
        },
      },
    } as unknown as Run
    const sync = () => applyPlan(run, plan, {}, false)
    await expect(sync()).rejects.toBeInstanceOf(IssueConflict)
    // Reading a linked issue is not consent to discard manual edits.
    const key = digest([binding.definition.id, next.key])
    run.observed.set(key, prior as never)
    await expect(sync()).rejects.toBeInstanceOf(IssueConflict)
    expect(prior.description).toBe('edited')
    run.observed.clear()
    run.review = new IssueConflict({ ...prior } as never, { ...next })
    next.title = 'changed'
    await expect(sync()).rejects.toThrow('changed')
    next.title = 'new'
    prior.version++
    await expect(sync()).rejects.toBeInstanceOf(IssueConflict)
    expect(prior.description).toBe('edited')
    run.review = new IssueConflict({ ...prior } as never, { ...next })
    expect((await sync()).items[0].result).toBe('updated')
    expect(prior.description).toBe('generated')
  })
  it('keeps links for applied rows when a later row conflicts, without advancing the checkpoint', async () => {
    const first = {
      key: 'one',
      title: 'item',
      description: 'first',
      status: 'open',
    }
    const second = { ...first, key: 'two' }
    const existing = {
      id: 'old',
      cloud_project_id: '12',
      ...second,
      description: 'manual',
      version: 2,
    }
    const links = {
      [digest(['sync', 'two'])]: { id: 'old', digest: digest(second) },
    }
    const run = {
      report: newReport('sync'),
      binding,
      progress: () => {},
      signal: new AbortController().signal,
      grants: permissions(binding),
      observed: new Map(),
      target: {
        project: { id: '12' },
        changed: () => {},
        device: {
          links: async () => links,
          commit: async (_: unknown, updates: object) => Object.assign(links, updates),
        },
        api: {
          issues: {
            create: async () => ({
              ...first,
              id: 'new',
              cloud_project_id: '12',
            }),
            get: async () => existing,
          },
        },
      },
    } as unknown as Run
    const plan = {
      issues: [first, { ...second, title: 'change' }],
      actions: [],
      data: [],
      state: { cursor: 2 },
    }
    await expect(applyPlan(run, plan, {}, false)).rejects.toBeInstanceOf(IssueConflict)
    expect(links[digest(['sync', 'one'])]).toMatchObject({
      id: 'new',
      digest: digest(first),
    })
    expect(existing.description).toBe('manual')
    expect(run.report.issues).toBe(1)
  })
})
