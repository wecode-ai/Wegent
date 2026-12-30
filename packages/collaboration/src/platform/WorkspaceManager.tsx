import { useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  Pin,
  Settings,
  FolderInput,
  FolderPlus,
  Ellipsis,
  Plus,
  X,
} from 'lucide-react'
import { Checkbox } from '../controls/Checkbox'
import { DialogSurface } from '../controls/DialogSurface'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { Button } from '../markdown/Button'
import { TextInputDialog } from '../controls/TextInputDialog'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { defaultSection, type WorkspaceGroups } from './useWorkspaceGroups'
import { workspaceKey } from './sidebarLayout'
import { ProjectSection, type createExpansionStore } from './WorkspaceExpansion'
import type { NavigationWorkspace } from './workspaceNavigation'
import type { PlatformMessages } from './platformMessages'

type Section = WorkspaceGroups['sections'][number]

export function WorkspaceRowMenu({
  groups,
  entry,
  business,
  testId,
  label,
}: {
  groups?: WorkspaceGroups
  entry: NavigationWorkspace
  business: ActionMenuItem[]
  testId: string
  label: string
}) {
  const [open, setOpen] = useState(false)
  const items: ActionMenuItem[] = []
  if (groups) {
    const key = workspaceKey(entry)
    const t = groups.labels
    const current = groups.assignments[key] ?? defaultSection
    const targets: ActionMenuItem[] = open
      ? groups.sections
          .filter(section => section.id !== current && !groups.hidden.has(section.id))
          .map(section => ({
            label: section.name,
            testId: 'workspace-move-target-' + section.id,
            onSelect: () => groups.move(key, section.id),
          }))
      : []
    targets.push({
      label: t.createAndMove,
      icon: FolderPlus,
      testId: 'workspace-create-and-move',
      onSelect: () => groups.open({ moveKey: key }),
    })
    items.push(
      {
        label: t.manageGroups,
        icon: Settings,
        testId: 'workspace-manage-groups',
        onSelect: () => groups.open({ manage: true }),
      },
      { label: t.moveTo, icon: FolderInput, testId: 'workspace-move', children: targets },
      {
        label: t.createFolder,
        icon: FolderPlus,
        testId: 'workspace-new-group',
        onSelect: () => groups.open({}),
      }
    )
    if (business.length)
      items.push({ label: '', separator: true, testId: 'workspace-business-separator' })
  }
  return (
    <ActionMenu
      ariaLabel={label}
      density="dense"
      icon={Ellipsis}
      onOpenChange={setOpen}
      items={[...items, ...business]}
      placement="bottom-end"
      showTriggerTooltip={false}
      testId={testId}
      triggerClassName="collaboration-sidebar-action collaboration-workspace-action-trigger"
    />
  )
}

function Manager({ groups }: { groups: WorkspaceGroups }) {
  const t = groups.labels
  function rows(list: string, items: { key: string; name: string }[]) {
    const ids = () => items.map(item => item.key)
    return items.map(({ key, name }, index) => {
      const pinned = groups.pinned.has(key)
      function move(step: -1 | 1) {
        const other = items[index + step]
        const title = step < 0 ? t.moveUp : t.moveDown
        return (
          <Button
            variant="unstyled"
            type="button"
            className="collaboration-sidebar-action"
            title={title}
            aria-label={title + ' · ' + name}
            data-testid={'layout-' + (step < 0 ? 'up-' : 'down-') + key}
            disabled={!other || groups.pinned.has(other.key) !== pinned}
            onClick={() => groups.reorder(list, ids(), key, other.key)}
          >
            {step < 0 ? <ArrowUp /> : <ArrowDown />}
          </Button>
        )
      }
      const pin = pinned ? t.unpinFolder : t.pinFolder
      return (
        <div
          className="collaboration-manager-row"
          key={key}
          data-testid={'layout-row-' + key}
          {...groups.draggable(list, key, ids)}
        >
          <span title={t.dragGroup}>
            <GripVertical aria-hidden="true" />
          </span>
          <span className="collaboration-manager-name" title={name}>
            {name}
          </span>
          {move(-1)}
          {move(1)}
          <Button
            type="button"
            variant="unstyled"
            className="collaboration-sidebar-action"
            title={pin}
            aria-label={pin + ' · ' + name}
            aria-pressed={pinned}
            data-testid={'layout-pin-' + key}
            onClick={() => groups.pin(key)}
          >
            <Pin />
          </Button>
          <label title={groups.hidden.has(key) ? t.visibility : t.hideGroup}>
            <Checkbox
              disabled={key === defaultSection}
              aria-label={t.visibility + ' · ' + name}
              checked={!groups.hidden.has(key)}
              data-testid={'layout-visible-' + key}
              onCheckedChange={() => groups.hide(key)}
            />
          </label>
        </div>
      )
    })
  }
  const headings = rows(
    'sections',
    groups.sections.map(c => ({ key: c.id, name: c.name }))
  )
  return (
    <DialogSurface
      inline={false}
      onClose={groups.close}
      onOutsidePress={groups.close}
      render={
        <div
          className="collaboration-dialog collaboration-group-manager"
          aria-label={t.manageLayout}
          data-testid="sidebar-layout-dialog"
        />
      }
    >
      <h2 className="heading-dialog">{t.manageLayout}</h2>
      <p>{t.orderHint}</p>
      <div className="collaboration-manager-list">
        {groups.sections.map((section, i) => (
          <section key={section.id}>
            {headings[i]}
            <div
              className="collaboration-manager-children"
              data-testid={'layout-list-' + section.id}
            >
              {rows(
                section.id,
                section.entries.map(entry => ({
                  key: workspaceKey(entry),
                  name: entry.workspace.name,
                }))
              )}
            </div>
          </section>
        ))}
      </div>
      {groups.failed && <div role="alert">{t.orderError}</div>}
      <div className="collaboration-manager-footer">
        <Button
          type="button"
          variant="unstyled"
          title={t.resetHelp}
          data-testid="layout-reset"
          onClick={groups.reset}
        >
          {t.resetLayout}
        </Button>
        <Button type="button" data-testid="layout-done" onClick={groups.close}>
          {t.done}
        </Button>
      </div>
    </DialogSurface>
  )
}

