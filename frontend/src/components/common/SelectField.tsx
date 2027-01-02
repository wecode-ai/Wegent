// SPDX-FileCopyrightText: 2027 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import type { ComponentProps } from 'react'
import { Select, SelectContent, SelectTrigger, SelectValue } from '@/components/ui/select'

type SelectFieldProps = ComponentProps<typeof Select> &
  Pick<
    ComponentProps<typeof SelectTrigger>,
    'id' | 'className' | 'aria-label' | 'aria-labelledby'
  > &
  Pick<ComponentProps<typeof SelectValue>, 'placeholder'> & {
    'data-testid'?: string
  }

// The trigger owns the field's label, styling and test identity. Options remain
// children so groups, separators and rich item content keep their native semantics.
export function SelectField({
  children,
  id,
  className,
  placeholder,
  'aria-label': label,
  'aria-labelledby': labelledBy,
  'data-testid': testId,
  ...select
}: SelectFieldProps) {
  return (
    <Select {...select}>
      <SelectTrigger
        id={id}
        className={className}
        aria-label={label}
        aria-labelledby={labelledBy}
        data-testid={testId}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  )
}
