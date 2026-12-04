import assert from 'node:assert/strict'
import { waitForTestIdByText } from './workspace-flows.mjs'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'
import { submitCollaborationIssue } from './workspace-agent-setup.mjs'
import {
  waitForCondition,
  waitForIssueStatus,
  waitForPromise,
} from './collaboration-cloud-story-checks.mjs'

const agentPrefix = 'collaboration-group-create-member-agent-'

export async function createCoordinationGroup(
  control,
  {
    scoped,
    name,
    instructions,
    memberNames,
    formScope,
    formVisibility,
    openMembers,
    selectMembers,
    selectLeader,
    timeoutMs,
  }
) {
  const form = formScope('collaboration-group-form')
  await control.command('click', scoped('[data-testid="collaboration-project-settings-groups"]'))
  await control.command('click', scoped('[data-testid="collaboration-group-open-create"]'))
  await control.command('waitFor', form, { ...formVisibility, timeoutMs })
  await control.command('fill', formScope('collaboration-group-name'), { value: name })
  await control.command('fill', formScope('collaboration-group-description'), {
    value: '用于验证负责人并发委派、汇总结果和显式更新 Issue 状态。',
  })
  await openMembers()
  const memberTestIds = []
  for (const name of memberNames) {
    memberTestIds.push(await waitForTestIdByText(control, 'body', agentPrefix, name, timeoutMs))
  }
  const extraMembers = await selectMembers(memberTestIds)
  const [leaderId, collectorId, reviewerId] = memberTestIds.map(id => id.slice(agentPrefix.length))
  await selectLeader(leaderId)
  await control.command('clickWhenEnabled', formScope('collaboration-group-create'), { timeoutMs })
  await control.command('waitFor', scoped('[data-testid^="collaboration-group-detail-"]'), {
    text: name,
    timeoutMs,
  })
  await control.command('click', scoped('[data-testid="collaboration-group-detail-tab-rules"]'))
  const rules = scoped('[data-testid="collaboration-group-detail-instructions"]')
  await control.command('fill', rules, { value: instructions })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-group-detail-save"]'),
    { timeoutMs }
  )
  await control.command('waitFor', rules, { value: instructions, timeoutMs })
  return { leaderId, collectorId, reviewerId, ...extraMembers }
}

export async function createCoordinationIssue(
  control,
  { contentSelector, scoped, title, description, timeoutMs }
) {
  await selectCollaborationProjectView(control, contentSelector, 'board')
  await submitCollaborationIssue(control, {
    scoped,
    title,
    description,
    open: 'clickWhenEnabled',
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    text: title,
    timeoutMs,
  })
}

const groupOptionPrefix = 'cloud-todo-detail-assignee-option-group:'

export const findCoordinationGroupByName = (control, { groupName, timeoutMs }) =>
  waitForTestIdByText(control, 'body', groupOptionPrefix, groupName, timeoutMs)

export const findCoordinationGroupById = (_control, { groupId }) => groupOptionPrefix + groupId

export async function assignCoordinationIssue(
  control,
  { scoped, groupName, groupId, findGroupOption, timeoutMs }
) {
  await control.command('click', scoped('[data-testid="cloud-todo-detail-assignee"]'))
  const groupOption = await findGroupOption(control, { groupId, groupName, timeoutMs })
  await control.command('click', `[data-testid="${groupOption}"]`)
  await control.command('waitFor', scoped('[data-testid="cloud-todo-state-assignee"]'), {
    text: groupName,
    timeoutMs,
  })
}

export async function verifyCoordinationRound(
  control,
  {
    scoped,
    bothChildrenStarted,
    verifyClaim,
    verifyRunning,
    releaseFirstChild,
    readChildCompletions,
    waitForMemberTasks,
    verifyFirstCompletion,
    releaseSecondChild,
    resumeManager,
    readParentStage,
    readRunCounts,
    verifyCompletion,
    timeoutMs,
  }
) {
  await waitForPromise(
    bothChildrenStarted,
    timeoutMs,
    '分配协作小组后，负责人没有通过 submit_workflow_plan 启动两个并发独立任务'
  )
  const claim = await verifyClaim?.()
  await waitForIssueStatus(control, scoped, 'in_progress', timeoutMs)
  await verifyRunning()
  releaseFirstChild()
  await waitForCondition(
    readChildCompletions,
    value => value === 1,
    timeoutMs,
    '第一个并发子任务没有完成'
  )
  await waitForMemberTasks(1)
  const firstCompletion = await verifyFirstCompletion()
  releaseSecondChild()
  await waitForMemberTasks(2)
  await resumeManager?.()
  await waitForIssueStatus(control, scoped, 'in_review', timeoutMs)
  await verifyCompletion?.()
  await waitForCondition(
    readParentStage,
    value => value === 'complete',
    timeoutMs,
    '本轮结果到齐后负责人没有恢复并显式提交待确认'
  )
  const { managerRuns, childRequests, childCompletions } = readRunCounts()
  assert.equal(managerRuns, 2, '本轮 barrier 后应恰好启动一次新的负责人运行')
  assert.equal(childRequests, 2, '应仅启动最初派发的两个成员任务')
  assert.equal(childCompletions, 2, '两个成员任务都应完成')
  return { claim, firstCompletion }
}
