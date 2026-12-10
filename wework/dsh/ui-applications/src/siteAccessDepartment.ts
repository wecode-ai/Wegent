import type { SiteAccessDepartment } from '@/api/sites'

export function departmentLabel(group: SiteAccessDepartment) {
  return group.display_name || group.name.split('/').at(-1) || group.name
}
