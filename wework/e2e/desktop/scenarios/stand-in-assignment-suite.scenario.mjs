import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assignmentFixtureOwner } from '../modules/stand-in-onboarding-fixture.mjs'
import { createDesktopScenario as createNotifications } from './stand-in-assignment-notifications.scenario.mjs'
import { createDesktopScenario as createRecovery } from './stand-in-assignment-recovery.scenario.mjs'
import { createDesktopScenario as createAutomation } from './stand-in-automation-assignment.scenario.mjs'
import { createDesktopScenario as createConversations } from './stand-in-issue-conversations.scenario.mjs'
import { createDesktopScenario as createDelegation } from './stand-in-issue-delegation.scenario.mjs'
import { createEventFailureIsolation } from '../modules/stand-in-event-failure-isolation.mjs'
import { verifyAssignmentBacklogDuringTaskRead } from '../modules/stand-in-assignment-backlog.mjs'
import { createParticipatingIssuesStory } from '../modules/stand-in-participating-issues.mjs'

export function createDesktopScenario(options) {
  const notifications = createNotifications(options)
  const recovery = createRecovery(options)
  const automation = createAutomation(options)
  const conversations = createConversations(options)
  const delegation = createDelegation(options)
  const isolation = createEventFailureIsolation(options)
  const participatingIssues = createParticipatingIssuesStory(options)
  let cloudFixture
  let active = conversations
  return {
    requiresCloudEnvironment: true,
    preparesBundledRuntime: true,
    // Opening an assistant marks its replies read only in a focused window.
    appEnvironment: { WEWORK_E2E_BACKGROUND_WINDOW: '0' },
    async prepareApp(context) {
      await conversations.prepareApp?.(context)
    },
    async prepareCloud(cloud) {
      const user = await assignmentFixtureOwner(cloud, options.uiTimeoutMs)
      cloudFixture = { ...cloud, user }
      await notifications.prepareCloud(cloudFixture)
      await recovery.prepareCloud(cloudFixture)
      await automation.prepareCloud(cloudFixture)
      await conversations.prepareCloud(cloudFixture)
      await delegation.prepareCloud(cloudFixture)
    },
    setCloudEnvironment(environment) {
      notifications.setCloudEnvironment(environment)
      recovery.setCloudEnvironment(environment)
      automation.setCloudEnvironment(environment)
      conversations.setCloudEnvironment(environment)
      delegation.setCloudEnvironment(environment)
    },
    handleHttp(...args) {
      return active.handleHttp(...args)
    },
    async verify(control) {
      const stages = {}
      let start = performance.now()
      const finish = name => {
        const end = performance.now()
        stages[name] = Math.round(end - start)
        start = end
      }
      await conversations.verify(control)
      finish('issueConversations')
      active = delegation
      await delegation.verify(control)
      // Finish the delegation view before reloading the notification inbox.
      const issueDetail =
        '[data-workspace-tab-content][aria-hidden="false"] [data-testid="collaboration-issue-detail"]'
      await control.command(
        'clickWhenEnabled',
        `${issueDetail} [data-testid="cloud-todo-detail-close"]`
      )
      await control.command('waitFor', issueDetail, { visible: false })
      finish('issueDelegation')
      active = notifications
      await notifications.verify(control)
      const popover = '[data-testid="wework-notifications-popover"]'
      if (Number(await control.command('getElementCount', popover)) > 0) {
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await control.command('waitFor', popover, { visible: false })
      }
      active = recovery
      finish('notifications')
      await recovery.verify(control)
      if (Number(await control.command('getElementCount', popover)) > 0) {
        await control.command('click', '[data-testid="wework-notifications-button"]')
        await control.command('waitFor', popover, { visible: false })
      }
      active = automation
      finish('recovery')
      await automation.verify(control)
      finish('automation')
      active = isolation
      await isolation.verify(control, cloudFixture, delegation.diagnostics())
      finish('eventIsolation')
      await verifyAssignmentBacklogDuringTaskRead(control, cloudFixture, options.uiTimeoutMs)
      finish('assignmentBacklog')
      active = participatingIssues
      await participatingIssues.verify(control, cloudFixture)
      finish('participatingIssues')
      await writeFile(
        join(options.resultDir, 'assignment-stage-timings.json'),
        JSON.stringify({ unit: 'ms', stages }, null, 2) + '\n'
      )
    },
    diagnostics() {
      return {
        participatingIssues: participatingIssues.diagnostics(),
        notifications: notifications.diagnostics(),
        recovery: recovery.diagnostics(),
        automation: automation.diagnostics(),
        conversations: conversations.diagnostics(),
        delegation: delegation.diagnostics(),
      }
    },
    cleanup() {
      return conversations.cleanup()
    },
  }
}
