// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { DialogPanel } from '@/components/common/DialogPanel'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'

interface DeleteFolderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  folderName: string
  onConfirm: () => void
  loading?: boolean
}

export function DeleteFolderDialog({
  open,
  onOpenChange,
  folderName,
  onConfirm,
  loading = false,
}: DeleteFolderDialogProps) {
  const { t } = useTranslation('knowledge')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel
        heading={t('document.folder.deleteTitle')}
        description={t('document.folder.deleteConfirm', { name: folderName })}
      >
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
            {t('common:actions.cancel')}
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={loading}>
            {t('common:actions.delete')}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  )
}
