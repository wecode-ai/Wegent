import { memo } from 'react'
import { Icon, type IconNode } from 'lucide-react'
import { isGitWorkspaceProject } from '@wegent/chat-core/project-classification'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import type { ProjectWithTasks } from '@wegent/chat-core/execution-project'

const tab = 'H13.25C11.75 7 11.25 6.5 10.25 5.5L9.75 5C8.75 4 8 3.75 6.75 3.75H6Q2.25 3.75 2.25 7.5'
const motion =
  'motion-safe:transition-[d] motion-safe:duration-[180ms] motion-safe:ease-[cubic-bezier(0.2,0.72,0.25,1)]'

// Both panels meet at the rim. Stroke it only once, and match the path
// commands across states so a second click reverses the current motion.
function folderPanels(back: string, cover: string, rim: string): IconNode {
  return [
    [
      'path',
      {
        key: 'shade',
        d: back + rim,
        stroke: 'none',
        fill: 'currentColor',
        fillOpacity: '0.22',
        className: motion,
      },
    ],
    ['path', { key: 'back', d: back, className: motion }],
    [
      'path',
      {
        key: 'cover',
        d: cover + rim + 'Z',
        fill: 'currentColor',
        fillOpacity: '0.09',
        className: `${motion} dark:[fill-opacity:0.14]`,
      },
    ],
  ]
}

const closedFolder = folderPanels(
  `M15.25 7V7Q14.5 7 14 7${tab}V10.25`,
  'M15.25 7H18Q21.75 7 21.75 10.75L21.75 16.5Q21.75 20.25 18 20.25H6Q2.25 20.25 2.25 16.5V10.25',
  'L2.25 10.25Q2.25 10.25 2.25 10.25H7.25C11 10.25 11 7 15.25 7'
)

const openFolder = folderPanels(
  `M19.25 11.75V10.25Q19.25 7 16 7${tab}V18`,
  'M19.25 11.75H19.75Q23 11.75 21.75 14.75L20.5 17.75Q19.5 20.25 16.75 20.25H5.25Q2.25 20.25 2.25 18V18',
  'L4.125 13.5Q4.875 11.75 7.5 11.75H9C11.25 11.75 14.25 11.75 19.25 11.75'
)

// Dedicated micro-globe geometry tuned for the ~9 px remote folder corner badge.
const remoteGlobeBadge: IconNode = [
  ['circle', { key: 'ring', cx: '12', cy: '12', r: '9.5' }],
  ['ellipse', { key: 'meridian', cx: '12', cy: '12', rx: '4.3', ry: '9.5' }],
  ['path', { key: 'equator', d: 'M2.5 12h19' }],
]

interface ProjectFolderIconProps {
  project: ProjectWithTasks
  className?: string
  testId?: string
  remote?: boolean
  open?: boolean
}

export const ProjectFolderIcon = memo(function ProjectFolderIcon({
  project,
  className,
  testId,
  remote = false,
  open = false,
}: ProjectFolderIconProps) {
  const gitProject = isGitWorkspaceProject(project)
  const resolvedTestId =
    testId ??
    (remote
      ? `project-remote-folder-icon-${project.id}`
      : gitProject
        ? `project-git-folder-icon-${project.id}`
        : `project-folder-icon-${project.id}`)

  const attributes = { 'data-testid': resolvedTestId, 'data-state': open ? 'open' : 'closed' }
  const icon = (
    <Icon
      {...(!remote && attributes)}
      aria-hidden="true"
      className={
        remote
          ? 'size-full [mask-image:radial-gradient(36%_36%_at_78%_78%,transparent_92%,black)]'
          : className
      }
      iconNode={open ? openFolder : closedFolder}
    >
      {gitProject && (
        <g
          transform={remote ? 'translate(-3 0)' : undefined}
          className={cn(
            'motion-safe:transition-opacity',
            open
              ? 'opacity-0 motion-safe:duration-75 motion-safe:ease-out'
              : 'motion-safe:duration-150 motion-safe:ease-in'
          )}
        >
          <path d="M9 13.25v4C9 14 14.25 16.25 14.25 12" strokeWidth="1.7" />
          <path d="M9 17.25h.01M14.25 12h.01" strokeWidth="2.75" />
        </g>
      )}
    </Icon>
  )

  if (!remote) return icon

  return (
    <span {...attributes} className={cn('relative inline-flex', className)}>
      {icon}
      <Icon
        aria-hidden="true"
        iconNode={remoteGlobeBadge}
        className="absolute -bottom-[6%] -right-[6%] size-[56%] stroke-[2.5]"
      />
    </span>
  )
})
