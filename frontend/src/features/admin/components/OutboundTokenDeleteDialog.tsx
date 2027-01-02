// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { AlertDialogAction, AlertDialogCancel } from '@/components/ui/alert-dialog'
import { ConfirmationDialog } from '@/components/common/ConfirmationDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { Loader2 } from 'lucide-react'

import { DeleteTarget } from './OutboundTokenAdminTypes'

type OutboundTokenDeleteDialogProps = {
  deleteTarget: DeleteTarget | null
  isDeleting: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

const OutboundTokenDeleteDialog: React.FC<OutboundTokenDeleteDialogProps> = ({
  deleteTarget,
  isDeleting,
  onOpenChange,
  onConfirm,
}) => {
  const { t } = useTranslation('admin')

  return (
    <ConfirmationDialog
      open={!!deleteTarget}
      onOpenChange={onOpenChange}
      title={t('outbound_tokens.common.delete_confirm_title')}
      description={
        deleteTarget?.type === 'issuer'
          ? t('outbound_tokens.issuers.delete_confirm_message', {
              name: deleteTarget.issuer.name,
            })
          : t('outbound_tokens.signing_keys.delete_confirm_message', {
              name: deleteTarget?.key.name,
            })
      }
    >
      <AlertDialogCancel disabled={isDeleting}>{t('common:actions.cancel')}</AlertDialogCancel>
      <AlertDialogAction
        onClick={event => {
          event.preventDefault()
          onConfirm()
        }}
        disabled={isDeleting}
      >
        {isDeleting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
        {t('common:actions.delete')}
      </AlertDialogAction>
    </ConfirmationDialog>
  )
}

export default OutboundTokenDeleteDialog
