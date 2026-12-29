import { lazyWorkspaceView } from '@/features/workspace-tabs/lazyWorkspaceView'
import { EditorStatusDialog } from './EditorStatusDialog'

// Load each editor with its rich text controls so focus and draft ownership start together.
export const TodoEditor = lazyWorkspaceView(
  'todo-editor',
  async () => (await import('./TodoEditor')).TodoEditor,
  (props, feedback) =>
    props.presentation === 'workspace-panel' ? (
      feedback
    ) : (
      <EditorStatusDialog onClose={props.onClose}>{feedback}</EditorStatusDialog>
    )
)
export const IssueComposer = lazyWorkspaceView(
  'issue-composer',
  async () => (await import('./IssueComposer')).IssueComposer,
  (props, feedback) =>
    props.presentation === 'popup' ? (
      <EditorStatusDialog onClose={props.onCancel}>{feedback}</EditorStatusDialog>
    ) : (
      feedback
    )
)
export const IndependentIssueDialog = lazyWorkspaceView(
  'independent-issue',
  async () => (await import('./IndependentIssueDialog')).IndependentIssueDialog,
  (props, feedback) =>
    props.presentation === 'embedded' ? (
      feedback
    ) : (
      <EditorStatusDialog onClose={props.onClose}>{feedback}</EditorStatusDialog>
    )
)
