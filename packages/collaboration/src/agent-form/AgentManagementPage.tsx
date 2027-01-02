// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgentAvatar } from './AgentAvatar'
import { CollaborationSectionHeader } from '../platform/CollaborationSectionHeader'
import { ArrowLeft, Bot, ChevronRight, LoaderCircle } from 'lucide-react'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import { useFocusRequest } from '../dom-events'
import { createContext, type ReactNode, useRef, useState } from 'react'
import { DialogForm } from '../controls/DialogForm'
import { TabsList, TabsPanel, TabsRoot, TabsTab } from '../controls/Tabs'
import { Button } from '../markdown/Button'
import type { AgentFormTestIds } from './AgentFormDialog'
import { agentEditorMessages } from './agentEditorMessages'
import styles from './AgentManagementPage.module.css'

const messages = {
  'zh-CN': {
    back: '返回智能体',
    basics: '基本资料',
    team: '协作成员',
    access: '权限与共享',
    projects: '项目与版本',
    unnamed: '未命名智能体',
    draft: '草稿',
    maintainers: '维护者',
    dirty: '未保存',
    locationHint: '切换保存位置会清除已选的组资源，保留个人资源。',
    maintainerHint: '查看维护者与权限',
    delegate: '委托一次',
  },
  en: {
    back: 'Back to agents',
    basics: 'Basic profile',
    team: 'Assistants',
    access: 'Access and sharing',
    projects: 'Projects and versions',
    unnamed: 'Untitled agent',
    draft: 'Draft',
    maintainers: 'Maintainers',
    dirty: 'Unsaved',
    locationHint:
      'Changing the save location clears selected group resources and keeps personal resources.',
    maintainerHint: 'View maintainers and permissions',
    delegate: 'Delegate once',
  },
}
export type StudioTab = 'basics' | 'team' | 'access' | 'projects'
export interface AgentStudio {
  locale: keyof typeof messages
  tab: StudioTab
  select(tab: StudioTab): void
  creating: boolean
  ownerType?: string
  maintainer: string
  projectName?: string
  backLabel?: string
  parentTitle?: string
  subtitle?: ReactNode
  dirtyAccess: boolean
  team?(name: string, save?: () => void): ReactNode
  access?(busy: boolean, namespace?: string): ReactNode
  onNamespaceChange?(): void
  instance?: ReactNode
  projects?: ReactNode
  delegate?(): void
  savingAccess: boolean
}
export const AgentStudioContext = createContext<AgentStudio | null>(null)

function StudioPanel({
  active,
  heading,
  children,
  value,
}: {
  active: boolean
  heading: ReactNode
  children: ReactNode
  value: StudioTab
}) {
  const [visited, setVisited] = useState(active || value === 'basics')
  if (active && !visited) setVisited(true)
  return (
    <TabsPanel
      value={value}
      keepMounted
      className={styles.editorScroll}
      data-agent-editor-scroll={value}
    >
      <div className={styles.editorBody}>
        {active && heading}
        {visited && children}
      </div>
    </TabsPanel>
  )
}

export function AgentPageHeader({
  back,
  parentTitle,
  actions,
  title,
  busy,
  testId,
  onBack,
}: {
  back: string
  parentTitle: string
  actions?: ReactNode
  title: string
  busy: boolean
  testId: string
  onBack(): void
}) {
  return (
    <CollaborationSectionHeader
      icon={Bot}
      actions={actions}
      title={title}
      parent={{
        label: parentTitle,
        backLabel: back,
        icon: Bot,
        testId,
        onBack,
        disabled: busy,
      }}
    />
  )
}

