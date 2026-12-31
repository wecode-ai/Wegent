// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from 'react'

type Props = { children: ReactNode }

export const AlertDialog = ({ children }: Props) => <div>{children}</div>
export const AlertDialogAction = ({ children }: Props) => <button>{children}</button>
export const AlertDialogCancel = ({ children }: Props) => <button>{children}</button>
export const AlertDialogContent = ({ children }: Props) => <div>{children}</div>
export const AlertDialogDescription = ({ children }: Props) => <div>{children}</div>
export const AlertDialogFooter = ({ children }: Props) => <div>{children}</div>
export const AlertDialogHeader = ({ children }: Props) => <div>{children}</div>
export const AlertDialogTitle = ({ children }: Props) => <div>{children}</div>
