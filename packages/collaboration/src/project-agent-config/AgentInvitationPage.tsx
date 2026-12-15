// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from 'react'
import { Bot, Folder } from 'lucide-react'
import { isImeComposingEvent } from '@wegent/chat-core/ime'
import { AgentPageHeader } from '../agent-form/AgentManagementPage'
import styles from '../agent-form/AgentManagementPage.module.css'
import type { CollaborationTranslate } from '../i18n'

export function AgentInvitationPage({
  agentName,
  external,
  projectName,
  translate: t,
  busy,
  onClose,
  children,
}: {
  agentName?: string
  external?: boolean
  projectName?: string
  translate: CollaborationTranslate
  busy: boolean
  onClose(): void
  children: ReactNode
}) {
  const pickProject = agentName !== undefined
  const title = external
    ? t('todo.connect_external_agent', '接入外部智能体')
    : pickProject
      ? t('todo.invite_to_project', '邀请到项目')
      : t('todo.invite_project_agent', '邀请智能体')
  const Icon = pickProject ? Bot : Folder
  return (
    <section
      className={styles.page}
      data-testid={pickProject ? 'agent-invite-dialog' : 'project-agent-dialog'}
      aria-label={title}
      onKeyDown={event => {
        if (event.key !== 'Escape' || busy || event.defaultPrevented || isImeComposingEvent(event))
          return
        if (
          event.target instanceof HTMLInputElement &&
          event.target.type === 'search' &&
          event.target.value
        )
          return
        event.stopPropagation()
        onClose()
      }}
    >
      <AgentPageHeader
        back={
          pickProject
            ? t('todo.invite_back_agents', '返回智能体')
            : t('todo.invite_back_members', '返回项目成员')
        }
        title={title}
        busy={busy}
        testId={pickProject ? 'agent-invite-close' : 'project-agent-dialog-close'}
        onBack={onClose}
      />
      <div className={styles.invitation}>
        <div className="mx-5 mb-5 flex items-center gap-3">
          <span className={styles.avatar}>
            <Icon aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-sm text-text-secondary">
              {pickProject ? t('todo.target_agent', '智能体') : t('todo.project_name', '项目名称')}
            </p>
            <h1 className="truncate text-lg font-semibold" title={agentName ?? projectName}>
              {agentName ?? projectName}
            </h1>
          </div>
        </div>
        {children}
      </div>
    </section>
  )
}
