// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from 'react'

type Props = { children: ReactNode }

export const Dialog = ({ open, children }: Props & { open: boolean }) =>
  open ? <div>{children}</div> : null
export const DialogContent = ({ children }: Props) => <div>{children}</div>
export const DialogDescription = ({ children }: Props) => <div>{children}</div>
export const DialogFooter = ({ children }: Props) => <div>{children}</div>
export const DialogHeader = ({ children }: Props) => <div>{children}</div>
export const DialogTitle = ({ children }: Props) => <div>{children}</div>
