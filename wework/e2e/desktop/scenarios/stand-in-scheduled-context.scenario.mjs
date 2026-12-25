import {
  handleAssistantReviewRequest,
  verifyAssistantTeam,
} from '../modules/verify-assistant-team.mjs'
import { createPlanningAssessment } from '../modules/stand-in-planning-story.mjs'
import { createDesktopScenario as createReview } from './stand-in-profile-with-review.scenario.mjs'
import { createDesktopScenario as createSharedSettings } from './stand-in-shared-settings.scenario.mjs'
import { withScheduleUpdate } from '../modules/stand-in-schedule-update.mjs'
import { withExecutionContextAssertions } from '../modules/execution-context-assertions.mjs'

export function createDesktopScenario(options) {
  const scheduledContext = withExecutionContextAssertions(
    withScheduleUpdate(createReview(options), options),
    {
      marker: 'WEEKLY_MONDAY_USER_STORY',
      workerContext: 'The host fixes the read window',
      expected: ['already started', 'Do not ask for a new trigger time'],
    }
  )
  const assess = createPlanningAssessment()
  const sharedSettings = createSharedSettings(options)
  let cloud
  let assistantOwnerToken
  return {
    ...scheduledContext,
    setCloudEnvironment(environment, token) {
      cloud = environment
      assistantOwnerToken = token
      scheduledContext.setCloudEnvironment?.(environment, token)
    },
    async handleHttp(req, res, url) {
      return (
        (await handleAssistantReviewRequest(req, res, url, assess)) ||
        scheduledContext.handleHttp(req, res, url)
      )
    },
    async verify(control) {
      await scheduledContext.verify(control)
      await options.measureCheckpoint('stand-in-shared-settings', () =>
        sharedSettings.verify(control)
      )
      await verifyAssistantTeam(control, { ...options, cloud, assistantOwnerToken })
    },
  }
}
