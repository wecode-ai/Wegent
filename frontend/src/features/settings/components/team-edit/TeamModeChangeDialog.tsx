// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogFooter } from '@/components/ui/dialog'
import { DialogPanel } from '@/components/common/DialogPanel'
import { useTranslation } from '@/hooks/useTranslation'

interface TeamModeChangeDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
  onCancel: () => void
}

export default function TeamModeChangeDialog({
  open,
  onOpenChange,
  onConfirm,
  onCancel,
}: TeamModeChangeDialogProps) {
  const { t } = useTranslation()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel
        heading={t('common:team.mode_change_confirm_title')}
        description={t('common:team.mode_change_confirm_message')}
      >
        <DialogFooter>
          <Button variant="secondary" onClick={onCancel}>
            {t('common:common.cancel')}
          </Button>
          <Button variant="default" className="bg-primary hover:bg-primary/90" onClick={onConfirm}>
            {t('common:common.confirm')}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  )
}