function SectionActions({
  groups,
  section,
  createWorkspace,
}: {
  groups: WorkspaceGroups
  section: Section
  createWorkspace: React.ReactNode
}) {
  const t = groups.labels
  const id = section.id
  return (
    <>
      {id === defaultSection ? (
        <>
          {createWorkspace}
          <Button
            type="button"
            variant="unstyled"
            className="collaboration-sidebar-action"
            aria-label={t.createFolder}
            title={t.createFolder}
            data-testid="workspace-group-create"
            onClick={() => groups.open({})}
          >
            <Plus />
          </Button>
        </>
      ) : (
        <ActionMenu
          ariaLabel={section.name + ' · ' + t.manageGroups}
          density="dense"
          icon={Ellipsis}
          testId={'workspace-group-menu-' + id}
          triggerClassName="collaboration-sidebar-action"
          items={[
            {
              label: t.createFolder,
              testId: 'workspace-group-new',
              onSelect: () => groups.open({}),
            },
            {
              label: t.renameFolder,
              testId: 'workspace-group-rename',
              onSelect: () => groups.open({ category: section }),
            },
            {
              label: t.deleteFolder,
              testId: 'workspace-group-remove',
              danger: true,
              onSelect: () => groups.open({ category: section, remove: true }),
            },
          ]}
        />
      )}
      <Button
        type="button"
        variant="unstyled"
        className="collaboration-sidebar-action"
        aria-haspopup="dialog"
        title={t.manageLayout}
        aria-label={t.manageGroups + ' · ' + section.name}
        data-testid={'layout-open-' + id}
        onClick={() => groups.open({ manage: true })}
      >
        <Settings />
      </Button>
    </>
  )
}

export function WorkspaceSections({
  groups,
  expansion,
  messages,
  createWorkspace,
  renderGroup,
}: {
  groups: WorkspaceGroups
  expansion: ReturnType<typeof createExpansionStore>
  messages: PlatformMessages
  createWorkspace: React.ReactNode
  renderGroup: (entry: NavigationWorkspace, section: Section) => React.ReactNode
}) {
  const { labels: t, dialog, undo } = groups
  return (
    <>
      {groups.failed && !dialog && (
        <div role="alert" className="collaboration-navigation-error">
          {t.failed}
        </div>
      )}
      {undo && (
        <div className="collaboration-move-notice" role="status">
          <span>
            {t.moved} {groups.sections.find(c => c.id === undo.target)?.name}
          </span>
          <Button
            variant="unstyled"
            type="button"
            data-testid="workspace-move-undo"
            onClick={groups.revert}
          >
            {t.undo}
          </Button>
          <Button
            variant="unstyled"
            type="button"
            className="collaboration-sidebar-action"
            aria-label={t.closeGroups}
            data-testid="workspace-move-dismiss"
            onClick={groups.dismiss}
          >
            <X />
          </Button>
        </div>
      )}
      {groups.sections.map(section => {
        if (groups.hidden.has(section.id)) return null
        return (
          <ProjectSection
            key={section.id}
            expansion={expansion}
            section={section.id}
            title={section.name}
            pinned={groups.pinned.has(section.id)}
            actions={
              <SectionActions section={section} groups={groups} createWorkspace={createWorkspace} />
            }
          >
            {() => (
              <div
                className="collaboration-workspace-tree collaboration-group-tree"
                data-testid={
                  section.id === defaultSection
                    ? 'collaboration-project-tree'
                    : 'workspace-section-' + section.id
                }
              >
                {section.entries.map(entry => renderGroup(entry, section))}
                {!section.entries.length && (
                  <div className="collaboration-empty-group">{t.emptyGroup}</div>
                )}
              </div>
            )}
          </ProjectSection>
        )
      })}
      {dialog?.manage ? (
        <Manager groups={groups} />
      ) : dialog?.remove && dialog.category ? (
        <ConfirmationDialog
          title={t.deleteFolder}
          subject={dialog.category.name}
          description={t.deleteHint}
          labels={{
            cancel: messages.cancel,
            confirm: t.deleteFolder,
            pending: t.deleting,
            failed: t.failed,
          }}
          testIdPrefix="workspace-group-delete"
          onConfirm={groups.remove}
          onClose={groups.close}
        />
      ) : dialog ? (
        <TextInputDialog
          open
          title={
            dialog.category ? t.renameFolder : dialog.moveKey ? t.createAndMove : t.createFolder
          }
          label={t.folderName}
          initialValue={dialog.category?.name ?? ''}
          confirmLabel={messages.save}
          cancelLabel={messages.cancel}
          failedLabel={t.failed}
          inputTestId="workspace-group-name"
          confirmTestId="workspace-group-save"
          onClose={groups.close}
          onSubmit={groups.submit}
        />
      ) : null}
    </>
  )
}
