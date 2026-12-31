import { createContext, useContext, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { ConversationEventContext } from '@/components/chat/composer/ConversationEventContext'
import { PersistentWorkingTimer } from '@/components/chat/composer/PersistentWorkingTimer'
import { RequestUserInputCard } from '@/components/chat/RequestUserInputCard'
import { RequestUserInputComposer } from '@/components/chat/RequestUserInputComposer'
import {
  isImplementationPlanConfirmationResponse,
  isImplementationPlanRequestUserInput,
  requestUserInputPayloadKey,
} from '@/components/chat/requestUserInputMessages'
import { ConversationDeviceOfflineBanner } from './ConversationDeviceOfflineBanner'
import type { DesktopWorkbenchPaneRenderModel } from './desktopWorkbenchPaneChrome'
import { DeviceStatusPrompt } from './DeviceStatusPrompt'
import {
  bindQuestionTargets,
  pendingRequestUserInputPayloads,
  pendingRequestUserInputResponses,
} from './requestUserInputOverlay'
import { requestOpenCloudDeviceSettings } from './workbenchShellEvents'

// Only the header depends on transcript hydration. Keep the editor and its
// toolbar independent of the visibility changes around a history read.
const TranscriptLoading = createContext(false)

export function ComposerContextHeader({ children }: { children: ReactNode }) {
  const loading = useContext(TranscriptLoading)
  return (
    <div
      className={cn(
        'flex min-w-0 items-center justify-between gap-1 [container-type:inline-size]',
        loading && 'invisible'
      )}
      inert={loading}
    >
      {children}
    </div>
  )
}

export function DesktopConversationComposerContext({
  model,
  showSequenceDuringApproval,
  children,
}: {
  model: DesktopWorkbenchPaneRenderModel
  showSequenceDuringApproval: boolean
  children: ReactNode
}) {
  const {
    showConversationDeviceBanner,
    activeDevice,
    noStandaloneCompatibleDevice,
    pendingRequestUserInput,
    eventSubscriptionScope,
    refreshCurrentEventSubscription,
    cancelCurrentEventSubscription,
    eventCancellationUnsupported,
    activeDeviceUnavailable,
    pauseCurrentGoal,
    resumeCurrentGoal,
    clearCurrentGoal,
    paneIsBusy,
    composerDisabled,
    workbenchVisible,
    workspaceTargets: { activeDeviceId },
    paneContext: {
      devices,
      upgradingDevices,
      upgradeDevice,
      currentRuntimeTask,
      paneSession,
      deviceApi,
      connectionEventSubscriptions,
      runtimeTaskSummary,
      paneVisible,
    },
  } = model
  const paneMessages = paneSession.messages
  return (
    <>
      {showConversationDeviceBanner ? (
        <ConversationDeviceOfflineBanner
          device={activeDevice}
          deviceId={activeDeviceId}
          className="mb-2"
        />
      ) : (
        <DeviceStatusPrompt
          devices={devices}
          upgradingDevices={upgradingDevices}
          onUpgradeDevice={upgradeDevice}
          onOpenCloudDeviceSettings={requestOpenCloudDeviceSettings}
          activeDeviceId={activeDeviceId}
          requiresOnlineCompatibleDevice={noStandaloneCompatibleDevice}
          hideAvailableUpdates
          className="mb-2"
        />
      )}
      {paneVisible && workbenchVisible && paneSession.persistentTiming && (
        <PersistentWorkingTimer timing={paneSession.persistentTiming} />
      )}
      <RequestUserInputComposer
        payload={pendingRequestUserInput}
        source={currentRuntimeTask}
        showComposerWhilePending={showSequenceDuringApproval}
        questionContext={
          <ConversationEventContext
            integrated
            goal={paneSession.goal}
            goalDraftActive={paneSession.goalDraftActive}
            continuing={paneSession.goalContinuing}
            executionStatus={paneSession.goalExecutionStatus}
            eventSubscriptionScope={eventSubscriptionScope}
            showLocalGitSettings={activeDevice?.device_type === 'local'}
            onRefreshEventSubscription={refreshCurrentEventSubscription}
            onCancelEventSubscription={cancelCurrentEventSubscription}
            eventCancellationUnsupported={eventCancellationUnsupported}
            eventCancellationUnavailable={activeDeviceUnavailable || !deviceApi}
            subscriptions={connectionEventSubscriptions}
            interactionStatus={runtimeTaskSummary?.interactionStatus}
            onEditGoal={paneSession.editCurrentGoal}
            onPauseGoal={pauseCurrentGoal}
            onResumeGoal={resumeCurrentGoal}
            onClearGoal={clearCurrentGoal}
          />
        }
        renderQuestion={onCollapse =>
          pendingRequestUserInput ? (
            <RequestUserInputCard
              key={requestUserInputPayloadKey(pendingRequestUserInput) ?? 'implementation-plan'}
              payload={pendingRequestUserInput}
              source={currentRuntimeTask}
              messages={paneMessages}
              onCollapse={onCollapse}
              onPauseResponse={
                paneIsBusy &&
                currentRuntimeTask &&
                !composerDisabled &&
                paneVisible &&
                workbenchVisible
                  ? paneSession.pauseCurrentResponse
                  : undefined
              }
              onSkip={() =>
                paneSession.skipRequestUserInput(
                  pendingRequestUserInputPayloads(
                    paneMessages,
                    paneSession.answeredRequestUserInputIds
                  )
                )
              }
              onSubmit={response => {
                const isImplementationPlanRequest =
                  isImplementationPlanRequestUserInput(pendingRequestUserInput)
                const shouldImplementPlan =
                  isImplementationPlanRequest && isImplementationPlanConfirmationResponse(response)
                return paneSession.sendRequestUserInputResponse(
                  bindQuestionTargets(pendingRequestUserInput, response),
                  {
                    requestUserInputResponses: pendingRequestUserInputResponses(
                      response,
                      paneMessages,
                      paneSession.answeredRequestUserInputIds
                    ),
                    appendUserMessage: isImplementationPlanRequest,
                    forceDefaultCollaborationMode: shouldImplementPlan,
                  }
                )
              }}
              onIgnore={() =>
                paneSession.ignoreRequestUserInput(
                  pendingRequestUserInputPayloads(
                    paneMessages,
                    paneSession.answeredRequestUserInputIds
                  )
                )
              }
            />
          ) : null
        }
      >
        <TranscriptLoading.Provider value={paneSession.transcriptLoading}>
          {children}
        </TranscriptLoading.Provider>
      </RequestUserInputComposer>
    </>
  )
}
