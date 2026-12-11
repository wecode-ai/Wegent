// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useState, type KeyboardEvent } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
import { cn, type TodoEditorProps } from './issueEditorSupport'

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_SUFFIX_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})/

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(year, month - 1, day)
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day
}

export function extractIsoDate(value: string): string {
  const candidate = value.slice(0, 10)
  return isValidIsoDate(candidate) ? candidate : ''
}

export function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${year}-${twoDigits(monthIndex + 1)}-${twoDigits(day)}`
}

function dateToIso(date: Date): string {
  return formatIsoDate(date.getFullYear(), date.getMonth(), date.getDate())
}

function parseIsoDate(iso: string): Date {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year, month - 1, day)
}

export function addDaysIso(iso: string, delta: number): string {
  const next = parseIsoDate(iso)
  next.setDate(next.getDate() + delta)
  return dateToIso(next)
}

export type SchedulePresetId = 'today' | 'tomorrow' | 'this-week' | 'next-week'

export function computeSchedulePreset(
  preset: SchedulePresetId,
  supportsStart: boolean,
  currentStartIso: string,
  now: Date = new Date()
): { start: string; due: string } {
  const today = dateToIso(now)
  if (preset === 'today') {
    const start = supportsStart && currentStartIso && currentStartIso <= today ? currentStartIso : ''
    return { start, due: today }
  }
  if (preset === 'tomorrow') {
    const tomorrow = addDaysIso(today, 1)
    const start =
      supportsStart && currentStartIso && currentStartIso <= tomorrow ? currentStartIso : ''
    return { start, due: tomorrow }
  }
  const dayOfWeek = now.getDay()
  const mondayOffset = -((dayOfWeek + 6) % 7)
  const thisMonday = addDaysIso(today, mondayOffset)
  if (preset === 'this-week') {
    const thisSunday = addDaysIso(thisMonday, 6)
    return supportsStart ? { start: thisMonday, due: thisSunday } : { start: '', due: thisSunday }
  }
  const nextMonday = addDaysIso(thisMonday, 7)
  const nextSunday = addDaysIso(thisMonday, 13)
  return supportsStart ? { start: nextMonday, due: nextSunday } : { start: '', due: nextSunday }
}

export function applyIsoToInputValue(
  iso: string,
  existingValue: string,
  inputType: 'date' | 'datetime-local'
): string {
  if (!iso) return ''
  if (inputType === 'date') return iso
  const suffix = TIME_SUFFIX_RE.exec(existingValue)?.[1] ?? 'T00:00'
  return `${iso}${suffix}`
}

export interface CalendarCell {
  iso: string
  day: number
  inMonth: boolean
}

export function buildMonthGrid(year: number, monthIndex: number): CalendarCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1)
  const leadingDays = (firstOfMonth.getDay() + 6) % 7
  const cells: CalendarCell[] = []
  for (let index = 0; index < 42; index++) {
    const date = new Date(year, monthIndex, 1 - leadingDays + index)
    cells.push({
      iso: dateToIso(date),
      day: date.getDate(),
      inMonth: date.getMonth() === monthIndex,
    })
  }
  return cells
}

function initialViewMonth(startIso: string, dueIso: string, fallbackIso: string) {
  const anchor = startIso || dueIso || fallbackIso
  const [year, month] = anchor.split('-').map(Number)
  return { year, monthIndex: month - 1 }
}

function DateInputField({
  label,
  clearLabel,
  testId,
  value,
  inputType,
  active,
  onFocus,
  onChange,
}: {
  label: string
  clearLabel: string
  testId: string
  value: string
  inputType: 'date' | 'datetime-local'
  active: boolean
  onFocus: () => void
  onChange: (value: string) => void
}) {
  const [draft, setDraft] = useState<{ synced: string; text: string } | null>(null)
  const displayValue =
    inputType === 'date' && draft && draft.synced === value ? draft.text : value

  function handleChange(next: string) {
    if (inputType !== 'date') {
      onChange(next)
      return
    }
    const trimmed = next.trim()
    setDraft({ synced: value, text: next })
    if (isValidIsoDate(trimmed)) {
      onChange(trimmed)
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (inputType !== 'date') return
    if (event.key === 'Escape') {
      setDraft(null)
      return
    }
    if (event.key === 'Enter') {
      const trimmed = displayValue.trim()
      if (trimmed === '' && value !== '') {
        event.preventDefault()
        setDraft(null)
        onChange('')
      } else if (isValidIsoDate(trimmed) && trimmed !== value) {
        event.preventDefault()
        setDraft(null)
        onChange(trimmed)
      }
    }
  }

  return (
    <label className="grid gap-1 text-xs text-text-muted">
      <span>{label}</span>
      <div className="relative flex items-center">
        <ControlInput
          data-testid={testId}
          density="compact"
          type={inputType === 'date' ? 'text' : 'datetime-local'}
          inputMode={inputType === 'date' ? 'numeric' : undefined}
          placeholder={inputType === 'date' ? 'YYYY-MM-DD' : undefined}
          maxLength={inputType === 'date' ? 10 : undefined}
          value={displayValue}
          onFocus={onFocus}
          onBlur={() => setDraft(null)}
          onKeyDown={handleKeyDown}
          onChange={event => handleChange(event.target.value)}
          className={cn(
            'w-full rounded-lg border border-border bg-background px-2 text-xs tabular-nums text-text-primary outline-none transition-colors focus:border-text-primary/50',
            inputType === 'date' && value && 'pr-7',
            active && 'border-text-primary/50'
          )}
        />
        {inputType === 'date' && value ? (
          <ControlButton
            variant="unstyled"
            type="button"
            showTooltip={false}
            data-testid={`${testId}-field-clear`}
            aria-label={`${clearLabel} ${label}`}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              setDraft(null)
              onChange('')
            }}
            className="absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-muted hover:text-text-primary"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </ControlButton>
        ) : null}
      </div>
    </label>
  )
}

export function ScheduleDateRangePicker({
  startDate,
  dueDate,
  inputType,
  invalid,
  startTestId,
  dueTestId,
  onStartDateChange,
  onDueDateChange,
  onRangeChange,
  translate,
}: {
  startDate: string
  dueDate: string
  inputType: 'date' | 'datetime-local'
  invalid: boolean
  startTestId: string
  dueTestId: string
  onStartDateChange?(value: string): void
  onDueDateChange(value: string): void
  onRangeChange?(start: string, due: string): void
  translate: NonNullable<TodoEditorProps['translate']>
}) {
  const supportsStart = Boolean(onStartDateChange)
  const today = dateToIso(new Date())
  const startIso = extractIsoDate(startDate)
  const dueIso = extractIsoDate(dueDate)
  const [activeField, setActiveField] = useState<'start' | 'due'>(
    supportsStart && !startIso ? 'start' : 'due'
  )
  const [viewMonth, setViewMonth] = useState(() => initialViewMonth(startIso, dueIso, today))

  function syncViewToIso(iso: string) {
    if (!iso) return
    const [year, month] = iso.split('-').map(Number)
    setViewMonth({ year, monthIndex: month - 1 })
  }

  function commitRange(nextStartIso: string, nextDueIso: string) {
    const nextStart = supportsStart
      ? applyIsoToInputValue(nextStartIso, startDate, inputType)
      : ''
    let nextDue = applyIsoToInputValue(nextDueIso, dueDate, inputType)
    if (
      inputType === 'datetime-local' &&
      nextStart &&
      nextDue &&
      nextStartIso === nextDueIso &&
      nextStart > nextDue
    ) {
      nextDue = nextStart
    }
    if (nextStart === startDate && nextDue === dueDate) return
    if (onRangeChange && supportsStart) {
      onRangeChange(nextStart, nextDue)
      return
    }
    if (supportsStart && nextStart !== startDate) onStartDateChange?.(nextStart)
    if (nextDue !== dueDate) onDueDateChange(nextDue)
  }

  function handlePreset(preset: SchedulePresetId) {
    const range = computeSchedulePreset(preset, supportsStart, startIso)
    commitRange(range.start, range.due)
    syncViewToIso(range.due || range.start)
  }

  function handleDayClick(iso: string) {
    syncViewToIso(iso)
    if (!supportsStart) {
      commitRange('', iso)
      return
    }
    if (activeField === 'start') {
      if (dueIso && iso > dueIso) {
        commitRange(iso, '')
      } else {
        commitRange(iso, dueIso)
      }
      setActiveField('due')
      return
    }
    if (startIso && iso < startIso) {
      commitRange(iso, startIso)
    } else {
      commitRange(startIso, iso)
    }
    setActiveField('start')
  }

  function shiftMonth(delta: number) {
    setViewMonth(current => {
      const next = new Date(current.year, current.monthIndex + delta, 1)
      return { year: next.getFullYear(), monthIndex: next.getMonth() }
    })
  }

  const cells = buildMonthGrid(viewMonth.year, viewMonth.monthIndex)
  const weekdays = translate('todo.date_weekdays', '一,二,三,四,五,六,日').split(',')
  const monthLabel = `${viewMonth.year}-${twoDigits(viewMonth.monthIndex + 1)}`
  const presets: Array<{ id: SchedulePresetId; label: string }> = [
    { id: 'today', label: translate('todo.date_preset_today', '今天') },
    { id: 'tomorrow', label: translate('todo.date_preset_tomorrow', '明天') },
    { id: 'this-week', label: translate('todo.date_preset_this_week', '本周') },
    { id: 'next-week', label: translate('todo.date_preset_next_week', '下周') },
  ]
  const hasValue = Boolean(startDate || dueDate)

  return (
    <div className="grid gap-3">
      <div className="grid grid-cols-4 gap-1" role="group" aria-label={translate('todo.schedule_range', '时间范围')}>
        {presets.map(preset => (
          <ControlButton
            key={preset.id}
            variant="unstyled"
            type="button"
            showTooltip={false}
            data-testid={`${startTestId}-preset-${preset.id}`}
            onClick={() => handlePreset(preset.id)}
            className="h-7 rounded-md bg-muted/60 px-1.5 text-xs text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
          >
            {preset.label}
          </ControlButton>
        ))}
      </div>

      <div className={cn('grid gap-2', supportsStart && inputType === 'date' ? 'grid-cols-2' : 'grid-cols-1')}>
        {supportsStart ? (
          <DateInputField
            label={translate('todo.start_date', '开始时间')}
            clearLabel={translate('todo.date_clear', '清除')}
            testId={startTestId}
            value={startDate}
            inputType={inputType}
            active={activeField === 'start'}
            onFocus={() => setActiveField('start')}
            onChange={value => {
              onStartDateChange?.(value)
              syncViewToIso(extractIsoDate(value))
            }}
          />
        ) : null}
        <DateInputField
          label={translate('todo.due_date', '结束时间')}
          clearLabel={translate('todo.date_clear', '清除')}
          testId={dueTestId}
          value={dueDate}
          inputType={inputType}
          active={supportsStart && activeField === 'due'}
          onFocus={() => setActiveField('due')}
          onChange={value => {
            onDueDateChange(value)
            syncViewToIso(extractIsoDate(value))
          }}
        />
      </div>

      <div className="grid gap-1.5">
        <div className="flex items-center justify-between">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`${startTestId}-prev-month`}
            aria-label={translate('todo.date_prev_month', '上个月')}
            onClick={() => shiftMonth(-1)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          </ControlButton>
          <span
            data-testid={`${startTestId}-month-label`}
            className="text-xs font-medium tabular-nums text-text-primary"
          >
            {monthLabel}
          </span>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`${startTestId}-next-month`}
            aria-label={translate('todo.date_next_month', '下个月')}
            onClick={() => shiftMonth(1)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
          >
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </ControlButton>
        </div>

        <div className="max-md:overflow-x-auto">
          <div className="max-md:min-w-[308px]">
            <div className="grid grid-cols-7 text-center text-xs text-text-muted">
              {weekdays.map((day, index) => (
                <span key={`${index}-${day}`} className="py-0.5">
                  {day}
                </span>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-y-0.5">
              {cells.map(cell => {
                const isStart = Boolean(startIso && cell.iso === startIso)
                const isDue = Boolean(dueIso && cell.iso === dueIso)
                const isEndpoint = isStart || isDue
                const inRange = Boolean(
                  startIso && dueIso && cell.iso > startIso && cell.iso < dueIso
                )
                const isToday = cell.iso === today
                return (
                  <ControlButton
                    key={cell.iso}
                    variant="unstyled"
                    type="button"
                    showTooltip={false}
                    data-testid={`${startTestId}-day-${cell.iso}`}
                    aria-label={cell.iso}
                    aria-pressed={isEndpoint}
                    onClick={() => handleDayClick(cell.iso)}
                    className={cn(
                      'inline-flex h-7 w-full items-center justify-center text-xs tabular-nums transition-colors max-md:h-11 max-md:min-w-11',
                      isEndpoint
                        ? 'rounded-md bg-text-primary font-medium text-background'
                        : inRange
                          ? 'bg-muted text-text-primary hover:bg-muted/80'
                          : 'rounded-md hover:bg-muted/70',
                      !isEndpoint && !cell.inMonth && 'text-text-muted/50',
                      !isEndpoint && cell.inMonth && !inRange && 'text-text-primary',
                      !isEndpoint && isToday && 'font-semibold ring-1 ring-inset ring-border-strong'
                    )}
                  >
                    {cell.day}
                  </ControlButton>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {invalid || hasValue ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <span className="min-w-0 truncate text-xs text-destructive">
            {invalid ? translate('todo.schedule_range_invalid', '开始时间不能晚于结束时间') : ''}
          </span>
          {hasValue ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`${startTestId}-clear`}
              onClick={() => {
                commitRange('', '')
                if (supportsStart) setActiveField('start')
              }}
              className="shrink-0 rounded-md px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-muted hover:text-text-primary"
            >
              {translate('todo.date_clear', '清除')}
            </ControlButton>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
