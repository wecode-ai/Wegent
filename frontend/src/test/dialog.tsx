// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { HTMLAttributes, ReactNode } from 'react'
import { Dialog, DialogFooter, DialogHeader } from '@/components/ui/__mocks__/dialog'

export { Dialog, DialogFooter, DialogHeader }

export const DialogContent = ({ children, ...props }: HTMLAttributes<HTMLDivElement>) => (
  <div role="dialog" {...props}>
    {children}
  </div>
)
export const DialogTitle = ({ children }: { children: ReactNode }) => <h2>{children}</h2>
export const DialogDescription = ({ children }: { children: ReactNode }) => <p>{children}</p>
