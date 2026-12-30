import { useMemo, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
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
  type ComposerCloudMentionSource,
  type ComposerConversationMentionCandidate,
  type ComposerSkillMentionCandidate,
} from './composerMentionCandidates'
import { localSkillTestId } from './composerMentions'

const EMPTY_CANDIDATES: never[] = []

export function useComposerMentionCandidates<Project = unknown, Conversation = unknown>(
  apps: LocalDeviceApp[],
  skills: LocalDeviceSkill[],
  query: string,
  cloudSource: ComposerCloudMentionSource<Project> | undefined,
  conversationCandidates: ComposerConversationMentionCandidate<Conversation>[] = EMPTY_CANDIDATES,
  t: CollaborationTranslate,
  compareApps?: (left: LocalDeviceApp, right: LocalDeviceApp) => number
) {
  const cloud = useSyncExternalStore(
    cloudSource?.subscribe ?? subscribeIdleResource,
    cloudSource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  // The root menu omits project references until the user starts a query.
  const searching = Boolean(query.trim())
  const cloudCandidates = searching ? cloud.data ?? EMPTY_CANDIDATES : EMPTY_CANDIDATES
  const cloudLoading =
    Boolean(cloudSource) && searching && (cloud.status === 'idle' || cloud.status === 'loading')
  const appCandidates = useMemo<ComposerAppMentionCandidate[]>(() => {
    const orderedApps = [...apps].sort(
      compareApps ?? ((left, right) => displayAppName(left).localeCompare(displayAppName(right)))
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
  }, [apps, t, compareApps])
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
  const visibleConversationCandidates = useMemo(() => {
    const filtered = conversationCandidates.filter(candidate =>
      matchesMentionQuery(candidate, query)
    )
    return query.trim() ? filtered : filtered.slice(0, 5)
  }, [conversationCandidates, query])
  const mentionCandidates = useMemo(
    () => [
      ...visibleConversationCandidates,
      ...cloudCandidates,
      ...skillCandidates,
      ...appCandidates,
    ],
    [appCandidates, cloudCandidates, skillCandidates, visibleConversationCandidates]
  )
  const filteredMentionCandidates = useMemo(
    () => mentionCandidates.filter(candidate => matchesMentionQuery(candidate, query)),
    [mentionCandidates, query]
  )

  return {
    cloudLoading,
    appCandidates,
    skillCandidates,
    mentionCandidates,
    filteredMentionCandidates,
  }
}
