// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState, type ReactNode } from 'react'
import {
  Download,
  Link2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  deleteSkill,
  downloadSkill,
  fetchSkillReferences,
  getSkill,
  parseSkillReferenceError,
  removeSkillReferences,
  removeSingleSkillReference,
  type ReferencedGhost,
} from '@/apis/skills'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown'
import { SkillReferenceConflictDialog } from '@/features/settings/components/skills/SkillReferenceConflictDialog'
import SkillUploadModal from '@/features/settings/components/skills/SkillUploadModal'
import { useTranslation } from '@/hooks/useTranslation'
import { getSessionTokenSnapshot } from '@/apis/user'
import { getApiBaseUrl } from '@/lib/runtime-config'
import type { Skill } from '@/types/api'
import type { Group } from '@/types/group'
import type { ResourceLibraryInstall } from '../types'
import { SkillShareScopeDialog } from './SkillShareScopeDialog'

interface SharedSkillCardActionsProps {
  install: ResourceLibraryInstall
  name: string
  groups: Group[]
  gitUpdating: boolean
  onUpdateFromGit: (skillId: number, update?: () => Promise<unknown>) => Promise<boolean>
  isActiveAccount: () => boolean
  onConfigure?: () => Promise<void>
  onChanged: (skillId?: number) => void
  children: ReactNode
}

type OpenDialog =
  | { type: 'edit'; skill: Skill }
  | { type: 'share' | 'delete' }
  | { type: 'view' | 'delete_conflict'; references: ReferencedGhost[] }

