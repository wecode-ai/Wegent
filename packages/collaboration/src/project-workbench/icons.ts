import {
  Blocks,
  CalendarDays,
  ChartGantt,
  Columns3,
  Flag,
  Folder,
  Headset,
  List,
  Map as MapIcon,
  Palette,
  PanelsTopLeft,
  Table2,
  Workflow,
} from 'lucide-react'

const apps = new Map([
  ['headset', Headset],
  ['palette', Palette],
  ['workflow', Workflow],
  ['map', MapIcon],
])
const views = new Map([
  ['board', Columns3],
  ['table', Table2],
  ['list', List],
  ['files', Folder],
  ['milestones', Flag],
  ['gantt', ChartGantt],
  ['calendar', CalendarDays],
])
export const appIcon = (name?: string) => apps.get(name ?? '') ?? Blocks
export const viewIcon = (id?: string) => views.get(id ?? '') ?? PanelsTopLeft