export function AgentManagementPage({
  namespace,
  studio,
  name,
  title,
  busy,
  loading,
  feedback,
  saveDisabled,
  onClose,
  onSave,
  testIds,
  saveLabel,
  savingLabel,
  identity,
  owner,
  category,
  about,
  instructions,
  headerAction,
  beforeFields,
  controls,
}: {
  namespace?: string
  studio: AgentStudio
  name: string
  title: string
  busy: boolean
  loading: boolean
  feedback: ReactNode
  saveDisabled: boolean
  onClose(): void
  onSave(): void
  testIds: AgentFormTestIds
  saveLabel: string
  savingLabel: string
  identity: ReactNode
  owner: ReactNode
  category: ReactNode
  about: ReactNode
  headerAction?: ReactNode
  beforeFields?: ReactNode
  instructions: ReactNode
  controls: ReactNode
}) {
  const page = useRef<HTMLElement>(null)
  useFocusRequest(page, undefined, {
    enabled: Boolean(studio.projectName),
    selector: 'header button',
    restoreFocus: true,
    preventScroll: true,
  })
  const copy = messages[studio.locale]
  const { tab, select, creating } = studio
  const tabs: StudioTab[] = ['basics']
  if (studio.team) tabs.push('team')
  if (studio.access) tabs.push('access')
  if (studio.projects) tabs.push('projects')
  const save = () => {
    if (busy || loading || studio.savingAccess) return
    if (saveDisabled) return select('basics')
    onSave()
  }
  const subtitle =
    studio.subtitle ??
    (creating
      ? studio.projectName
        ? studio.locale === 'zh-CN'
          ? `创建后加入「${studio.projectName}」`
          : `Will join “${studio.projectName}” when created`
        : copy.draft
      : studio.maintainer !== studio.projectName
        ? studio.maintainer
        : '')
  const showSave = creating || tab === 'basics'
  const heading = (
    <>
      {tab !== 'basics' && (
        <div className="flex items-center gap-3">
          <AgentAvatar name={name} ownerType={studio.ownerType} />
          <h1 className="min-w-0 break-words text-heading-sm font-medium">
            {name.trim() || copy.unnamed}
          </h1>
        </div>
      )}
      {(subtitle || studio.dirtyAccess) && (
        <p className="mb-3 text-sm text-text-secondary" role="status">
          {subtitle}
          {studio.dirtyAccess &&
            `${subtitle ? ' · ' : ''}${copy.access}${studio.locale === 'zh-CN' ? '' : ' · '}${copy.dirty}`}
        </p>
      )}
      {feedback}
    </>
  )

  return (
    <AgentStudioContext.Provider value={null}>
      <section
        className={styles.page}
        aria-label={title}
        data-testid={testIds.dialog}
        ref={page}
        data-agent-form="shared"
        onKeyDown={event => {
          if (
            event.key !== 'Escape' ||
            !studio.projectName ||
            busy ||
            studio.savingAccess ||
            event.defaultPrevented ||
            isImeComposingEvent(event) ||
            !event.currentTarget.contains(event.target as Node)
          )
            return
          event.stopPropagation()
          onClose()
        }}
      >
        <AgentPageHeader
          actions={tab === 'basics' ? headerAction : undefined}
          parentTitle={
            studio.parentTitle ??
            studio.projectName ??
            (studio.locale === 'zh-CN' ? '智能体' : 'Agents')
          }
          back={
            studio.backLabel ??
            (studio.projectName
              ? studio.locale === 'zh-CN'
                ? '返回项目成员'
                : 'Back to project members'
              : copy.back)
          }
          title={title}
          busy={busy || studio.savingAccess}
          testId={testIds.close}
          onBack={onClose}
        />
        <TabsRoot
          className={styles.editorTabs}
          value={tab}
          onValueChange={next => {
            if (tabs.includes(next as StudioTab)) select(next as StudioTab)
          }}
        >
          <div className={styles.toolbarRow}>
            <div className={styles.toolbar}>
              <TabsList className={styles.tabs} aria-label={title}>
                {tabs.map(value => (
                  <TabsTab
                    key={value}
                    disabled={busy || studio.savingAccess}
                    type="button"
                    value={value}
                    data-testid={'agent-studio-tab-' + value}
                  >
                    {copy[value]}
                  </TabsTab>
                ))}
              </TabsList>
              <div className={styles.actions}>
                {studio.delegate && !creating && (
                  <Button
                    data-testid="agent-studio-delegate"
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={studio.delegate}
                    disabled={busy || studio.savingAccess}
                  >
                    <ArrowLeft className="rotate-180" aria-hidden />
                    {copy.delegate}
                  </Button>
                )}
                {showSave && (
                  <Button
                    type="button"
                    size="sm"
                    data-testid={testIds.save}
                    disabled={
                      busy || studio.savingAccess || loading || (saveDisabled && tab === 'basics')
                    }
                    onClick={save}
                  >
                    {busy && <LoaderCircle className="animate-spin" aria-hidden />}
                    {busy ? savingLabel : saveLabel}
                  </Button>
                )}
              </div>
            </div>
          </div>
          <StudioPanel heading={heading} value="basics" active={tab === 'basics'}>
            <DialogForm
              onSubmit={event => {
                event.preventDefault()
                if (tab === 'basics') save()
              }}
              className={styles.settings}
              hidden={loading}
            >
              <section className={styles.basics} data-testid={testIds.dialog + '-panel-basic'}>
                {beforeFields}
                {creating && owner && studio.dirtyAccess && (
                  <p className="text-xs text-text-secondary">{copy.locationHint}</p>
                )}
                {owner}
                <div className={styles.identity}>
                  {identity}
                  {category}
                  {studio.access && (
                    <div className={styles.maintainers}>
                      <span>{copy.maintainers}</span>
                      <Button
                        type="button"
                        variant="outline"
                        aria-label={copy.maintainerHint}
                        data-testid="agent-studio-maintainers"
                        disabled={busy || studio.savingAccess}
                        onClick={() => select('access')}
                      >
                        <span className="truncate">{studio.maintainer}</span>
                        <ChevronRight aria-hidden />
                      </Button>
                    </div>
                  )}
                </div>
                {about && <div className={styles.about}>{about}</div>}
                {studio.instance}
                <div className={styles.instructions}>{instructions}</div>
              </section>
              {controls && (
                <aside
                  aria-label={agentEditorMessages[studio.locale].tools}
                  className={styles.capabilities}
                >
                  {controls}
                </aside>
              )}
            </DialogForm>
          </StudioPanel>
          {studio.team && (
            <StudioPanel heading={heading} value="team" active={tab === 'team'}>
              {studio.team(name, creating ? save : undefined)}
            </StudioPanel>
          )}
          {studio.access && (
            <StudioPanel heading={heading} value="access" active={tab === 'access'}>
              {studio.access(busy, namespace)}
            </StudioPanel>
          )}
          {studio.projects && (
            <StudioPanel heading={heading} value="projects" active={tab === 'projects'}>
              {studio.projects}
            </StudioPanel>
          )}
        </TabsRoot>
      </section>
    </AgentStudioContext.Provider>
  )
}
