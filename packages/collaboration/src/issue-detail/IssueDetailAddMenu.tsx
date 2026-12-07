import { ListTodo, MoreHorizontal, Paperclip, Plus } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { controlActionDensity, controlOption } from '../controls/recipes'
import { Button } from '../markdown/Button'
import type { CollaborationTranslate } from '../i18n'

export function IssueDetailAddMenu({
  addChild,
  addAttachments,
  attachmentBusy,
  properties,
  translate: t,
}: {
  addChild?: () => void
  addAttachments?: (files: FileList | null) => Promise<void>
  attachmentBusy: boolean
  properties: ReactNode
  translate: CollaborationTranslate
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  const canAdd = Boolean(addChild || addAttachments)
  if (!canAdd && !properties) return null
  const Icon = canAdd ? Plus : MoreHorizontal
  const label = t(canAdd ? 'todo.add_issue_content' : 'todo.more_properties')

  return (
    <>
      <Popover>
        <PopoverTrigger
          render={
            <Button
              variant="unstyled"
              type="button"
              aria-label={label}
              data-testid="issue-add-content"
              showTooltip={false}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-text-primary transition-colors hover:bg-muted data-[popup-open]:bg-muted ${controlActionDensity.compact}`}
            />
          }
        >
          <Icon aria-hidden="true" className="h-4 w-4" />
          {t(canAdd ? 'common.add' : 'common.more')}
        </PopoverTrigger>
        <PopoverContent
          aria-label={label}
          data-testid="issue-add-content-menu"
          align="end"
          className="w-80"
        >
          {addChild ? (
            <PopoverClose
              render={
                <Button
                  variant="unstyled"
                  type="button"
                  className={controlOption}
                  data-testid="issue-add-child"
                  onClick={addChild}
                />
              }
            >
              <ListTodo aria-hidden="true" className="h-4 w-4 shrink-0" />
              {t('todo.parent_board_add_child')}
            </PopoverClose>
          ) : null}
          {addAttachments ? (
            <PopoverClose
              render={
                <Button
                  variant="unstyled"
                  type="button"
                  className={controlOption}
                  data-testid="issue-add-attachment"
                  disabled={attachmentBusy}
                  onClick={() => fileInput.current?.click()}
                />
              }
            >
              <Paperclip aria-hidden="true" className="h-4 w-4 shrink-0" />
              {t('todo.add_attachment')}
            </PopoverClose>
          ) : null}
          {properties ? (
            <div
              data-testid="cloud-todo-more-properties-popover"
              className={canAdd ? 'mt-1 border-t border-border pt-1' : undefined}
            >
              {properties}
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      {addAttachments ? (
        <input
          ref={fileInput}
          data-testid="issue-add-attachment-file"
          type="file"
          multiple
          hidden
          disabled={attachmentBusy}
          onChange={event => {
            void addAttachments(event.currentTarget.files)
            event.currentTarget.value = ''
          }}
        />
      ) : null}
    </>
  )
}
