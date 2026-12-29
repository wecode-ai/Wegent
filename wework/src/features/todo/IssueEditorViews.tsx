import { DialogLaunch } from '@wegent/collaboration/controls/DialogSurface'
import type { ComponentType } from 'react'
import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'
import { WorkspaceStatusDialog } from '@/features/workspace-tabs/WorkspaceStatusDialog'

// Load the whole editor with its controls. Only modal launches own the opener across the swap.
function lazyEditor<P extends object>(
  key: string,
  load: () => Promise<ComponentType<P>>,
  dialogClose: (props: P) => (() => void) | undefined
) {
  const View = lazyWorkspaceView(key, load, (props, feedback) => {
    const close = dialogClose(props)
    return close ? (
      <WorkspaceStatusDialog
        labelKey="todo.quick_start_issue"
        closeTestId="issue-editor-load-close"
        onClose={close}
      >
        {feedback}
      </WorkspaceStatusDialog>
    ) : (
      feedback
    )
  })
  return function Editor(props: P) {
    return (
      <DialogLaunch active={Boolean(dialogClose(props))}>
        <View {...props} />
      </DialogLaunch>
    )
  }
}

export const TodoEditor = lazyEditor(
  'todo-editor',
  async () => (await import('./TodoEditor')).TodoEditor,
  props => (props.presentation === 'workspace-panel' ? undefined : props.onClose)
)
export const IssueComposer = lazyEditor(
  'issue-composer',
  async () => (await import('./IssueComposer')).IssueComposer,
  props => (props.presentation === 'popup' ? props.onCancel : undefined)
)
export const IndependentIssueDialog = lazyEditor(
  'independent-issue',
  async () => (await import('./IndependentIssueDialog')).IndependentIssueDialog,
  props => (props.presentation === 'embedded' ? undefined : props.onClose)
)
