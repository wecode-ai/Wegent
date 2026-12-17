// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, type ReactNode } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import type {
  CollaborationIssue,
  CollaborationLocale,
  CollaborationProject,
  CollaborationView,
  SharedWorkspaceApi,
} from '@wegent/collaboration'
import {
  BrowserPersonalHomeIssue,
  workbenchNativeViews,
  createPersonalIssueTranslator,
} from '@wegent/collaboration/platform'
import {
  createWorkbenchClient,
  notifyWorkbenchIssue,
  ProjectWorkbenchHost,
  WorkbenchMemberPicker,
  useWorkbenchActions,
  ProjectWorkbenchSettings,
} from '@wegent/collaboration/project-workbench'
import { webWorkbenchRequest } from './webWorkbenchRequest'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useTranslation } from '@/hooks/useTranslation'
import { parseWorkbenchLocation, workbenchPath } from './routes'

const unsupportedCapabilities = ['ui.openAssistant'] as const

export function useWebWorkbenchClient(projectId: string | null, accountScope: string) {
  return useMemo(
    () => (projectId ? createWorkbenchClient(projectId, webWorkbenchRequest(accountScope)) : null),
    [accountScope, projectId]
  )
}

interface WorkbenchProps {
  api: SharedWorkspaceApi
  project: CollaborationProject
  client: ReturnType<typeof createWorkbenchClient>
  locale: CollaborationLocale
}

export function WebWorkbenchSettings({ client, locale, project, api }: WorkbenchProps) {
  const pathname = usePathname()
  const router = useRouter()
  return (
    <div data-testid="web-project-workbench-manage">
      <ProjectWorkbenchSettings
        client={client}
        locale={locale}
        nativeViews={workbenchNativeViews(project, locale, Boolean(api.milestones))}
        onNativeView={view =>
          router.push(pathname + '?view=' + encodeURIComponent(view), { scroll: false })
        }
        onOpen={installationId =>
          window.history.pushState(null, '', workbenchPath(pathname, { installationId }))
        }
      />
    </div>
  )
}

interface WebProjectWorkbenchProps extends WorkbenchProps {
  currentView: CollaborationView
  theme: string
  children: ReactNode
}

export function WebProjectWorkbench({
  api,
  project,
  client,
  locale,
  theme,
  children,
  currentView,
}: WebProjectWorkbenchProps) {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const location = parseWorkbenchLocation(params)
  const { t } = useTranslation('common')
  const translate = useMemo(() => createPersonalIssueTranslator(locale), [locale])
  const [issueId, setIssueId] = useState<string>()
  const { attach, picker, closePicker, selectMember } = useWorkbenchActions(
    client,
    location.native ? 'native' : location.installationId || 'default'
  )

  async function onHostAction(method: string, input: Record<string, unknown>) {
    if (
      method === 'ui.openIssue' &&
      typeof input.issueId === 'string' &&
      input.issueId.length > 0
    ) {
      setIssueId(input.issueId)
      return null
    }
    if (method === 'ui.selectMember') return selectMember()
    throw new Error('Unsupported host action')
  }

  return (
    <div ref={attach} className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <ProjectWorkbenchHost
        nativeViews={workbenchNativeViews(project, locale, Boolean(api.milestones))}
        currentView={currentView}
        onManage={() =>
          router.push(pathname + '?view=manage&section=workbenches', { scroll: false })
        }
        onNativeView={view => {
          setIssueId(undefined)
          closePicker()
          router.push(pathname + '?view=' + encodeURIComponent(view), { scroll: false })
        }}
        activity={api.activity}
        client={client}
        unsupportedCapabilities={unsupportedCapabilities}
        locale={locale}
        theme={theme}
        location={location}
        onNavigate={(next, replace) => {
          setIssueId(undefined)
          closePicker()
          const path = workbenchPath(pathname, next)
          if (replace) window.history.replaceState(null, '', path)
          else window.history.pushState(null, '', path)
        }}
        onHostAction={onHostAction}
      >
        {children}
      </ProjectWorkbenchHost>
      {picker && (
        <Dialog open onOpenChange={open => !open && closePicker()}>
          <DialogContent closeButtonProps={{ 'data-testid': 'web-workbench-members-close' }}>
            <DialogTitle>{t('projectWorkbench.members')}</DialogTitle>
            <WorkbenchMemberPicker
              members={api.members}
              projectId={picker.projectId}
              locale={locale}
              prefix="web-workbench"
              onSelect={picker.finish}
            />
          </DialogContent>
        </Dialog>
      )}
      {issueId && (
        <Dialog open onOpenChange={open => !open && setIssueId(undefined)}>
          <DialogContent
            className="flex h-[90dvh] w-full max-w-4xl flex-col"
            closeButtonProps={{ 'data-testid': 'web-workbench-issue-close' }}
          >
            <DialogTitle className="sr-only">{t('projectWorkbench.issue')}</DialogTitle>
            <BrowserPersonalHomeIssue
              key={issueId}
              api={api}
              locale={locale}
              translate={translate}
              context={{
                issueId,
                project,
                active: true,
                onUpdated: (issue: CollaborationIssue) =>
                  notifyWorkbenchIssue(client, issue.id, issue.version),
                onClose: () => setIssueId(undefined),
                onOpenIssue: related =>
                  router.push(
                    `/collaboration/${encodeURIComponent(related.cloud_project_id)}/issues/${encodeURIComponent(related.id)}`
                  ),
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
