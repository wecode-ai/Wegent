// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState } from 'react'
import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { DialogPanel } from '@/components/common/DialogPanel'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { SelectItem } from '@/components/ui/select'
import { SelectField } from '@/components/common/SelectField'
import { useTranslation } from '@/hooks/useTranslation'

interface MoveDocumentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Name of the document being moved */
  documentName: string
  /** Flat list of folder options */
  folders: Array<{ id: number; name: string; depth: number }>
  /** Current folder ID of the document (0 = root) */
  currentFolderId?: number
  /** Callback when user confirms the move */
  onConfirm: (targetFolderId: number) => Promise<void>
  /** Whether the move operation is in progress */
  isSubmitting?: boolean
  /** Batch mode: adapted for moving multiple documents at once */
  batchMode?: boolean
  /** Number of selected documents (only used in batch mode) */
  selectedCount?: number
}

export function MoveDocumentDialog({
  open,
  onOpenChange,
  documentName,
  folders,
  currentFolderId = 0,
  onConfirm,
  isSubmitting = false,
  batchMode = false,
  selectedCount = 0,
}: MoveDocumentDialogProps) {
  const { t } = useTranslation('knowledge')
  const [targetFolderId, setTargetFolderId] = useState<string>(String(currentFolderId))

  const handleConfirm = async () => {
    await onConfirm(Number(targetFolderId))
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      // Reset to current folder when closing (single mode) or root (batch mode)
      setTargetFolderId(batchMode ? '0' : String(currentFolderId))
    }
    onOpenChange(open)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPanel
        className="sm:max-w-[400px]"
        heading={
          batchMode ? t('document.folder.batchMoveDocument') : t('document.folder.moveDocument')
        }
      >
        <div className="py-4 space-y-4">
          <p className="text-sm text-text-secondary">
            {batchMode
              ? t('document.folder.batchMoveDocumentHint', { count: selectedCount })
              : t('document.folder.moveDocumentHint', { name: documentName })}
          </p>

          <div className="space-y-1.5">
            <Label className="text-sm font-medium">{t('document.folder.selectFolder')}</Label>
            <SelectField
              value={targetFolderId}
              onValueChange={setTargetFolderId}
              className="h-11 min-w-[44px]"
              data-testid={batchMode ? 'batch-move-folder-select' : undefined}
            >
              <SelectItem value="0">
                {t('document.folder.rootLevel')}
                {!batchMode && currentFolderId === 0 ? ` (${t('document.folder.current')})` : ''}
              </SelectItem>
              {folders.map(folder => (
                <SelectItem key={folder.id} value={String(folder.id)}>
                  {'\u00A0'.repeat(folder.depth * 2)}
                  {folder.name}
                  {!batchMode && folder.id === currentFolderId
                    ? ` (${t('document.folder.current')})`
                    : ''}
                </SelectItem>
              ))}
            </SelectField>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={handleConfirm}
            disabled={isSubmitting || (!batchMode && Number(targetFolderId) === currentFolderId)}
            data-testid={batchMode ? 'batch-move-confirm-button' : undefined}
          >
            {t('common:actions.move')}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  )
}
