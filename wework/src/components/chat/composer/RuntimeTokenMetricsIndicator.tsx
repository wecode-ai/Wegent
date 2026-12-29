import { RuntimeTokenMetricsIndicator as SharedRuntimeTokenMetricsIndicator } from '@wegent/collaboration/composer/RuntimeTokenMetricsIndicator'
import type { RuntimeTokenMetricsIndicatorProps } from '@wegent/collaboration/composer/RuntimeTokenMetricsIndicator'
import { createCollaborationTranslator } from '@wegent/collaboration'
import { useTranslation } from '@/hooks/useTranslation'
import { memo, useCallback, useMemo, useSyncExternalStore } from 'react'
import {
  getRuntimeTokenMetrics,
  subscribeRuntimeTokenMetrics,
} from '@wegent/chat-core/runtime-token-metrics'
import type { RuntimeTaskAddress } from '@/types/api'

export const RuntimeTokenMetricsIndicator = memo(function RuntimeTokenMetricsIndicator({
  address,
  ...props
}: Omit<RuntimeTokenMetricsIndicatorProps, 'translate' | 'snapshot'> & {
  address: RuntimeTaskAddress | null | undefined
}) {
  const { i18n } = useTranslation('common')
  const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en'
  const translate = useMemo(() => createCollaborationTranslator(locale), [locale])
  const addressKey = address ? [address.deviceId, address.taskId].join(':') : ''
  // Runtime stream projections replace the address object frequently. The task
  // identity, not object identity, determines which metrics belong here.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableAddress = useMemo(() => address, [addressKey])
  const subscribe = useCallback(
    (listener: () => void) => subscribeRuntimeTokenMetrics(stableAddress, listener),
    [stableAddress]
  )
  const readSnapshot = useCallback(() => getRuntimeTokenMetrics(stableAddress), [stableAddress])
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readSnapshot)
  if (!snapshot) return null
  return <SharedRuntimeTokenMetricsIndicator {...props} snapshot={snapshot} translate={translate} />
})
