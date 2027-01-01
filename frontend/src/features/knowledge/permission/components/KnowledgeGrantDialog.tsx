// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode, RefObject } from 'react'
import { Dialog, DialogDescription } from '@/components/ui/dialog'
import { DialogPanel } from '@/components/common/DialogPanel'
import { useTranslation } from '@/hooks/useTranslation'

/** Shared dialog shell for the existing public and internal grant forms. */
export function KnowledgeGrantDialog({
  onClose,
  trigger,
  children,
}: {
  onClose: () => void
  trigger: RefObject<HTMLButtonElement | null>
  children: ReactNode
}) {
  const { t } = useTranslation('knowledge')
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogPanel
        className="flex max-h-[90dvh] w-[calc(100%_-_1rem)] min-w-0 max-w-xl flex-col overflow-hidden max-md:p-4"
        onCloseAutoFocus={event => {
          event.preventDefault()
          trigger.current?.focus()
        }}
        closeButtonProps={{
          className: 'flex min-h-11 min-w-11 items-center justify-center',
          'data-testid': 'close-add-collaborator',
        }}
        heading={t('document.permission.addCollaborator')}
        headerClassName="shrink-0 pr-10 text-left"
      >
        <DialogDescription className="shrink-0">
          {t('document.creation.selectTargets')}
        </DialogDescription>
        {children}
      </DialogPanel>
    </Dialog>
  )
}
