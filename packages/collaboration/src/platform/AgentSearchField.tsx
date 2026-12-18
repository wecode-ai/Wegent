// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { isImeComposingEvent } from '@wegent/chat-core/ime'
import { Search, X } from 'lucide-react'
import { useRef } from 'react'
import { IconButton } from '../controls/IconButton'
import { TextField } from '../controls/TextField'
import { useFocusRequest } from '../dom-events'
import styles from './AgentMarket.module.css'

export function AgentSearchField({
  value,
  label,
  clearLabel,
  testId,
  clearTestId,
  onChange,
  onClose,
}: {
  value: string
  label: string
  clearLabel: string
  testId: string
  clearTestId: string
  onChange(value: string): void
  onClose?(): void
}) {
  const input = useRef<HTMLInputElement>(null)
  useFocusRequest(input, testId, { enabled: !!onClose, preventScroll: true })
  const clear = () => {
    onChange('')
    if (onClose) onClose()
    else input.current?.focus()
  }
  return (
    <div className={styles.search}>
      <Search aria-hidden="true" />
      <TextField
        ref={input}
        data-testid={testId}
        placeholder={label}
        aria-label={label}
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape' && !isImeComposingEvent(event) && (value || onClose)) {
            event.preventDefault()
            event.stopPropagation()
            clear()
          }
        }}
      />
      {(value || onClose) && (
        <IconButton
          density="compact"
          type="button"
          aria-label={clearLabel}
          data-testid={clearTestId}
          onClick={clear}
        >
          <X aria-hidden="true" />
        </IconButton>
      )}
    </div>
  )
}
