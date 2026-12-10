import { useMemo, useRef } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { SiteAccessDepartment, SiteDepartmentCount } from '@/api/sites'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { useTranslation } from '@/hooks/useTranslation'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { Button } from '@wegent/collaboration/markdown/Button'
import { departmentLabel } from './siteAccessDepartment'

interface DepartmentNode {
  path: string
  group?: SiteAccessDepartment
  children: DepartmentNode[]
}

function makeTree(groups: SiteAccessDepartment[]) {
  const roots: DepartmentNode[] = []
  const byPath = new Map<string, DepartmentNode>()
  for (const group of [...groups].sort((left, right) => left.name.localeCompare(right.name))) {
    let path = ''
    let siblings = roots
    for (const segment of group.name.split('/')) {
      path = path ? path + '/' + segment : segment
      let node = byPath.get(path)
      if (!node) {
        node = { path, children: [] }
        byPath.set(path, node)
        siblings.push(node)
      }
      siblings = node.children
      if (path === group.name) node.group = group
    }
  }
  return roots
}

interface TreeProps {
  groups: SiteAccessDepartment[]
  active?: SiteAccessDepartment
  collapsed: ReadonlySet<string>
  selected: Record<string, string>
  counts: ReadonlyMap<number, SiteDepartmentCount>
  canSelectDepartments: boolean
  disabled: boolean
  onOpen(group: SiteAccessDepartment): void
  onToggleBranch(path: string): void
  onToggle(id: string, name: string): void
}

export function SiteAccessDepartmentTree(props: TreeProps) {
  const { t } = useTranslation('sites')
  const tree = useMemo(() => makeTree(props.groups), [props.groups])
  const mixedPaths = useMemo(() => {
    const paths = new Set<string>()
    for (const group of props.groups) {
      if (!Object.hasOwn(props.selected, String(group.id))) continue
      let parent = group.name.lastIndexOf('/')
      while (parent > 0) {
        paths.add(group.name.slice(0, parent))
        parent = group.name.lastIndexOf('/', parent - 1)
      }
    }
    return paths
  }, [props.groups, props.selected])

  function renderNodes(nodes: DepartmentNode[], depth = 0) {
    return (
      <ul aria-label={depth ? undefined : t('access_departments')}>
        {nodes.map(({ path, group, children }) => {
          const id = group && String(group.id)
          const label = group ? departmentLabel(group) : path.split('/').at(-1) || path
          const checked = id !== undefined && Object.hasOwn(props.selected, id)
          const count = group && props.counts.get(group.id)
          const inherited = Boolean(count?.covered) && !checked
          const expanded = !props.collapsed.has(path)
          const active = group !== undefined && group.id === props.active?.id
          const DisclosureIcon = expanded ? ChevronDown : ChevronRight
          return (
            <li key={path}>
              <div
                className={
                  'flex min-h-11 min-w-0 items-center rounded-lg md:min-h-8 ' +
                  (active ? 'bg-focus/15 text-text-primary' : 'hover:bg-surface')
                }
                style={{ paddingInlineStart: Math.min(depth, 5) * 12 }}
              >
                {children.length > 0 ? (
                  <Button
                    variant="unstyled"
                    type="button"
                    aria-label={t(
                      expanded ? 'access_collapse_department' : 'access_expand_department',
                      { name: label }
                    )}
                    aria-expanded={expanded}
                    data-testid={'site-access-department-expand-' + path}
                    disabled={props.disabled}
                    className="flex size-11 shrink-0 items-center justify-center rounded text-text-secondary md:size-6"
                    onClick={() => props.onToggleBranch(path)}
                  >
                    <DisclosureIcon className="size-4" aria-hidden="true" />
                  </Button>
                ) : (
                  <span className="w-2 shrink-0 md:w-6" aria-hidden="true" />
                )}
                {id !== undefined && (props.canSelectDepartments || checked) && (
                  <Checkbox
                    checked={
                      checked ||
                      inherited ||
                      (count?.selected || mixedPaths.has(path) ? 'indeterminate' : false)
                    }
                    aria-label={t('access_toggle_department', { name: label })}
                    data-testid={'site-access-department-select-' + id}
                    disabled={props.disabled || inherited}
                    onCheckedChange={() => props.onToggle(id, label)}
                  />
                )}
                {group ? (
                  <DepartmentTreeLabel
                    variant="unstyled"
                    type="button"
                    disabled={props.disabled}
                    aria-current={active ? 'true' : undefined}
                    data-testid={'site-access-department-members-' + id}
                    className="flex min-h-11 min-w-0 flex-1 items-center rounded px-1 text-start text-sm md:min-h-8"
                    onClick={() => props.onOpen(group)}
                    focusTarget={active ? props.active : undefined}
                  >
                    <span className="truncate">{label}</span>
                    {count && (
                      <span
                        className="ms-auto shrink-0 ps-2 text-xs tabular-nums text-text-secondary"
                        title={t('access_department_count_hint')}
                      >
                        {count.selected}/{count.total}
                      </span>
                    )}
                  </DepartmentTreeLabel>
                ) : (
                  <span className="min-w-0 truncate px-1 text-sm text-text-secondary">{label}</span>
                )}
              </div>
              {expanded && children.length > 0 && renderNodes(children, depth + 1)}
            </li>
          )
        })}
      </ul>
    )
  }

  return renderNodes(tree)
}

function DepartmentTreeLabel({
  focusTarget,
  ...props
}: React.ComponentProps<typeof Button> & { focusTarget?: SiteAccessDepartment }) {
  const ref = useRef<HTMLButtonElement>(null)
  useFocusRequest(ref, focusTarget, { enabled: Boolean(focusTarget) })
  return <Button ref={ref} {...props} />
}
