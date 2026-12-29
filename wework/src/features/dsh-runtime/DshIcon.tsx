import {
  Clock,
  Cloud,
  Download,
  Grid3X3,
  MessageSquareWarning,
  createLucideIcon,
  type LucideIcon,
  type LucideProps,
} from 'lucide-react'
import { DynamicIcon, iconNames, type IconName } from 'lucide-react/dynamic.js'

const DSH_ICON_NAMES = new Set<string>(iconNames)
const PluginIcon = createLucideIcon('Plugin', [
  [
    'path',
    {
      d: 'M3 4h6a3 3 0 1 1 6 0h5v6a3 3 0 1 0 0 6v5h-6a3 3 0 1 0-6 0H3v-6a3 3 0 1 0 0-6Z',
      strokeWidth: '1.7',
      key: 'plugin',
    },
  ],
])
// Keep persistent shell actions independent of the optional plugin icon catalog.
const DSH_ICON_ALIASES: Record<string, LucideIcon> = {
  clock: Clock,
  applications: Grid3X3,
  cloud: Cloud,
  download: Download,
  'message-square-warning': MessageSquareWarning,
  puzzle: PluginIcon,
}

interface DshIconProps extends LucideProps {
  name?: string
}

export function DshIcon({ name, ...props }: DshIconProps) {
  const AliasIcon = name ? DSH_ICON_ALIASES[name] : undefined
  if (AliasIcon) return <AliasIcon {...props} />
  if (!name || !DSH_ICON_NAMES.has(name)) return <Grid3X3 {...props} />

  const className = [props.className, `lucide-${name}`].filter(Boolean).join(' ')
  return (
    <DynamicIcon
      {...props}
      className={className}
      name={name as IconName}
      fallback={() => <Grid3X3 {...props} />}
    />
  )
}
