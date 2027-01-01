// SPDX-FileCopyrightText: 2027 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import type { ComponentProps, ReactNode } from 'react'
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type DialogPanelProps = ComponentProps<typeof DialogContent> & {
  heading: ReactNode
  description?: ReactNode
  headingClassName?: string
  headerClassName?: string
  descriptionClassName?: string
}

export function DialogPanel({
  heading,
  description,
  headingClassName,
  headerClassName,
  descriptionClassName,
  children,
  ...content
}: DialogPanelProps) {
  return (
    <DialogContent {...content}>
      <DialogHeader className={headerClassName}>
        <DialogTitle className={headingClassName}>{heading}</DialogTitle>
        {description !== undefined && (
          <DialogDescription className={descriptionClassName}>{description}</DialogDescription>
        )}
      </DialogHeader>
      {children}
    </DialogContent>
  )
}
