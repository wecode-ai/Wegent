import type { MentionMenuRow } from './ComposerMentionMenu'
import type {
  ComposerMentionPresentation,
  ComposerExternalMentionPresentation,
  RuntimeWorkspaceSearchItem,
} from './workspaceMentionTypes'

export function mentionRowKey(row: MentionMenuRow): string {
  switch (row.kind) {
    case 'candidate':
      return row.candidate.key
    case 'external':
      return `external:${row.candidate.type}:${row.candidate.id}`
    case 'execution':
      return `execution:${row.option.icon}:${row.option.id}`
    case 'path':
      return `path:${row.item.root}:${row.item.path}`
    default:
      return row.kind
  }
}

// Each immutable source list keeps its own offsets when a sibling list settles.
const offsets = new WeakMap<MentionMenuRow[], Map<string, number>>()
export function indexMentionRows<Row extends MentionMenuRow>(groups: Row[][]) {
  let length = 0
  const sections = groups.map(rows => {
    let positions = offsets.get(rows)
    if (!positions) {
      positions = new Map()
      for (const [index, row] of rows.entries()) positions.set(mentionRowKey(row), index)
      offsets.set(rows, positions)
    }
    const start = length
    length += rows.length
    return { rows, start, positions }
  })
  return {
    length,
    map<T>(render: (row: Row, index: number) => T) {
      const children = new Array<T>(length)
      for (const { rows, start } of sections) {
        rows.forEach((row, i) => {
          children[start + i] = render(row, start + i)
        })
      }
      return children
    },
    at(index: number) {
      for (const { rows, start } of sections) {
        if (index < start + rows.length) return rows[index - start]
      }
    },
    position(key: string) {
      for (const { positions, start } of sections) {
        const index = positions.get(key)
        if (index !== undefined) return start + index
      }
    },
  }
}

export function createComposerMentionRows<
  C extends ComposerMentionPresentation,
  E extends ComposerExternalMentionPresentation,
>({
  open,
  mode,
  query,
  skillCandidates,
  conversations,
  contributedCandidates,
  externalCandidates,
  cloudProjectsOpen,
  cloudProjectScopeActive,
  cloudSpaceEnabled,
  cloudProjectCandidates,
  filteredCloudProjectCandidates,
  canSetGoal,
  canSetPlanMode,
  canDraw = false,
  planModeActive,
  workspaceMatches,
}: {
  open: boolean
  mode?: 'skill' | 'mention' | 'slash'
  query: string
  skillCandidates: C[]
  conversations: C[]
  contributedCandidates: C[]
  externalCandidates: E[]
  cloudProjectsOpen: boolean
  cloudProjectScopeActive: boolean
  cloudSpaceEnabled: boolean
  cloudProjectCandidates: C[]
  filteredCloudProjectCandidates: C[]
  canSetGoal: boolean
  canSetPlanMode: boolean
  canDraw?: boolean
  planModeActive: boolean
  workspaceMatches: RuntimeWorkspaceSearchItem[]
}): [MentionMenuRow<C, E>[], MentionMenuRow<C, E>[]?] {
  if (!open) return [[]]
  const candidateRows = (items: C[]): MentionMenuRow<C, E>[] =>
    items.map(candidate => ({ kind: 'candidate', candidate }))
  const externalRows: MentionMenuRow<C, E>[] = externalCandidates.map(candidate => ({
    kind: 'external',
    candidate,
  }))
  if (mode === 'skill') return [candidateRows(skillCandidates)]
  if (!query.trim()) {
    if (cloudProjectsOpen && cloudProjectCandidates.length)
      return [[{ kind: 'cloud-back-action' }, ...candidateRows(cloudProjectCandidates)]]
    return [
      [
        { kind: 'files-action' },
        ...candidateRows(contributedCandidates),
        ...externalRows,
        ...(canSetGoal ? [{ kind: 'goal-action' } as const] : []),
        ...(!planModeActive && canSetPlanMode ? [{ kind: 'plan-action' } as const] : []),
        ...(canDraw ? [{ kind: 'draw-action' } as const] : []),
        ...(cloudSpaceEnabled ? [{ kind: 'cloud-space-direct-action' } as const] : []),
        ...(cloudSpaceEnabled && cloudProjectCandidates.length
          ? [{ kind: 'cloud-projects-action' } as const]
          : []),
        ...candidateRows(conversations),
        ...candidateRows(skillCandidates),
      ],
    ]
  }
  if (cloudProjectScopeActive)
    return [
      [{ kind: 'cloud-space-direct-action' }, ...candidateRows(filteredCloudProjectCandidates)],
    ]
  return [
    [...candidateRows(contributedCandidates), ...externalRows, ...candidateRows(conversations)],
    [
      ...candidateRows(skillCandidates),
      ...workspaceMatches.map(item => ({ kind: 'path' as const, item })),
    ],
  ]
}
