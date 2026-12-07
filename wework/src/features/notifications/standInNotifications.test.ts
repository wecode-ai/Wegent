import { expect, test } from 'vitest'
import { runtimeItem } from './standInNotifications.fixtures'
import {
  standInIndependentIssueOrigin,
  standInIssueLink,
  standInOrigin,
} from './standInNotifications'

test('independent assistant issues are recognized without a project id', () => {
  const origin = {
    type: 'issue_dispatch',
    initiatedBy: 'stand_in',
    projectStore: 'independent',
    loopItemId: 'issue-123',
    userId: 7,
    standInId: 'dispatcher',
  }
  const item = { ...runtimeItem, task: { ...runtimeItem.task, runtimeHandle: { origin } } }

  expect(standInIndependentIssueOrigin(item)).toEqual(origin)
  expect(standInOrigin(item)).toBeNull()
  expect(standInIndependentIssueOrigin(runtimeItem)).toBeNull()
  expect(standInOrigin(runtimeItem)?.cloudProjectId).toBe('12')
  expect(standInIssueLink(item)).toBe('wework://personal-issues/issue-123')
  expect(standInIssueLink(runtimeItem)).toBe('wework://boards/12/issues/ISSUE-1')

  for (const invalid of [
    { ...origin, type: 'board_task' },
    { ...origin, initiatedBy: 'user' },
    { ...origin, projectStore: 'cloud' },
    { ...origin, loopItemId: '' },
    { ...origin, loopItemId: 'invalid/path' },
  ]) {
    expect(
      standInIndependentIssueOrigin({
        ...item,
        task: { ...item.task, runtimeHandle: { origin: invalid } },
      })
    ).toBeNull()
  }
})