export function SharedSkillCardActions({
  install,
  name,
  groups,
  gitUpdating,
  onUpdateFromGit,
  isActiveAccount,
  onConfigure,
  onChanged,
  children,
}: SharedSkillCardActionsProps) {
  const { t } = useTranslation('common')
  const { t: tLibrary } = useTranslation('resource-library')
  const { t: tSettings } = useTranslation('settings')
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const actionBusy = busy || gitUpdating
  const id = install.installed_reference.skill_id
  const actions = install.skill_actions
  const canManage = actions?.can_edit
  const skillName = install.installed_reference.name || name

  const run = async (errorKey: string, action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      if (isActiveAccount()) {
        toast.error(error instanceof Error ? error.message : t(errorKey))
      }
    } finally {
      setBusy(false)
    }
  }

  if (typeof id !== 'number') return <>{children}</>

  const edit = () =>
    run('skills.loading_failed', async () => {
      setDialog({ type: 'edit', skill: await getSkill(id, { forEdit: true }) })
    })
  const update = () =>
    run('skills.failed_update_from_git', async () => {
      if (!(await onUpdateFromGit(id))) return
      onChanged(id)
      toast.success(t('skills.success_update_from_git', { skillName }))
    })
  const download = () =>
    run('skills.download_failed', async () => {
      await downloadSkill(id, skillName, install.installed_reference.namespace)
      if (isActiveAccount()) toast.success(t('skills.download_success'))
    })
  const views = () =>
    run('skills.references_fetch_failed', async () => {
      const { referenced_ghosts: references } = await fetchSkillReferences(id)
      if (references.length) {
        setDialog({ type: 'view', references })
      } else if (isActiveAccount()) {
        toast.info(t('skills.no_references_found', { skillName }))
      }
    })
  const remove = () =>
    run('skills.delete_failed', async () => {
      try {
        await deleteSkill(id)
        if (isActiveAccount()) toast.success(t('skills.delete_success'))
        onChanged(id)
        setDialog(null)
      } catch (error) {
        const conflict = parseSkillReferenceError(error instanceof Error ? error.message : '')
        setDialog(
          conflict ? { type: 'delete_conflict', references: conflict.referenced_ghosts } : null
        )
        if (!conflict) throw error
      }
    })

  return (
    <>
      {canManage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-11 min-w-0 flex-1 gap-1.5 text-xs md:h-8"
          disabled={actionBusy}
          onClick={edit}
          aria-label={`${tLibrary('actions.edit')} ${name}`}
          data-testid={`edit-shared-skill-${install.id}-button`}
        >
          <Pencil className="h-4 w-4" aria-hidden />
          {tLibrary('actions.edit')}
        </Button>
      )}
      {children}
      {Boolean(canManage || actions?.can_download || onConfigure) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-11 w-11 shrink-0 md:h-8 md:w-8"
              aria-label={t('teams.more_actions')}
              data-testid={`skill-card-more-button-${id}`}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {actions?.can_edit_share_scope && (
              <DropdownMenuItem
                disabled={actionBusy}
                onSelect={() => window.setTimeout(() => setDialog({ type: 'share' }), 0)}
                data-testid={`edit-skill-share-scope-button-${id}`}
              >
                <SlidersHorizontal className="mr-2 h-4 w-4" />
                {tLibrary('publication.edit_share_scope')}
              </DropdownMenuItem>
            )}
            {onConfigure && (
              <>
                {actions?.can_edit_share_scope && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  disabled={actionBusy}
                  onSelect={() => run('skills.loading_failed', onConfigure)}
                  data-testid={`configure-personal-skill-${id}`}
                >
                  <Settings2 className="mr-2 h-4 w-4" />
                  {tSettings('skills.autoSettings.configure')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            {actions?.can_update_from_git && (
              <DropdownMenuItem
                disabled={actionBusy}
                onSelect={update}
                data-testid={`update-skill-from-git-button-${id}`}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('skills.update_from_git')}
              </DropdownMenuItem>
            )}
            {actions?.can_download && (
              <DropdownMenuItem
                disabled={actionBusy}
                onSelect={download}
                data-testid={`download-skill-button-${id}`}
              >
                <Download className="mr-2 h-4 w-4" />
                {t('actions.download')}
              </DropdownMenuItem>
            )}
            {canManage && (
              <>
                <DropdownMenuItem
                  disabled={actionBusy}
                  onSelect={views}
                  data-testid={`view-skill-references-button-${id}`}
                >
                  <Link2 className="mr-2 h-4 w-4" />
                  {t('skills.view_references')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  danger
                  disabled={actionBusy}
                  onSelect={() => setDialog({ type: 'delete' })}
                  data-testid={`delete-skill-button-${id}`}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {t('actions.delete')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {dialog?.type === 'edit' && (
        <SkillUploadModal
          open
          skill={dialog.skill}
          namespace={dialog.skill.metadata.namespace}
          runGitUpdate={update => onUpdateFromGit(id, update)}
          onClose={saved => {
            setDialog(null)
            if (saved) onChanged(id)
          }}
        />
      )}
      {dialog?.type === 'share' && (
        <SkillShareScopeDialog
          skill={{ id }}
          groups={groups}
          open
          onOpenChange={open => {
            if (!open) setDialog(null)
          }}
          onSaved={() => onChanged()}
        />
      )}
      {dialog?.type === 'delete' && (
        <AlertDialog
          open
          onOpenChange={open => {
            if (!open && !busy) setDialog(null)
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('skills.delete_confirm_title')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('skills.delete_confirm_message', { skillName })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t('actions.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                className="bg-red-500"
                disabled={busy}
                onClick={event => {
                  event.preventDefault()
                  void remove()
                }}
              >
                {t(busy ? 'actions.deleting' : 'actions.delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {(dialog?.type === 'view' || dialog?.type === 'delete_conflict') && (
        <SkillReferenceConflictDialog
          open
          onOpenChange={open => {
            if (!open) setDialog(null)
          }}
          skillName={skillName}
          skillId={id}
          referencedGhosts={dialog.references}
          mode={dialog.type}
          isActiveAccount={isActiveAccount}
          onRemoveAllReferences={async () => {
            const token = getSessionTokenSnapshot()
            const backend = getApiBaseUrl()
            await removeSkillReferences(id)
            if (
              !isActiveAccount() ||
              getSessionTokenSnapshot() !== token ||
              getApiBaseUrl() !== backend
            ) {
              return false
            }
            if (dialog.type !== 'delete_conflict') return
            try {
              await deleteSkill(id)
            } catch (error) {
              const latestConflict = parseSkillReferenceError(
                error instanceof Error ? error.message : ''
              )
              setDialog(
                latestConflict
                  ? { type: 'delete_conflict', references: latestConflict.referenced_ghosts }
                  : { type: 'delete' }
              )
              throw error
            }
          }}
          onRemoveSingleReference={async ghostId => {
            await removeSingleSkillReference(id, ghostId)
          }}
          onAfterUpdate={() => onChanged(id)}
        />
      )}
    </>
  )
}
