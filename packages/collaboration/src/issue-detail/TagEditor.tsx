import { Check, Plus, Tag, X } from 'lucide-react'
import { useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  createComboboxController,
} from '@ui-sdk/react/combobox'
import { controlInput, controlOption, controlPopup } from '../controls/recipes'
import { useCollaborationPortalTheme } from '../theme'
import { Button as ControlButton } from '../markdown/Button'
import { createTagDraft, type TagDraftStore } from './tagDraft'
import { isTagNameTooLong } from '../tagging'
function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}

interface TagEditorProps {
  tags: string[]
  onChange: (tags: string[]) => void
  draftStore?: TagDraftStore
  disabled?: boolean
  compact?: boolean
  propertyChip?: boolean
  placeholder?: string
  removeLabel?: (tag: string) => string
  createLabel?: (tag: string) => string
  limitNoticeLabel?: (count: number, max: number) => string
  lengthErrorLabel: string
  tagLimit?: { max: number; errorLabel: string }
  // Existing project tags offered as combobox candidates.
  suggestions?: string[]
  // Prefix for data-testid values so multiple editors never collide.
  testIdPrefix: string
}

// Inline chip-style tag editor: Enter or comma commits, Backspace on an empty
// input removes the last tag, and existing tags are offered as multi-select checkboxes.
export function TagEditor({
  tags,
  onChange,
  draftStore,
  disabled = false,
  compact = false,
  propertyChip = false,
  placeholder = '添加标签',
  removeLabel = (tag) => `移除标签 ${tag}`,
  createLabel = (tag) => `新建标签：${tag}`,
  limitNoticeLabel = (count, max) => `最多 ${max} 个标签 · 已选 ${count}/${max}`,
  lengthErrorLabel,
  tagLimit,
  suggestions = [],
  testIdPrefix,
}: TagEditorProps) {
  const [ownedDraft] = useState(createTagDraft)
  const source = draftStore ?? ownedDraft
  const draft = useSyncExternalStore(source.subscribeEditor, source.getSnapshot, source.getSnapshot)
  const setDraft = source.set
  const [open, setOpen] = useState(false)
  const [combobox] = useState(() => createComboboxController<string, true>())
  const portalTheme = useCollaborationPortalTheme()
  const inputRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLSpanElement>(null)
  const composingRef = useRef(false)
  const selectedSet = new Set(tags)
  const selectedByLowerCase = new Map(tags.map(tag => [tag.toLowerCase(), tag]))
  const trimmedDraft = draft.trim().replace(/,/g, '')
  const normalizedDraft = trimmedDraft.toLowerCase()
  const tooLong = isTagNameTooLong(draft.replace(/,/g, ''))
  const exceedsLimit = (tag: string) =>
    Boolean(tagLimit && !selectedSet.has(tag) && selectedSet.size >= tagLimit.max)
  const tooMany = Boolean(trimmedDraft) && exceedsLimit(trimmedDraft)
  const errorLabel = tooLong
    ? lengthErrorLabel
    : tooMany
      ? tagLimit?.errorLabel
      : null
  const allKnownTags = Array.from(new Set([...tags, ...suggestions]))
  const candidates = allKnownTags.filter(
    (suggestion) =>
      !isTagNameTooLong(suggestion) &&
      (selectedSet.has(suggestion) || !exceedsLimit(suggestion)) &&
      (!normalizedDraft || suggestion.toLowerCase().includes(normalizedDraft)),
  )
  const canCreateDraft =
    Boolean(trimmedDraft) &&
    !tooLong &&
    !tooMany &&
    !allKnownTags.some((existing) => existing.toLowerCase() === normalizedDraft)
  const showSuggestions =
    open && !errorLabel && (candidates.length > 0 || canCreateDraft)
  const hideOverflow = propertyChip && !disabled
  const hiddenTagCount = hideOverflow ? Math.max(0, tags.length - 2) : 0

  function add(tag: string) {
    if (isTagNameTooLong(tag) || exceedsLimit(tag)) return
    if (!selectedSet.has(tag)) onChange([...tags, tag])
    setDraft('')
  }

  function commit(raw: string) {
    const tag = raw.trim().replace(/,/g, '')
    if (isTagNameTooLong(tag) || (tag && exceedsLimit(tag))) {
      setDraft(tag)
      return
    }
    if (tag) add(tag)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' || event.key === ',') {
      const selectedMatch = selectedByLowerCase.get(normalizedDraft)
      if (event.key === 'Enter' && trimmedDraft && selectedMatch !== undefined) {
        event.preventDefault()
        commit(selectedMatch)
        return
      }
      if (
        event.key === 'Enter' &&
        showSuggestions &&
        combobox.getHighlighted() !== null
      )
        return
      event.preventDefault()
      commit(draft)
      return
    }
    if (event.key === 'Backspace' && !draft && tags.length > 0) {
      onChange(tags.slice(0, -1))
    }
  }

  return (
    <Combobox
      controller={combobox}
      multiple
      value={tags}
      query={draft}
      open={showSuggestions}
      disabled={disabled}
      filter={false}
      autoHighlight
      onValueChange={(next) => {
        const filtered = next.filter(
          (tag) => selectedSet.has(tag) || (!isTagNameTooLong(tag) && !exceedsLimit(tag)),
        )
        if (tagLimit && filtered.length > tagLimit.max) return
        onChange(filtered)
        setDraft('')
      }}
      onQueryChange={(value, details) => {
        if (details.reason !== 'input-change' && details.reason !== 'clear-press') return
        if (value.endsWith(',') && !composingRef.current) commit(value)
        else setDraft(value)
        if (details.reason === 'input-change') setOpen(true)
      }}
      onOpenChange={(next, details) => {
        setOpen(next)
        if (!next && details.reason === 'escape-key') commit(draft)
      }}
    >
      <span
        ref={containerRef}
        data-read-only={propertyChip && disabled ? true : undefined}
        className={cn(
          'task-detail-tag-editor relative flex min-w-0 flex-wrap items-center gap-1.5',
          compact
            ? 'max-w-full rounded-full border border-border bg-background px-3 text-xs hover:bg-muted'
            : 'flex-1 rounded-md'
        )}
        onClick={() => inputRef.current?.focus()}
      >
        {compact ? (
          <Tag aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
        ) : null}
        {tags.map((tag, index) => (
          <span
            key={tag}
            data-testid={`${testIdPrefix}-tag-${tag}`}
            data-tag-edit-item={propertyChip ? (hideOverflow && index >= 2 ? 'overflow' : 'visible') : undefined}
            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-text-secondary"
          >
            <span className="min-w-0 break-words whitespace-normal">{tag}</span>
            {!disabled && (
              <ControlButton
                variant="unstyled"
                type="button"
                aria-label={removeLabel(tag)}
                data-testid={`${testIdPrefix}-tag-remove-${tag}`}
                onClick={() =>
                  onChange(tags.filter((candidate) => candidate !== tag))
                }
                className="tag-editor-remove flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-text-secondary transition hover:bg-hover hover:text-text-primary md:h-6 md:w-6"
              >
                <X className="h-2.5 w-2.5" />
              </ControlButton>
            )}
          </span>
        ))}
        {hiddenTagCount > 0 && (
          <span className="desktop-issue-tag-overflow">+{hiddenTagCount}</span>
        )}
        {propertyChip && disabled && tags.length === 0 && (
          <span className="desktop-issue-property-label">{placeholder}</span>
        )}
        {!disabled && (
          <ComboboxInput
            ref={inputRef}
            data-testid={`${testIdPrefix}-input`}
            aria-label={placeholder}
            aria-invalid={Boolean(errorLabel)}
            aria-describedby={errorLabel ? `${testIdPrefix}-error` : undefined}
            onFocus={() => setOpen(true)}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
            onKeyDown={handleKeyDown}
            onBlur={() => {
              setOpen(false)
              commit(draft)
            }}
            placeholder={placeholder}
            className={
              compact
                ? 'tag-editor-input min-h-11 w-20 min-w-0 rounded-md bg-transparent text-xs text-text-primary outline-none placeholder:text-text-secondary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 md:min-h-8'
                : cn(controlInput, 'tag-editor-input min-w-16 flex-1')
            }
          />
        )}
        {errorLabel && (
          <span
            id={`${testIdPrefix}-error`}
            role="alert"
            className="w-full text-xs text-error"
          >
            {errorLabel}
          </span>
        )}
        {showSuggestions && (
          <ComboboxContent
            {...portalTheme}
            className={cn(portalTheme.className, controlPopup, 'min-w-52')}
            data-testid={`${testIdPrefix}-suggestions`}
          >
            <ComboboxList>
              {candidates.map((candidate) => {
                const selected = selectedSet.has(candidate)
                return (
                  <ComboboxItem
                    key={candidate}
                    value={candidate}
                    data-testid={`${testIdPrefix}-suggestion-${candidate}`}
                    className={controlOption}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
                        selected
                          ? 'border-text-primary bg-text-primary text-background'
                          : 'border-border bg-background'
                      )}
                    >
                      {selected ? <Check className="h-3 w-3" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{candidate}</span>
                  </ComboboxItem>
                )
              })}
            </ComboboxList>
            {canCreateDraft && (
              <div className={candidates.length > 0 ? 'mt-1 border-t border-border/60 pt-1' : undefined}>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`${testIdPrefix}-create`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => commit(trimmedDraft)}
                  className={cn(controlOption, 'text-text-primary')}
                >
                  <Plus aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <span className="min-w-0 flex-1 truncate">{createLabel(trimmedDraft)}</span>
                </ControlButton>
              </div>
            )}
            {tagLimit && (
              <div className="mt-1 border-t border-border/60 px-2.5 py-1.5 text-xs text-text-muted">
                {limitNoticeLabel(tags.length, tagLimit.max)}
              </div>
            )}
          </ComboboxContent>
        )}
      </span>
    </Combobox>
  )
}
