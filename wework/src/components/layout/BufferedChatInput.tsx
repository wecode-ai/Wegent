import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import {
  memo,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  useImperativeHandle,
} from 'react'
import { ChatInput, type ChatInputHandle, type ChatInputProps } from '@/components/chat/ChatInput'
import { PreserveDraftSourceContext } from '@wegent/collaboration/composer'
import {
  focusEditorTarget,
  useDOMEvent,
  useEditorFocusRequest,
} from '@wegent/collaboration/dom-events'
import {
  consumeWorkbenchComposerFocusRequest,
  hasWorkbenchComposerFocusRequest,
  WORKBENCH_COMPOSER_FOCUS_EVENT,
  type WorkbenchComposerFocusDetail,
} from '@/lib/workbenchComposerFocus'
import {
  BUFFERED_COMPOSER_AUTO_FOCUS_GUARD,
  BUFFERED_COMPOSER_FOCUS_GUARD,
  createBufferedComposerModel,
} from './bufferedComposerModel'
import type { Ref } from 'react'
import { useScopedDraft, type ScopedDraftStore } from '@/features/workbench/scopedDraftStore'

interface BufferedChatInputProps extends ChatInputProps {
  // Return { appliedSynchronously: true } when the owner queues the value before returning.
  onChange: (value: string) => unknown
  inputRef?: Ref<ChatInputHandle>
  autoFocus?: boolean
  autoFocusPlacement?: string
  clearOnSubmit?: boolean
  // Increment for every explicit external restore, even when the value is unchanged.
  // Without a new key, values matching pending publications are acknowledgements.
  replaceDraftKey?: number
  readDraftRevision?: () => number
  draftScope?: string
  onDraftEdit?: (draft: string) => void
}

export const BufferedChatInput = memo(function BufferedChatInput({
  value,
  onChange,
  onSubmit,
  autoFocus,
  autoFocusPlacement,
  clearOnSubmit = true,
  replaceDraftKey,
  readDraftRevision,
  draftScope,
  onDraftEdit,
  inputRef,
  onCompositionStart: onParentCompositionStart,
  onCompositionEnd: onParentCompositionEnd,
  ...props
}: BufferedChatInputProps) {
  recordComponentRenderDiagnostic('buffered-chat-input')
  const scopeKey = draftScope ?? props.projectChat?.scopeKey
  const input = useMemo(
    () => ({
      value,
      scopeKey,
      replaceDraftKey,
      readDraftRevision,
      onChange,
      onSubmit,
      onDraftEdit,
      onParentCompositionStart,
      onParentCompositionEnd,
      clearOnSubmit,
      autoFocus,
      disabled: props.disabled,
    }),
    [
      value,
      scopeKey,
      replaceDraftKey,
      readDraftRevision,
      onChange,
      onSubmit,
      onDraftEdit,
      onParentCompositionStart,
      onParentCompositionEnd,
      clearOnSubmit,
      autoFocus,
      props.disabled,
    ]
  )
  const [model] = useState(() => createBufferedComposerModel(input))
  const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot)
  const bindComposer = useCallback(
    (handle: ChatInputHandle | null) => {
      model.bind(handle, input, snapshot.revision)
      return () => model.bind(null, input, snapshot.revision)
    },
    [model, input, snapshot.revision]
  )
  useImperativeHandle(
    inputRef,
    () => ({
      get element() {
        return model.target.current?.element ?? null
      },
      focus: () => model.target.current?.focus(),
      getValue: () => model.target.current?.getValue() ?? model.getDraft(),
      insertReference: reference => model.target.current?.insertReference(reference),
      setValue: (nextValue, offset) => model.target.current?.setValue(nextValue, offset),
    }),
    [model]
  )
  const [consumer] = useState(() => Symbol('workbench-composer-focus'))
  const eligibleRequest = useCallback(
    () => Boolean(scopeKey && hasWorkbenchComposerFocusRequest(scopeKey, consumer)),
    [scopeKey, consumer]
  )
  const consumeRequest = useCallback(() => {
    if (!scopeKey) return
    const request = consumeWorkbenchComposerFocusRequest(scopeKey, consumer)
    // After an expanded side chat closes the editor mounts with the new value
    // already applied. Move only its selection, unless a newer edit has arrived.
    if (request?.appendRevision === undefined || readDraftRevision?.() !== request.appendRevision)
      return
    const editor = model.target.current
    if (!editor) return
    const current = editor.getValue()
    editor.setValue(current, current.length)
  }, [scopeKey, consumer, model, readDraftRevision])
  useEditorFocusRequest(model.target, scopeKey, {
    ...BUFFERED_COMPOSER_FOCUS_GUARD,
    enabled: !props.disabled && Boolean(scopeKey),
    eligible: eligibleRequest,
    onFocused: consumeRequest,
  })
  // Moving a focused portal between layout slots can leave focus on the body.
  const focusRequest = useMemo(
    () => ({ scopeKey, autoFocusPlacement }),
    [scopeKey, autoFocusPlacement]
  )
  useEditorFocusRequest(model.target, focusRequest, {
    ...BUFFERED_COMPOSER_AUTO_FOCUS_GUARD,
    enabled: Boolean(autoFocus && !props.disabled),
  })
  useDOMEvent<CustomEvent<WorkbenchComposerFocusDetail>>(
    'window',
    WORKBENCH_COMPOSER_FOCUS_EVENT,
    event => {
      if (props.disabled || !scopeKey || event.detail?.scopeKey !== scopeKey || !eligibleRequest())
        return
      if (focusEditorTarget(model.target.current, BUFFERED_COMPOSER_FOCUS_GUARD)) consumeRequest()
    }
  )
  return (
    <ChatInput
      {...props}
      ref={bindComposer}
      value={model.preview(input)}
      onChange={model.setDraft}
      onBlur={model.handleBlur}
      onCompositionStart={model.handleCompositionStart}
      onCompositionEnd={model.handleCompositionEnd}
      onSubmit={model.handleSubmit}
    />
  )
})

interface ScopedDraftChatInputProps extends Omit<
  BufferedChatInputProps,
  'value' | 'onChange' | 'replaceDraftKey'
> {
  draftStore: ScopedDraftStore
  draftScope: string
  writeDraft: (scope: string, value: string) => void
}

export function ScopedDraftChatInput({
  draftStore,
  draftScope,
  writeDraft,
  onDraftEdit,
  ...props
}: ScopedDraftChatInputProps) {
  const draft = useScopedDraft(draftStore, draftScope)
  const readDraftRevision = useCallback(
    () => draftStore.read(draftScope).revision,
    [draftStore, draftScope]
  )
  const onChange = useCallback(
    (value: string) => {
      writeDraft(draftScope, value)
      return { appliedSynchronously: true } as const
    },
    [draftScope, writeDraft]
  )
  const persistDraftEdit = useCallback(
    (value: string) => {
      draftStore.persistDraft(draftScope, value)
      onDraftEdit?.(value)
    },
    [draftScope, draftStore, onDraftEdit]
  )
  return (
    <PreserveDraftSourceContext.Provider value>
      <BufferedChatInput
        {...props}
        value={draft.value}
        draftScope={draftScope}
        replaceDraftKey={draft.replacement}
        readDraftRevision={readDraftRevision}
        onChange={onChange}
        onDraftEdit={persistDraftEdit}
      />
    </PreserveDraftSourceContext.Provider>
  )
}
