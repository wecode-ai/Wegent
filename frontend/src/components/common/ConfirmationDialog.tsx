// SPDX-FileCopyrightText: 2027 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import type { ComponentProps, ReactNode } from 'react'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

type ConfirmationDialogProps = ComponentProps<typeof AlertDialog> & {
  title: ReactNode
  description: ReactNode
}

// Keep action buttons with their owner so pending and dismissal semantics stay local.
export function ConfirmationDialog({
  title,
  description,
  children,
  ...dialog
}: ConfirmationDialogProps) {
  return (
    <AlertDialog {...dialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>{children}</AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
