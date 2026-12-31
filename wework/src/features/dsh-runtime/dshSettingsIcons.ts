import {
  AppWindow,
  Archive,
  Code2,
  Cpu,
  createLucideIcon,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Globe2,
  Info,
  Keyboard,
  MessageSquareText,
  MonitorCog,
  Network,
  Package,
  Palette,
  Puzzle,
  ScanLine,
  Server,
  Settings,
  SlidersHorizontal,
  Terminal,
  UserRound,
  Webhook,
} from 'lucide-react'

import type { WeworkSettingsIcon } from './dshSettings'

// Rounded hexagon with upper-right orbit dot and center star core, matching Web ModelIcon.
const ModelIcon = createLucideIcon('Model', [
  [
    'path',
    {
      d: 'M14.2 3.3l-1.1-.64a2.2 2.2 0 0 0-2.2 0L4.8 6.2a2.2 2.2 0 0 0-1.1 1.9v7.8a2.2 2.2 0 0 0 1.1 1.9l6.1 3.54a2.2 2.2 0 0 0 2.2 0l6.1-3.54a2.2 2.2 0 0 0 1.1-1.9v-5.2',
      key: 'hex',
    },
  ],
  ['circle', { cx: '19.1', cy: '6.2', r: '2.1', fill: 'currentColor', stroke: 'none', key: 'dot' }],
  [
    'path',
    {
      d: 'M11.6 7.3C12.82 10.98 12.82 10.98 16.5 12.2C12.82 13.42 12.82 13.42 11.6 17.1C10.38 13.42 10.38 13.42 6.7 12.2C10.38 10.98 10.38 10.98 11.6 7.3Z',
      fill: 'currentColor',
      stroke: 'none',
      key: 'star',
    },
  ],
])

const icons: Record<string, WeworkSettingsIcon> = {
  'app-window': AppWindow,
  archive: Archive,
  'code-2': Code2,
  cpu: Cpu,
  'folder-git-2': FolderGit2,
  'git-branch': GitBranch,
  'git-pull-request': GitPullRequest,
  'globe-2': Globe2,
  info: Info,
  keyboard: Keyboard,
  'message-square-text': MessageSquareText,
  model: ModelIcon,
  'monitor-cog': MonitorCog,
  network: Network,
  package: Package,
  palette: Palette,
  puzzle: Puzzle,
  'scan-line': ScanLine,
  server: Server,
  'sliders-horizontal': SlidersHorizontal,
  terminal: Terminal,
  'user-round': UserRound,
  webhook: Webhook,
}

export function resolveDshSettingsIcon(id: string | undefined): WeworkSettingsIcon {
  return (id && icons[id]) || Settings
}
