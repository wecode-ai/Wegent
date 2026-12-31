import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { LocalDeviceApp, LocalDeviceSkill } from '@wegent/chat-core/runtime-composer-catalog'
import type { CollaborationTranslate } from '../i18n'
import { displaySkillNameFromName, localSkillTestId } from './composerMentions'
export type ComposerMentionCandidate<Project = unknown, Conversation = unknown> =
  | {
      kind: 'extension'
      key: string
      title: string
      description?: string
      metaLabel: string
      testId: string
      enabled: boolean
      reference: string
      searchAliases: string[]
    }
  | {
      kind: 'skill'
      key: string
      title: string
      description?: string
      metaLabel: string
      testId: string
      enabled: boolean
      reference: string
      searchAliases: string[]
      skill: LocalDeviceSkill
    }
  | {
      kind: 'app'
      key: string
      title: string
      description?: string
      metaLabel: string
      testId: string
      enabled: boolean
      reference: string
      searchAliases: string[]
      app: LocalDeviceApp
      statusLabel?: string
    }
  | {
      kind: 'cloud'
      key: string
      title: string
      description?: string
      metaLabel: string
      testId: string
      enabled: boolean
      reference: string
      searchAliases: string[]
      statusLabel?: string
      project?: Project
    }
  | {
      kind: 'conversation'
      key: string
      title: string
      description?: string
      metaLabel: string
      testId: string
      enabled: boolean
      reference: string
      searchAliases: string[]
      conversation: Conversation
    }

export type ComposerSkillMentionCandidate = Extract<ComposerMentionCandidate, { kind: 'skill' }>
export type ComposerAppMentionCandidate = Extract<ComposerMentionCandidate, { kind: 'app' }>
export type ComposerCloudMentionCandidate<Project = unknown> = Extract<
  ComposerMentionCandidate<Project>,
  { kind: 'cloud' }
>
export type ComposerCloudMentionSource<Project = unknown> = ReturnType<
  typeof createComposerCloudMentionSource<Project>
>

/** One scope owns the independent lists for a project. Build them only on first search. */
export function createComposerCloudMentionSource<Project = unknown>(
  scope: string,
  prepare: () => {
    project?: ComposerCloudMentionCandidate<Project>
    lists: (() => Promise<ComposerCloudMentionCandidate<Project>[]>)[]
  }
) {
  type Candidate = ComposerCloudMentionCandidate<Project>
  const createList = (read: () => Promise<Candidate[]>, index: number) => {
    // The list APIs cannot cancel a read when the menu closes. Reuse it on reopen.
    let pending: Promise<Candidate[]> | undefined
    return createAsyncResource(`${scope}:${index}`, () => {
      pending ??= read().finally(() => {
        pending = undefined
      })
      return pending
    })
  }
  let sources: ReturnType<typeof createList>[] | undefined
  let project: Candidate[] = []
  const empty: Candidate[] = []
  let snapshot = { groups: [] as Candidate[][], loading: true, failed: false }
  let previous: (Candidate[] | undefined)[] = []
  const getSnapshot = () => {
    if (!sources) return snapshot
    const loading = sources.some(
      source => !source.getSnapshot().settled || source.getSnapshot().status === 'loading'
    )
    const failed = sources.some(source => source.getSnapshot().status === 'error')
    let groups = snapshot.groups
    if (sources.some((source, i) => previous[i] !== source.getSnapshot().data)) {
      previous = sources.map(source => source.getSnapshot().data)
      groups = [project, ...previous.map(items => items ?? empty)]
    }
    if (snapshot.loading !== loading || snapshot.failed !== failed || snapshot.groups !== groups)
      snapshot = { groups, loading, failed }
    return snapshot
  }
  return {
    scope,
    getSnapshot,
    subscribe(listener: () => void) {
      if (!sources) {
        const initial = prepare()
        if (initial.project) project = [initial.project]
        sources = initial.lists.map(createList)
      }
      const stop = sources.map(source => source.subscribe(listener))
      return () => stop.forEach(unsubscribe => unsubscribe())
    },
    retryFailed() {
      for (const source of sources ?? [])
        if (source.getSnapshot().status === 'error') void source.reload()
    },
  }
}

export type ComposerConversationMentionCandidate<Conversation = unknown> = Extract<
  ComposerMentionCandidate<unknown, Conversation>,
  { kind: 'conversation' }
>

export function matchesMentionQuery(candidate: ComposerMentionCandidate, query: string): boolean {
  const normalizedQuery = query.trim().toLowerCase()
  if (!normalizedQuery) return true
  const description = candidate.description || ''
  return (
    candidate.title.toLowerCase().includes(normalizedQuery) ||
    description.toLowerCase().includes(normalizedQuery) ||
    candidate.searchAliases.some(alias => alias.toLowerCase().includes(normalizedQuery))
  )
}

export function displaySkillName(skill: LocalDeviceSkill): string {
  return displaySkillNameFromName(skill.name)
}

export function displayAppName(app: LocalDeviceApp): string {
  return app.name || app.id
}

export function displaySkillSource(skill: LocalDeviceSkill, t: CollaborationTranslate): string {
  if (skill.source_label) return skill.source_label

  switch (skill.scope) {
    case 'user':
    case 'repo':
      return t('workbench.skill_scope_personal', 'Personal')
    case 'workspace':
      return t('workbench.skill_scope_workspace', 'Workspace')
    case 'system':
    case 'admin':
      return t('workbench.skill_scope_system', 'System')
    default:
      break
  }

  if (skill.source === 'codex' || skill.source === 'codex-plugin') {
    return t('workbench.skill_scope_personal', 'Personal')
  }
  return skill.source
}

export function slashSkillTestId(name: string): string {
  return `skill-${localSkillTestId(name)}`
}

export function slashAppTestId(id: string): string {
  return `app-${localSkillTestId(id)}`
}

export {
  appReference,
  dedupeLocalSkills,
  skillReference,
} from '@wegent/chat-core/runtime-composer-references'
