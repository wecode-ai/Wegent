import { useMemo, type ReactNode } from 'react'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import { PredictionContribution } from './PredictionContribution'

import { PredictionWindowContext } from './predictionWindowContext'

export function ReplyPredictionCoordinator({
  services,
  store,
  children,
}: {
  services: WorkbenchServices
  store: RuntimeTaskLifecycleStore
  children: ReactNode
}) {
  const owner = useMemo(() => ({ api: services.replyPredictionApi, store }), [services, store])
  return (
    <PredictionWindowContext.Provider value={owner}>
      <PredictionContribution props={{ scope: 'window' }} />
      {children}
    </PredictionWindowContext.Provider>
  )
}
