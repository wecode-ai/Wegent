import { useAppPreferencesState } from '@/features/app-preferences/useAppPreferencesState'
import { ExperienceErrorBoundary } from '@/components/common/ExperienceErrorBoundary'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'

/** Optional prediction modules must leave the surrounding editor and window usable on failure. */
export function PredictionContribution({ props }: { props: object }) {
  const preferences = useAppPreferencesState()
  if (!preferences?.loaded || !preferences.preferences.replyPredictionsEnabled) return null
  return (
    <ExperienceErrorBoundary fallback={null}>
      <DshContributionSlotSurface slot={WEWORK_DSH_SLOTS.composerPrediction} props={props} />
    </ExperienceErrorBoundary>
  )
}
