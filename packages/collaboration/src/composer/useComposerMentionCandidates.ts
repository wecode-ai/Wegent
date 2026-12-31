import { useMemo, useSyncExternalStore } from 'react'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { CollaborationTranslate } from '../i18n'
import type { LocalDeviceApp, LocalDeviceSkill } from '@wegent/chat-core/runtime-composer-catalog'
import {
  composerAppNeedsAuthorization,
  isComposerAppSelectable,
} from '@wegent/chat-core/composer-plugin-metadata'
import {
  appReference,
  dedupeLocalSkills,
  displayAppName,
  displaySkillName,
  displaySkillSource,
  matchesMentionQuery,
  skillReference,
  type ComposerAppMentionCandidate,
  type ComposerCloudMentionCandidate,
  type ComposerCloudMentionSource,
  type ComposerConversationMentionCandidate,
  type ComposerSkillMentionCandidate,
} from './composerMentionCandidates'
import { localSkillTestId } from './composerMentions'

const EMPTY_CANDIDATES: never[] = []
const idleCloud = () => null

export function useComposerMentionCandidates<Project = unknown, Conversation = unknown>(
  apps: LocalDeviceApp[],
  skills: LocalDeviceSkill[],
  query: string,
  cloudSource: ComposerCloudMentionSource<Project> | undefined,
  conversationCandidates: ComposerConversationMentionCandidate<Conversation>[] = EMPTY_CANDIDATES,
  t: CollaborationTranslate,
  createAppComparator?: () => (left: LocalDeviceApp, right: LocalDeviceApp) => number
) {
  const cloud = query.trim() ? cloudSource : undefined
  const snapshot = useSyncExternalStore(
    cloud?.subscribe ?? subscribeIdleResource,
    cloud?.getSnapshot ?? idleCloud,
    idleCloud
  )
  const groups = snapshot?.groups ?? EMPTY_CANDIDATES
  const appCandidates = useMemo<ComposerAppMentionCandidate[]>(() => {
    const orderedApps = [...apps].sort(
      createAppComparator?.() ?? ((left, right) => displayAppName(left).localeCompare(displayAppName(right)))
    )
    return orderedApps.map(app => {
      const pluginNames = app.pluginDisplayNames ?? []
      return {
        kind: 'app',
        key: `app:${app.id}`,
        title: displayAppName(app),
        description: app.description ?? undefined,
        metaLabel: composerAppNeedsAuthorization(app)
          ? t('workbench.composer_plugin_authorization_required', 'Authorization required')
          : (pluginNames[0] ?? t('workbench.skill_scope_personal', 'Personal')),
        testId: localSkillTestId(app.id),
        enabled: isComposerAppSelectable(app),
        statusLabel: composerAppNeedsAuthorization(app)
          ? t('workbench.composer_plugin_authorization_required', 'Authorization required')
          : undefined,
        reference: appReference(app),
        searchAliases: [app.id, app.name, app.description ?? '', ...pluginNames],
        app,
      }
    })
  }, [apps, t, createAppComparator])
  const skillCandidates = useMemo<ComposerSkillMentionCandidate[]>(
    () =>
      dedupeLocalSkills(skills).map(skill => {
        const description = skill.short_description || skill.description || undefined
        return {
          kind: 'skill',
          key: `skill:${skill.path}`,
          title: displaySkillName(skill),
          description,
          metaLabel: displaySkillSource(skill, t),
          testId: localSkillTestId(skill.name),
          enabled: true,
          reference: skillReference(skill),
          searchAliases: [skill.name, skill.plugin_name ?? '', description ?? ''],
          skill,
        }
      }),
    [skills, t]
  )
  const conversations = useMemo(
    () =>
      query.trim()
        ? conversationCandidates.filter(candidate => matchesMentionQuery(candidate, query))
        : conversationCandidates.slice(0, 5),
    [conversationCandidates, query]
  )
  const catalog = useMemo(
    () =>
      [...skillCandidates, ...appCandidates].filter(candidate =>
        matchesMentionQuery(candidate, query)
      ),
    [appCandidates, skillCandidates, query]
  )
  // A late list should not rescan every already displayed file or Issue.
  const filterGroup = useMemo(() => {
    type Group = ComposerCloudMentionCandidate<Project>[]
    const matches = new WeakMap<Group, { kind: 'candidate'; candidate: Group[number] }[]>()
    return (group: Group) => {
      const cached = matches.get(group)
      if (cached) return cached
      const result = group
        .filter(candidate => matchesMentionQuery(candidate, query))
        .map(candidate => ({ kind: 'candidate' as const, candidate }))
      matches.set(group, result)
      return result
    }
  }, [query])
  const cloudRows = useMemo(() => groups.map(filterGroup), [groups, filterGroup])

  return {
    appCandidates,
    skillCandidates,
    conversations,
    cloudRows,
    filteredSkillCandidates: catalog,
    cloudLoading: snapshot?.loading ?? false,
    cloudFailed: snapshot?.failed ?? false,
  }
}
