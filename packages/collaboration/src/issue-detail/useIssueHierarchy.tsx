import { issueHierarchy } from './issueHierarchy'
import { useDeadlineExpired } from '../clock'
import { useMemo, useState } from 'react'
import { Unlink } from 'lucide-react'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { Button } from '../markdown/Button'
import type { CollaborationIssue, CollaborationProject } from '../types'
import type { CollaborationTranslate } from '../i18n'
import type { TodoEditorProps } from './issueEditorSupport'
import { nativeIssueProject, issueReference, IssueRelationPicker } from './IssueRelationPicker'
import { isIssueVersionConflict } from './issueVersionConflict'
import { persistIssueDetailFields } from './persistIssueDetailFields'
import type { useIssueFieldSaves } from './useIssueFieldSaves'

type Relation = { child: CollaborationIssue; parent: CollaborationIssue | null }

export function useIssueHierarchy(
  props: TodoEditorProps,
  item: CollaborationIssue | null,
  project: CollaborationProject | undefined,
  parentId: string,
  setParent: (value: string) => void,
  newChildren: CollaborationIssue[],
  fieldSaves: ReturnType<typeof useIssueFieldSaves<CollaborationIssue>>,
  t: CollaborationTranslate
) {
  const [selection, select] = useState<Relation>()
  const [linkedChild, setLinkedChild] = useState<CollaborationIssue>()
  const [draftParent, setDraftParent] = useState<CollaborationIssue | null>(null)
  const [feedback, setFeedback] = useState<{ text: string; until: number }>()
  const expired = useDeadlineExpired(feedback?.until)
  const { allItems, port } = props
  const summary = useMemo(
    () => issueHierarchy(item, allItems, newChildren, parentId),
    [item, allItems, newChildren, parentId]
  )
  const parentItem = !item && draftParent?.id === parentId ? draftParent : summary.parentItem
  const directory = project && nativeIssueProject(project) ? port.hierarchy : undefined
  const linkable =
    directory &&
    item &&
    item.can_view_detail !== false &&
    props.mode === 'edit' &&
    props.onOpenRelatedIssue
  const linkChild = linkable && (
    <IssueRelationPicker
      key={item.id}
      testId="issue-hierarchy-link-child"
      className="desktop-issue-section-labeled-action"
      project={project}
      directory={directory}
      current={item}
      candidates={allItems}
      translate={t}
      onSelect={child => {
        if (child) select({ child, parent: item })
      }}
    />
  )
  const unlinkChild = linkable
    ? (child: CollaborationIssue) =>
        child.can_edit ? (
          <Button
            type="button"
            variant="unstyled"
            data-testid={`issue-unlink-child-${child.id}`}
            className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted md:min-h-8 md:min-w-8"
            aria-label={t('todo.unlink_named', undefined, { title: child.title })}
            tooltip={t('todo.unlink_child')}
            onClick={() => select({ child, parent: null })}
          >
            <Unlink size={16} aria-hidden="true" />
          </Button>
        ) : null
    : undefined
  function chooseParent(next: CollaborationIssue | null) {
    if ((next?.id ?? '') === parentId) return
    if (item && directory) select({ child: item, parent: next })
    else {
      setDraftParent(next)
      setParent(next?.id ?? '')
    }
  }

  async function save({ child, parent }: Relation) {
    if (!item || props.mode !== 'edit') return
    const editingChild = item.id === child.id
    try {
      const updated = await persistIssueDetailFields(
        child,
        { parent_id: parent?.id ?? null },
        port.issues
      )
      const current = fieldSaves.getSource()
      if (!current || current.id !== item.id) return
      const other = editingChild
        ? parent
        : parent && { ...updated, project_name: child.project_name }
      const related = (current.related_issues ?? []).filter(row =>
        editingChild ? row.id !== child.parent_id : row.id !== child.id
      )
      if (other && other.can_view_detail !== false)
        related.push({ ...other, related_issues: undefined })
      const accepted = fieldSaves.acceptSource(
        { ...(editingChild ? updated : current), related_issues: related },
        true
      )
      if (!accepted) return
      if (!editingChild && updated.cloud_project_id === item.cloud_project_id)
        props.onUpdated(updated)
      if (!editingChild && parent) setLinkedChild(updated)
      const text = editingChild
        ? parent
          ? t('todo.linked_parent', undefined, { title: parent.title })
          : t('todo.unlinked_parent')
        : t(parent ? 'todo.linked_child' : 'todo.unlinked_child', undefined, { title: child.title })
      setFeedback({ until: Date.now() + 4000, text })
    } catch (error) {
      throw new Error(
        t(isIssueVersionConflict(error) ? 'todo.hierarchy_conflict' : 'todo.hierarchy_save_failed')
      )
    }
  }
  const replacing = selection?.parent && selection.child.parent_id
  const confirm = replacing
    ? t('todo.confirm_replace_parent')
    : selection?.parent
      ? t('todo.confirm_link')
      : t('todo.confirm_unlink')
  const shownParent = selection?.parent ?? (selection?.child.id === item?.id ? parentItem : item)
  const confirmation = selection && item && (
    <ConfirmationDialog
      testIdPrefix={selection.parent ? 'issue-link' : 'issue-unlink'}
      title={
        replacing
          ? t('todo.confirm_replace_parent')
          : selection.child.id === item.id
            ? t(selection.parent ? 'todo.set_parent' : 'todo.unlink_parent')
            : t(selection.parent ? 'todo.link_child' : 'todo.unlink_child')
      }
      subject={
        <>
          <span className="block">
            {t(replacing ? 'todo.new_parent' : 'todo.parent_issue')} ·{' '}
            {shownParent ? issueReference(shownParent, project) : t('todo.parent_unavailable')}
          </span>
          <span className="block">
            {t('todo.sub_issues_short')} · {issueReference(selection.child, project)}
          </span>
        </>
      }
      description={
        !selection.parent
          ? t('todo.unlink_details')
          : selection.child.parent_id
            ? t('todo.replace_parent')
            : t('todo.link_details')
      }
      labels={{
        cancel: t('common.cancel'),
        confirm,
        pending: t('common.loading'),
        failed: t('todo.hierarchy_save_failed'),
      }}
      onConfirm={() => save(selection)}
      onClose={() => select(undefined)}
    />
  )
  return {
    ...summary,
    parentItem,
    directory,
    linkChild,
    linkedChild,
    unlinkChild,
    chooseParent,
    confirmation,
    notice: expired ? undefined : feedback?.text,
  }
}
