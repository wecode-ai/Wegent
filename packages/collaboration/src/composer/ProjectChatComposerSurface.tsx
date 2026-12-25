import { useWindowEvent } from '../dom-events'
import { useRef, useState, type FormHTMLAttributes, type ReactNode } from 'react'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import styles from './ProjectChatComposer.module.css'

export const PROJECT_CHAT_EDITOR_CLASS = `min-h-12 w-full resize-none bg-transparent px-0 pb-0 pt-1 text-chat text-text-primary outline-none placeholder:text-text-secondary ${styles.input}`
export const PROJECT_CHAT_TOOLBAR_CLASS = styles.toolbar
export const PROJECT_CHAT_WORK_BAR_CLASS =
  '-mb-2 min-h-11 rounded-t-[20px] bg-muted/45 px-3 pt-1 pb-3'
export const PROJECT_CHAT_SCROLL_CONTAINER_CLASS = styles.inputViewport
export const DOCUMENT_EDITOR_CLASS =
  'min-h-32 max-h-[60vh] w-full overflow-y-auto whitespace-pre-wrap bg-transparent py-2 text-chat text-text-primary [outline-style:none] placeholder:text-text-secondary'

/** One PC composer surface; host adapters own draft and runtime effects. */
export function ProjectChatComposerSurface({
  workBar,
  contextHeader,
  children,
  footer,
  formProps,
  canCollapseInShortPane = false,
  collapseWhenIdle = false,
  isDraggingFiles = false,
  presentation = 'chat',
  embeddedInForm = false,
}: {
  workBar?: ReactNode
  contextHeader?: ReactNode
  children: ReactNode
  footer?: ReactNode
  formProps: Omit<FormHTMLAttributes<HTMLFormElement>, 'className' | 'children'>
  canCollapseInShortPane?: boolean
  collapseWhenIdle?: boolean
  isDraggingFiles?: boolean
  presentation?: 'chat' | 'document' | 'configuration'
  embeddedInForm?: boolean
}) {
  const formRef = useRef<HTMLElement>(null)
  const [shortComposerExpanded, setShortComposerExpanded] = useState(false)
  useWindowEvent(
    'click',
    event => {
      if (!formRef.current?.contains(event.target as Node)) setShortComposerExpanded(false)
    },
    { enabled: shortComposerExpanded, capture: true }
  )
  const surfaceClassName = cn(
    'relative z-10 flex w-full flex-col bg-background transition-colors',
    presentation === 'configuration'
      ? 'rounded-xl px-3 pb-2 pt-1'
      : presentation === 'document'
        ? 'rounded-2xl px-5 pb-3 pt-1'
        : 'min-h-[76px] rounded-[20px] border px-3 pb-2 pt-2 shadow-sm keyboard:focus-within:border-focus/70',
    presentation === 'chat' && styles.form,
    presentation === 'chat' && collapseWhenIdle && styles.collapseWhenIdle,
    isDraggingFiles ? 'border-focus ring-2 ring-focus/20' : 'border-border/45'
  )
  const surfaceContent = (
    <>
      {contextHeader && (
        <div className={cn('contents', styles.shortPaneContext)}>{contextHeader}</div>
      )}
      <div data-testid="project-chat-composer-content" className="min-w-0 w-full">
        {children}
      </div>
      {footer}
    </>
  )
  const expandOnClick = (event: React.MouseEvent<HTMLElement>) => {
    setShortComposerExpanded(true)
    formProps.onClickCapture?.(event as never)
  }
  const expandOnFocus = (event: React.FocusEvent<HTMLElement>) => {
    setShortComposerExpanded(true)
    formProps.onFocusCapture?.(event as never)
  }
  const commonDataProps = {
    'data-testid': 'project-chat-composer-form',
    'data-composer-menu-anchor': presentation === 'chat' ? '' : undefined,
    'data-short-collapse': presentation === 'chat' && canCollapseInShortPane ? 'true' : undefined,
    'data-short-expanded': shortComposerExpanded ? 'true' : 'false',
  }
  return (
    <div
      data-testid="project-chat-composer"
      data-presentation={presentation}
      className={cn(
        styles.surface,
        'min-w-0',
        presentation === 'configuration'
          ? 'relative w-full rounded-xl border border-border/70 bg-background'
          : presentation === 'document'
            ? 'relative w-full rounded-2xl border border-border/60 bg-background shadow-sm keyboard:focus-within:border-focus/70 transition-colors'
            : 'relative w-full'
      )}
    >
      {workBar}
      {embeddedInForm ? (
        <div
          onDragEnter={formProps.onDragEnter as never}
          onDragOver={formProps.onDragOver as never}
          onDragLeave={formProps.onDragLeave as never}
          onDrop={formProps.onDrop as never}
          onClickCapture={expandOnClick}
          onFocusCapture={expandOnFocus}
          ref={node => {
            formRef.current = node
          }}
          {...commonDataProps}
          className={surfaceClassName}
        >
          {surfaceContent}
        </div>
      ) : (
        <form
          {...formProps}
          onClickCapture={expandOnClick}
          onFocusCapture={expandOnFocus}
          ref={node => {
            formRef.current = node
          }}
          {...commonDataProps}
          className={surfaceClassName}
        >
          {surfaceContent}
        </form>
      )}
    </div>
  )
}
