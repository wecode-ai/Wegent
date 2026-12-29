import { projectRuntimeConversationTurns } from '@wegent/chat-core/runtime-conversation-turns'
import { describe, expect, it, vi } from 'vitest'
import type {
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import { createSubagentCollector, getTurnBlock, updateSubagentBranches } from './subagentTurns'

describe('native subagent hierarchy', () => {
  const worker = (id: string, agentPath?: string) => ({
    id,
    agentThreadId: id,
    agentPath,
    type: 'subagent' as const,
    createdAt: 1,
    status: 'done' as const,
  })
  const message = (id: string, blocks: WorkbenchMessage['blocks']): WorkbenchMessage => ({
    role: 'assistant',
    id,
    turnId: id,
    blocks,
    createdAt: '',
    content: '',
    status: 'done',
  })
  const first = message('first', [worker('one', '/root/one'), worker('two', '/root/two')])
  const child = worker('child', '/root/one/worker')

  it('recovers pathless dispatches from the selected thread without inferring unrelated edges', () => {
    const collect = createSubagentCollector()
    const spawn = { ...worker('leaf'), toolName: 'spawnAgent' }
    const messages = projectRuntimeConversationTurns([
      {
        id: 'dispatch',
        status: 'done',
        items: [
          spawn,
          worker('status'),
          {
            ...spawn,
            id: 'invalid',
            agentThreadId: 'invalid',
            agentPath: '../bad',
          },
        ].map(block => ({ type: 'block' as const, block, id: block.id })),
      },
    ])
    const histories = updateSubagentBranches(undefined, 'one', { messages })
    for (const root of [message('root', [worker('one')]), first]) {
      const result = collect([root], true, undefined, 'pane', histories)
      expect(result.getActivity('leaf')?.agentThreadId).toBe('leaf')
      expect(result.getActivity('status')).toBeUndefined()
      expect(result.getActivity('invalid')).toBeUndefined()
      expect(result.turns[0].parents?.get(root.blocks!.length)).toBe(0)
    }
  })

  it('resolves late paths and preserves the latest state and original turn across resumes', () => {
    const collect = createSubagentCollector()
    const updates = message('later', [
      worker('leaf', '/root/one/worker/leaf'),
      worker('other', '/root/two/worker'),
      {
        type: 'tool',
        id: 'spawn',
        toolName: 'spawn_agent',
        toolOutput: { agent_id: 'child' },
        createdAt: 1,
        status: 'done',
      },
      { ...child, status: 'streaming' },
    ])
    const resumed = message('resume', [{ ...worker('child'), id: 'finished' }])
    const messages = [first, updates, resumed]
    const hidden = collect(messages, false)
    const graph = collect(messages, true)
    expect(graph.turns).toHaveLength(1)
    const [turn] = graph.turns
    expect(turn.counts.done).toBe(5)
    const ids = turn.blocks.map(block => block.id)
    const links = Array.from(turn.parents!, ([child, parent]) => [ids[child], ids[parent]])
    expect(Object.fromEntries(links)).toEqual({ finished: 'one', other: 'two', leaf: 'finished' })
    expect(graph.focusTarget('spawn')).toEqual({ turnId: 'first', activityId: 'finished' })
    expect(graph.byActivity.get('spawn')?.assignmentIndex).toBe(
      hidden.byActivity.get('spawn')?.assignmentIndex
    )
    expect(collect(messages, true).turns[0].graphRevision).toBe(turn.graphRevision)
  })

  it('honors explicit nesting and leaves ambiguous or missing paths unlinked', () => {
    const input = message('turn', [
      worker('one', '/root/one'),
      worker('other', '/root/one'),
      worker('two', '/root/two'),
      child,
      worker('missing', '/root/unknown/worker'),
      { ...worker('nested', '/root/one/nested'), parentToolUseId: 'two' },
    ])
    const [turn] = createSubagentCollector()([input], true).turns
    expect(Array.from(turn.unlinked!, i => turn.blocks[i].id)).toEqual(['child', 'missing'])
    expect(turn.parents?.size).toBe(1)
    expect(turn.parents?.get(turn.blocks.findIndex(block => block.id === 'nested'))).toBe(2)
  })

  it('matches a late cross-message parent by its explicit activity reference', () => {
    const collect = createSubagentCollector()
    const early = message('start', [{ ...worker('child'), parentToolUseId: 'spawn' }])
    const late = message('later', [{ ...worker('parent'), id: 'spawn' }])
    expect(collect([early], true).turns[0].unlinked?.has(0)).toBe(true)
    const [turn] = collect([early, late], true).turns
    expect(turn.unlinked).toBeUndefined()
    expect(turn.parents?.get(1)).toBe(0)
    expect(turn.blocks[0].agentThreadId).toBe('parent')
  })

  it('retains an orphan only in the sidebar and waits for its explicit owner despite a matching path', () => {
    const collect = createSubagentCollector()
    const pending = { ...child, parentToolUseId: 'spawn' }
    const turn = {
      id: 'turn',
      status: 'done' as const,
      items: [{ id: 'child', type: 'block' as const, block: pending }],
    }
    const early = projectRuntimeConversationTurns([turn])
    expect(early.flatMap(message => message.blocks ?? [])).toEqual([])
    expect(collect(early, true).turns[0].unlinked?.has(0)).toBe(true)
    const withRoot = {
      ...turn,
      items: [
        { id: 'one', type: 'block' as const, block: worker('one', '/root/one') },
        ...turn.items,
      ],
    }
    const messages = projectRuntimeConversationTurns([withRoot])
    const waiting = collect(messages, true)
    expect(waiting.turns[0].parents).toBeUndefined()
    expect(waiting.turns[0].unlinked?.size).toBe(1)
    const spawn = worker('spawn', '/root/one/team')
    const history = { one: { messages: [message('history', [spawn])] } }
    const fromHistory = collect(messages, true, undefined, undefined, history)
    const [graph] = fromHistory.turns
    const ids = graph.blocks.map(block => block.id)
    expect(graph.parents?.get(ids.indexOf('child'))).toBe(ids.indexOf('spawn'))
    const loaded = projectRuntimeConversationTurns([
      withRoot,
      { id: 'later', status: 'done', items: [{ id: 'spawn', type: 'block', block: spawn }] },
    ])
    const result = collect(loaded, true)
    expect(result.total).toBe(3)
    const [linked] = result.turns
    expect(linked.unlinked).toBeUndefined()
    expect(linked.parents?.get(2)).toBe(1)
  })

  it('keeps the dispatch anchor and nested children through late ancestors and text deltas', () => {
    const collect = createSubagentCollector()
    const spawn = {
      type: 'tool' as const,
      id: 'spawn',
      parentToolUseId: 'parent',
      createdAt: 1,
      status: 'done' as const,
      toolName: 'spawn_agent',
      toolOutput: { agent_id: 'worker' },
    }
    const input: RuntimeConversationTurn = {
      id: 'main',
      status: 'streaming',
      items: [
        { type: 'block', id: 'spawn', block: spawn },
        { type: 'block', id: 'worker', block: { ...worker('worker'), parentToolUseId: 'parent' } },
      ],
    }
    const read = (turn: RuntimeConversationTurn) =>
      collect(projectRuntimeConversationTurns([turn]), true)
    const initial = read(input)
    expect(initial.total).toBe(1)
    expect(initial.getActivity('spawn')?.agentThreadId).toBe('worker')
    expect(initial.turns[0].unlinked?.has(0)).toBe(true)
    const delta: RuntimeConversationTurn = {
      ...input,
      items: [
        ...input.items,
        {
          type: 'assistant_text',
          id: 'text',
          content: 'Partial',
          createdAt: '',
        },
      ],
    }
    expect(read(delta)).toBe(initial)
    const mixed: RuntimeConversationTurn = {
      ...input,
      items: [{ type: 'block', id: 'root', block: worker('root', '/root/root') }, ...input.items],
    }
    const visible = read(mixed)
    expect(read({ ...mixed, items: [...mixed.items, delta.items.at(-1)!] })).toBe(visible)
    const middle: RuntimeConversationTurn = {
      ...delta,
      items: [
        ...delta.items,
        {
          type: 'block',
          id: 'parent',
          block: { ...worker('parent'), parentToolUseId: 'leader' },
        },
      ],
    }
    const branch = read(middle)
    expect(branch.total).toBe(2)
    expect(branch.getActivity('spawn')?.agentThreadId).toBe('worker')
    expect(branch.turns[0].parents?.get(1)).toBe(0)
    expect(branch.turns[0].unlinked?.has(0)).toBe(true)
    const full = read({
      ...middle,
      items: [...middle.items, { type: 'block', id: 'leader', block: worker('leader') }],
    })
    expect(full.total).toBe(3)
    expect(full.getActivity('spawn')?.agentThreadId).toBe('worker')
    expect(full.turns[0].unlinked).toBeUndefined()
  })

  it('supplements only direct children from opened history without replacing live updates', () => {
    const collect = createSubagentCollector()
    const history = message('history', [
      { ...child, status: 'streaming' },
      worker('child'),
      worker('foreign', '/root/two/foreign'),
      worker('deep', '/root/one/worker/deep'),
    ])
    const histories = { one: { messages: [history] } }
    const replay = collect([first], true, undefined, 'pane', histories)
    expect(replay.total).toBe(3)
    expect(replay.turns[0].parents?.get(2)).toBe(0)
    expect(replay.counts.done).toBe(3)
    expect(replay.getActivity('child')?.id).toBe('child')
    for (const open of [false, true, false, true]) {
      const current = collect([first], open, undefined, 'pane', histories)
      expect(current.total).toBe(3)
      expect(current.turns).toHaveLength(open ? 1 : 0)
      expect(current.focusTarget('child')?.turnId).toBe(open ? 'first' : undefined)
    }
    const live = message('later', [{ ...worker('child'), id: 'live', status: 'streaming' }])
    const look = { assignmentGroup: 'child', assignmentIndex: 0 }
    expect(replay.getActivity('child')).toMatchObject(look)
    const visible = collect([first, live], true, [], 'pane', histories)
    expect(visible.getActivity('live')).toMatchObject(look)
    collect([first], true, undefined, 'pane', histories)
    // A hidden pane omits branch transcripts while live events keep arriving.
    expect(collect([first], false, undefined, 'pane').total).toBe(2)
    collect([first, live], false, undefined, 'pane')
    const expanded = updateSubagentBranches(histories, 'child', {
      messages: [message('dispatch', [worker('leaf', '/root/one/worker/leaf')])],
    })
    const next = collect([first, live], true, [], 'pane', expanded)
    expect(next.getActivity('leaf')?.agentThreadId).toBe('leaf')
    expect(next.total).toBe(4)
    expect(next.turns[0].counts.working).toBe(1)
    expect(next.getActivity('child')).toBeUndefined()
    expect(next.turns[0].parents?.get(2)).toBe(0)
    expect(next.focusTarget('live')?.turnId).toBe('first')
    expect(next.getActivity('live')).toMatchObject(look)
    expect(next.resumed?.get('live')).toMatchObject(look)
    const done = message('later', [{ ...worker('child'), id: 'live' }])
    const settled = collect([first, done], true, [], 'pane', expanded)
    expect(settled.getActivity('live')).toMatchObject({ ...look, status: 'done' })
    expect(collect([first], true, undefined, 'other').total).toBe(2)
    const other = collect([first, live], true, [], 'other')
    expect(other.getActivity('live')?.assignmentGroup).toBe('live')
  })

  it('recovers deeper branches when a pathless middle thread resumes before its parent', () => {
    const collect = createSubagentCollector()
    const leaf = worker('leaf', '/root/one/worker/leaf')
    const histories = {
      one: { messages: [message('parent-history', [child])] },
      child: { messages: [message('child-history', [leaf])] },
    }
    const early = message('early', [{ ...worker('child'), status: 'streaming' }])
    for (const messages of [
      [first],
      [early, first],
      [early, first, message('last', [leaf])],
      [first],
    ]) {
      const result = collect(messages, true, undefined, 'pane', histories)
      expect(result.total).toBe(4)
      expect(result.turns).toHaveLength(1)
      const [turn] = result.turns
      const ids = turn.blocks.map(block => block.id)
      expect(turn.parents?.get(ids.indexOf('child'))).toBe(ids.indexOf('one'))
      expect(turn.parents?.get(ids.indexOf('leaf'))).toBe(ids.indexOf('child'))
      expect(result.focusTarget('leaf')?.turnId).toBe('first')
    }
  })

  it('retains deeper history when a matching explicit parent is loaded from another branch', () => {
    const histories = {
      one: { messages: [message('team', [worker('spawn', '/root/one/team')])] },
      spawn: { messages: [message('dispatch', [worker('child', '/root/one/team/child')])] },
      child: { messages: [message('work', [worker('leaf', '/root/one/team/child/leaf')])] },
    }
    const collect = createSubagentCollector()
    for (const parentToolUseId of ['spawn', 'unavailable', 'spawn']) {
      const update = message('update', [{ ...worker('child'), parentToolUseId }])
      const graph = collect([first, update], true, undefined, 'pane', histories)
      expect(graph.focusTarget('leaf')?.turnId).toBe(
        parentToolUseId === 'spawn' ? 'first' : undefined
      )
    }
  })

  it('keeps chronological turn order when a parent arrives after an unrelated sibling', () => {
    const graph = createSubagentCollector()(
      [message('early', [child, worker('other')]), message('later', [worker('one', '/root/one')])],
      true
    )
    expect(graph.turns.map(turn => [turn.id, turn.number])).toEqual([
      ['later', 2],
      ['early', 1],
    ])
    expect(graph.turns[0].parents?.get(1)).toBe(0)
  })

  it('reuses the opened branch through live sibling updates and drops it on a path change', () => {
    const collect = createSubagentCollector()
    const readPath = vi.fn(() => child.agentPath)
    const history = message('history', [
      {
        ...child,
        get agentPath() {
          return readPath()
        },
      },
    ])
    const histories = { one: { messages: [history] } }
    const original = collect([first], true, undefined, 'pane', histories)
    const reads = readPath.mock.calls.length
    const changed = message('first', [
      worker('one', '/root/one'),
      { ...worker('two', '/root/two'), status: 'streaming' },
    ])
    const active = collect([changed], true, undefined, 'pane', histories)
    expect(active.turns[0].counts.working).toBe(1)
    expect(active.turns[0].blocks).toBe(original.turns[0].blocks)
    expect(getTurnBlock(active.turns[0], 1).status).toBe('streaming')
    expect(getTurnBlock(original.turns[0], 1).status).toBe('done')
    expect(active.turns[0].parents).toBe(original.turns[0].parents)
    expect(original.turns[0].counts.working).toBe(0)
    expect(readPath.mock.calls.length).toBe(reads)
    const otherHistory = message('other-history', [worker('sibling', '/root/two/sibling')])
    const expanded = updateSubagentBranches(histories, 'two', { messages: [otherHistory] })!
    expect(updateSubagentBranches(expanded, 'leaf', { messages: [] })).toBe(expanded)
    const detail = collect([changed], true, undefined, 'pane', expanded, 'two')
    expect(detail.total).toBe(4)
    expect(active.getActivity('sibling')).toBeUndefined()
    expect(active.total).toBe(3)
    expect(detail.turns).toHaveLength(0)
    expect(detail.focusTarget('child')).toBeUndefined()
    expect(detail.getActivity('sibling')?.id).toBe('sibling')
    const overview = collect([changed], true, undefined, 'pane', expanded)
    expect(overview.turns[0].parents?.size).toBe(2)
    expect(readPath.mock.calls.length).toBe(reads)
    const renamed = message('first', [worker('one', '/root/other'), worker('two', '/root/two')])
    expect(collect([renamed], true, undefined, 'pane', histories).total).toBe(2)
  })
})
