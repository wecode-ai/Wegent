'use client'

// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Subscription creation/edit form component.
 * Refactored to use sub-components for better maintainability.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { Copy, Check, Terminal, AlertTriangle } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { deviceApis, type DeviceInfo } from '@/apis/devices'
import { subscriptionApis } from '@/apis/subscription'
import { teamApis } from '@/apis/team'
import { modelApis, UnifiedModel } from '@/apis/models'
import { userApis } from '@/apis/user'
import { fetchUnifiedSkillsList, type UnifiedSkill } from '@/apis/skills'
import { filterVisibleSkills } from '@/utils/skillVisibility'
import type { Team, GitRepoInfo, GitBranch, SearchUser } from '@/types/api'
import type {
  NotificationChannelBindingConfig,
  NotificationChannelInfo,
  NotificationLevel,
  NotificationWebhook,
  Subscription,
  SubscriptionBindingUpdatePayload,
  SubscriptionCreateRequest,
  SubscriptionExecutionTarget,
  SubscriptionGroupInfoPayload,
  SubscriptionKnowledgeBaseRef,
  SubscriptionSkillRef,
  SubscriptionTaskType,
  SubscriptionTriggerType,
  SubscriptionUpdateRequest,
  SubscriptionVisibility,
} from '@/types/subscription'
import { toast } from 'sonner'
import { getCompatibleProviderFromAgentType } from '@/utils/modelCompatibility'
import type { CompatibleProvider } from '@/utils/modelCompatibility'
import { useSocket } from '@/contexts/SocketContext'
import {
  SendAreaSection,
  BasicInfoSection,
  SubscriptionOptionsSection,
  NotificationSection,
  type SubscriptionModel,
  validateIntervalTrigger,
} from './subscription-form'
import { filterSubscriptionTeamsByExecutionTarget } from './subscription-form/team-selection'
import {
  getPreferredDevice,
  sortDevicesForSelection,
  subscriptionDeviceType,
} from './subscription-form/device-selection'
import {
  bindingEventDisposition,
  bindingScopeForChannel,
  getChannelBindingConflictSnapshot,
  isSubscriptionEventForForm,
  isCurrentBindingOperation,
  mergeBindingNotificationSettingsSnapshot,
  selectLatestNotificationSettingsSnapshot,
  shouldApplyBindingCancellation,
  shouldBlockDeveloperSettingsSave,
  type NotificationSettingsSnapshot,
  type NotificationSettingsSnapshotInput,
  waitForPendingBindingOperations,
} from './subscription-form/binding-feedback'

const resolveGitType = (gitDomain?: string): GitRepoInfo['type'] => {
  if (!gitDomain) return 'github'
  if (gitDomain.includes('gitlab')) return 'gitlab'
  if (gitDomain.includes('gitee')) return 'gitee'
  if (gitDomain.endsWith('github.com')) return 'github'
  return 'github'
}

const buildRepoInfoFromSubscription = (subscription: Subscription): GitRepoInfo | null => {
  if (!subscription.git_repo) return null
  const gitDomain = subscription.git_domain || 'github.com'
  const repoName = subscription.git_repo.split('/').pop() || subscription.git_repo

  return {
    git_repo_id: subscription.git_repo_id ?? 0,
    name: repoName,
    git_repo: subscription.git_repo,
    git_url: `https://${gitDomain}/${subscription.git_repo}.git`,
    git_domain: gitDomain,
    private: false,
    type: resolveGitType(gitDomain),
  }
}

/**
 * Webhook API Usage Section Component
 * Shows API endpoint, secret, and example curl command for webhook-type subscriptions
 */
function WebhookApiSection({ subscription }: { subscription: Subscription }) {
  const { t } = useTranslation('feed')
  const [copiedField, setCopiedField] = useState<string | null>(null)

  const baseUrl = typeof window !== 'undefined' ? window.location.origin : ''
  const fullWebhookUrl = `${baseUrl}${subscription.webhook_url}`

  const handleCopy = async (text: string, field: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedField(field)
      setTimeout(() => setCopiedField(null), 2000)
    } catch (error) {
      console.error('Failed to copy:', error)
    }
  }

  // Generate curl example
  const curlExample = subscription.webhook_secret
    ? `# ${t('webhook_with_signature')}
SECRET="${subscription.webhook_secret}"
BODY='{"key": "value"}'
SIGNATURE=$(echo -n "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | cut -d' ' -f2)

curl -X POST "${fullWebhookUrl}" \\
  -H "Content-Type: application/json" \\
  -H "X-Webhook-Signature: sha256=$SIGNATURE" \\
  -d "$BODY"`
    : `# ${t('webhook_without_signature')}
curl -X POST "${fullWebhookUrl}" \\
  -H "Content-Type: application/json" \\
  -d '{"key": "value"}'`

  return (
    <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-950/30 p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Terminal className="h-4 w-4 text-blue-600 dark:text-blue-400" />
        <span className="text-sm font-medium text-blue-700 dark:text-blue-300">
          {t('webhook_api_usage')}
        </span>
      </div>

      {/* Webhook URL */}
      <div className="space-y-1.5">
        <Label className="text-xs text-text-muted">{t('webhook_endpoint')}</Label>
        <div className="flex items-center gap-2">
          <code className="flex-1 text-xs bg-background px-3 py-2 rounded border border-border font-mono truncate">
            {fullWebhookUrl}
          </code>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="h-8 w-8 shrink-0"
            onClick={() => handleCopy(fullWebhookUrl, 'url')}
          >
            {copiedField === 'url' ? (
              <Check className="h-3.5 w-3.5 text-green-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      </div>

      {/* Webhook Secret */}
      {subscription.webhook_secret && (
        <div className="space-y-1.5">
          <Label className="text-xs text-text-muted">{t('webhook_secret_label')}</Label>
          <div className="flex items-center gap-2">
            <code className="flex-1 text-xs bg-background px-3 py-2 rounded border border-border font-mono truncate">
              {subscription.webhook_secret}
            </code>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-8 w-8 shrink-0"
              onClick={() => handleCopy(subscription.webhook_secret!, 'secret')}
            >
              {copiedField === 'secret' ? (
                <Check className="h-3.5 w-3.5 text-green-500" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
          <p className="text-xs text-text-muted">{t('webhook_secret_hint')}</p>
        </div>
      )}

      {/* Curl Example */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="text-xs text-text-muted">{t('webhook_curl_example')}</Label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => handleCopy(curlExample, 'curl')}
          >
            {copiedField === 'curl' ? (
              <>
                <Check className="h-3 w-3 mr-1 text-green-500" />
                {t('common:actions.copied')}
              </>
            ) : (
              <>
                <Copy className="h-3 w-3 mr-1" />
                {t('common:actions.copy')}
              </>
            )}
          </Button>
        </div>
        <pre className="text-xs bg-background p-3 rounded border border-border font-mono overflow-x-auto whitespace-pre">
          {curlExample}
        </pre>
      </div>

      {/* Payload hint */}
      <p className="text-xs text-text-muted">{t('webhook_payload_hint')}</p>
    </div>
  )
}

interface SubscriptionFormProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  subscription?: Subscription | null
  onSuccess: () => void
  /** Initial form data for prefilling (from scheme URL or other sources) */
  initialData?: Partial<{
    displayName: string
    description: string
    taskType: SubscriptionTaskType
    triggerType: SubscriptionTriggerType
    triggerConfig: Record<string, unknown>
    promptTemplate: string
    retryCount: number
    timeoutSeconds: number
    enabled: boolean
    preserveHistory: boolean
    visibility: SubscriptionVisibility
    executionTarget: SubscriptionExecutionTarget
  }>
}

// Get user's local timezone (e.g., 'Asia/Shanghai', 'America/New_York')
const getUserTimezone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return 'UTC'
  }
}

const defaultTriggerConfig: Record<SubscriptionTriggerType, Record<string, unknown>> = {
  cron: { expression: '0 9 * * *', timezone: getUserTimezone() },
  interval: { value: 1, unit: 'hours' },
  one_time: { execute_at: new Date().toISOString() },
  event: { event_type: 'webhook' },
}

const normalizeExecutionTarget = (
  target?: Partial<SubscriptionExecutionTarget>
): SubscriptionExecutionTarget => ({
  type: target?.type || 'managed',
  ...(target?.device_id ? { device_id: target.device_id } : {}),
})

/**
 * Create or edit a subscription.
 *
 * On update, the payload always sends the current `knowledge_base_refs`,
 * `skill_refs`, and `notification_webhooks` arrays so that clearing all
 * items is persisted (an omitted field would keep the old values).
 */
export function SubscriptionForm({
  open,
  onOpenChange,
  subscription,
  onSuccess,
  initialData,
}: SubscriptionFormProps) {
  const { t } = useTranslation('feed')
  const { socket } = useSocket()
  const isEditing = !!subscription
  const isRental = subscription?.is_rental ?? false
  const subscriptionId = subscription?.id
  const createdSubscriptionRef = useRef<Subscription | null>(null)
  const activeSubscriptionId = subscriptionId ?? createdSubscriptionRef.current?.id

  useEffect(() => {
    if (!open) {
      createdSubscriptionRef.current = null
    }
  }, [open])

  // Form state
  const [displayName, setDisplayName] = useState(initialData?.displayName || '')
  const [description, setDescription] = useState(initialData?.description || '')
  const [taskType, setTaskType] = useState<SubscriptionTaskType>(
    initialData?.taskType || 'collection'
  )
  const [triggerType, setTriggerType] = useState<SubscriptionTriggerType>(
    initialData?.triggerType || 'cron'
  )
  const [triggerConfig, setTriggerConfig] = useState<Record<string, unknown>>(
    initialData?.triggerConfig || defaultTriggerConfig.cron
  )
  const [teamId, setTeamId] = useState<number | null>(null)
  const [promptTemplate, setPromptTemplate] = useState(initialData?.promptTemplate || '')
  const [retryCount, setRetryCount] = useState(initialData?.retryCount ?? 0)
  const [timeoutSeconds, setTimeoutSeconds] = useState(initialData?.timeoutSeconds ?? 600)
  const [enabled, setEnabled] = useState(initialData?.enabled ?? true)
  const [executionTarget, setExecutionTarget] = useState<SubscriptionExecutionTarget>(
    normalizeExecutionTarget(initialData?.executionTarget)
  )
  const [preserveHistory, setPreserveHistory] = useState(initialData?.preserveHistory ?? false)
  const [historyMessageCount, setHistoryMessageCount] = useState(10)
  const [visibility, setVisibility] = useState<SubscriptionVisibility>(
    initialData?.visibility || 'private'
  )
  const [marketWhitelistUsers, setMarketWhitelistUsers] = useState<SearchUser[]>([])
  const [availableDevices, setAvailableDevices] = useState<DeviceInfo[]>([])
  const [devicesLoading, setDevicesLoading] = useState(false)

  // Expiration state
  const [expirationType, setExpirationType] = useState<'none' | 'fixed_date' | 'duration_days'>(
    'none'
  )
  const [expirationDate, setExpirationDate] = useState<Date | undefined>(undefined)
  const [durationDays, setDurationDays] = useState<number>(30)

  // Knowledge base selection state
  const [knowledgeBaseRefs, setKnowledgeBaseRefs] = useState<SubscriptionKnowledgeBaseRef[]>([])

  // Skills selection state
  const [skillRefs, setSkillRefs] = useState<SubscriptionSkillRef[]>([])
  const [availableSkills, setAvailableSkills] = useState<UnifiedSkill[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)

  // Model selection state
  const [selectedModel, setSelectedModel] = useState<SubscriptionModel | null>(null)
  const [models, setModels] = useState<SubscriptionModel[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)

  // Repository/Branch state for code-type teams
  const [selectedRepo, setSelectedRepo] = useState<GitRepoInfo | null>(null)
  const [selectedBranch, setSelectedBranch] = useState<GitBranch | null>(null)

  // Teams for selection
  const [teams, setTeams] = useState<Team[]>([])
  const [teamsLoading, setTeamsLoading] = useState(false)
  const [teamsLoaded, setTeamsLoaded] = useState(false)

  // Submit state
  const [submitting, setSubmitting] = useState(false)

  // Developer notification settings state
  const [devNotificationLevel, setDevNotificationLevelState] = useState<NotificationLevel>('notify')
  const [devNotificationChannels, setDevNotificationChannelsState] = useState<number[]>([])
  const notificationLevelRef = useRef<NotificationLevel>('notify')
  const notificationChannelsRef = useRef<number[]>([])
  const developerSettingsBaselineRef = useRef<NotificationSettingsSnapshot | null>(null)
  const [devAvailableChannels, setDevAvailableChannels] = useState<NotificationChannelInfo[]>([])
  const [channelBindingConfigs, setChannelBindingConfigsState] = useState<
    NotificationChannelBindingConfig[]
  >([])
  const channelBindingConfigsRef = useRef<NotificationChannelBindingConfig[]>([])
  const channelBindingConfigsByChannelRef = useRef<Map<number, NotificationChannelBindingConfig>>(
    new Map()
  )
  const channelBindingRevisionRef = useRef<number | undefined>(undefined)
  const developerSettingsSnapshotLoadedRef = useRef(false)
  const pendingBindingOperationsRef = useRef<Set<Promise<unknown>>>(new Set())
  const bindingSessionScopesRef = useRef<Map<number, number | null>>(new Map())
  const bindingSessionTokensRef = useRef<Map<number, symbol>>(new Map())
  const bindingSessionIdsRef = useRef<Map<number, string>>(new Map())
  const bufferedGroupConfirmationsRef = useRef<
    Map<number, Map<string, SubscriptionGroupInfoPayload>>
  >(new Map())
  const bufferedBindingUpdatesRef = useRef<
    Map<number, Map<string, SubscriptionBindingUpdatePayload>>
  >(new Map())
  const [bindingWaitingState, setBindingWaitingState] = useState<Record<number, boolean>>({})
  const [devSettingsLoading, setDevSettingsLoading] = useState(false)

  // Notification webhooks state
  const [notificationWebhooks, setNotificationWebhooks] = useState<NotificationWebhook[]>([])

  const setDevNotificationLevel = useCallback((value: NotificationLevel) => {
    notificationLevelRef.current = value
    setDevNotificationLevelState(value)
  }, [])

  const setDevNotificationChannels = useCallback((update: SetStateAction<number[]>) => {
    const next = typeof update === 'function' ? update(notificationChannelsRef.current) : update
    notificationChannelsRef.current = next
    setDevNotificationChannelsState(next)
  }, [])

  const setChannelBindingConfigs = useCallback(
    (update: SetStateAction<NotificationChannelBindingConfig[]>) => {
      const next = typeof update === 'function' ? update(channelBindingConfigsRef.current) : update
      channelBindingConfigsRef.current = next
      channelBindingConfigsByChannelRef.current = new Map(
        next.map(config => [config.channel_id, config])
      )
      setChannelBindingConfigsState(next)
    },
    []
  )

  const trackBindingOperation = useCallback(<T,>(operation: Promise<T>): Promise<T> => {
    pendingBindingOperationsRef.current.add(operation)
    const settle = () => pendingBindingOperationsRef.current.delete(operation)
    void operation.then(settle, settle)
    return operation
  }, [])

  const clearBindingAttemptRefs = useCallback((channelId: number) => {
    bindingSessionScopesRef.current.delete(channelId)
    bindingSessionTokensRef.current.delete(channelId)
    bindingSessionIdsRef.current.delete(channelId)
    bufferedGroupConfirmationsRef.current.delete(channelId)
    bufferedBindingUpdatesRef.current.delete(channelId)
  }, [])

  const updateChannelBinding = useCallback(
    (
      channelId: number,
      updater: (
        current: NotificationChannelBindingConfig | undefined
      ) => NotificationChannelBindingConfig | undefined
    ) => {
      const current = channelBindingConfigsByChannelRef.current.get(channelId)
      const updated = updater(current)
      if (updated === current) return

      const nextByChannel = new Map(channelBindingConfigsByChannelRef.current)
      if (updated) {
        nextByChannel.set(channelId, updated)
      } else {
        nextByChannel.delete(channelId)
      }
      const next = Array.from(nextByChannel.values())
      channelBindingConfigsByChannelRef.current = nextByChannel
      channelBindingConfigsRef.current = next
      setChannelBindingConfigsState(next)
    },
    []
  )

  const applyAuthoritativeNotificationSettingsSnapshot = useCallback(
    (incoming: NotificationSettingsSnapshotInput): boolean => {
      const snapshot = selectLatestNotificationSettingsSnapshot(
        channelBindingRevisionRef.current,
        incoming
      )
      if (!snapshot) return false

      setDevNotificationLevel(snapshot.notification_level)
      setDevNotificationChannels(snapshot.notification_channel_ids)
      setChannelBindingConfigs(snapshot.channel_binding_configs)
      developerSettingsBaselineRef.current = snapshot
      channelBindingRevisionRef.current = snapshot.channel_binding_revision
      developerSettingsSnapshotLoadedRef.current = true
      return true
    },
    [setChannelBindingConfigs, setDevNotificationChannels, setDevNotificationLevel]
  )

  const applyBindingNotificationSettingsSnapshot = useCallback(
    (incoming: NotificationSettingsSnapshotInput): 'applied' | 'conflict' | 'stale' | 'missing' => {
      const completeSnapshot =
        Boolean(incoming.notification_level) &&
        Array.isArray(incoming.notification_channel_ids) &&
        Array.isArray(incoming.channel_binding_configs) &&
        incoming.channel_binding_revision !== undefined
      const snapshot = selectLatestNotificationSettingsSnapshot(
        channelBindingRevisionRef.current,
        incoming
      )
      if (!snapshot) return completeSnapshot ? 'stale' : 'missing'

      const merged = mergeBindingNotificationSettingsSnapshot({
        baseline: developerSettingsBaselineRef.current,
        local: {
          notification_level: notificationLevelRef.current,
          notification_channel_ids: notificationChannelsRef.current,
          channel_binding_configs: channelBindingConfigsRef.current,
        },
        incoming: snapshot,
      })
      if (merged.status === 'conflict') return 'conflict'

      setDevNotificationLevel(merged.snapshot.notification_level)
      setDevNotificationChannels(merged.snapshot.notification_channel_ids)
      setChannelBindingConfigs(merged.snapshot.channel_binding_configs)
      developerSettingsBaselineRef.current = snapshot
      channelBindingRevisionRef.current = merged.snapshot.channel_binding_revision
      developerSettingsSnapshotLoadedRef.current = true
      return 'applied'
    },
    [setChannelBindingConfigs, setDevNotificationChannels, setDevNotificationLevel]
  )

  const applyGroupConfirmation = useCallback(
    (payload: SubscriptionGroupInfoPayload) => {
      const snapshotResult = applyBindingNotificationSettingsSnapshot({
        notification_level: payload.notification_level,
        notification_channel_ids: payload.notification_channel_ids,
        channel_binding_configs: payload.channel_binding_configs,
        channel_binding_revision: payload.channel_binding_revision,
      })
      if (snapshotResult === 'missing') {
        updateChannelBinding(payload.channel_id, current => {
          if (!current) {
            return {
              channel_id: payload.channel_id,
              bind_private: true,
              bind_group: true,
              group_conversation_id: payload.group_conversation_id,
              group_name: payload.group_name,
            }
          }
          if (current.group_conversation_id === payload.group_conversation_id) {
            return current
          }
          return {
            ...current,
            group_conversation_id: payload.group_conversation_id,
            group_name: payload.group_name,
          }
        })
      }
      setBindingWaitingState(prev => ({ ...prev, [payload.channel_id]: false }))
    },
    [applyBindingNotificationSettingsSnapshot, updateChannelBinding]
  )

  const applyBindingUpdate = useCallback(
    (payload: SubscriptionBindingUpdatePayload) => {
      applyBindingNotificationSettingsSnapshot({
        notification_level: payload.notification_level,
        notification_channel_ids: payload.notification_channel_ids,
        channel_binding_configs: payload.channel_binding_configs,
        channel_binding_revision: payload.channel_binding_revision,
      })
      setDevAvailableChannels(prev =>
        prev.map(channel =>
          channel.id === payload.channel_id && payload.private_bound
            ? { ...channel, is_bound: true }
            : channel
        )
      )
      if (payload.completed) {
        clearBindingAttemptRefs(payload.channel_id)
        setBindingWaitingState(prev => ({ ...prev, [payload.channel_id]: false }))
        if (payload.group_bound) {
          toast.success(t('notification_settings.binding_success'))
        }
      }
    },
    [applyBindingNotificationSettingsSnapshot, clearBindingAttemptRefs, t]
  )

  // Load developer notification settings
  useEffect(() => {
    const loadDeveloperSettings = async () => {
      if (isRental) return

      setDevSettingsLoading(true)
      developerSettingsSnapshotLoadedRef.current = false
      try {
        if (isEditing && subscription) {
          channelBindingRevisionRef.current = undefined
          developerSettingsBaselineRef.current = null
          const response = await subscriptionApis.getDeveloperNotificationSettings(subscription.id)
          setDevAvailableChannels(response.available_channels || [])
          applyAuthoritativeNotificationSettingsSnapshot(response)
        } else {
          channelBindingRevisionRef.current = undefined
          developerSettingsBaselineRef.current = null
          applyAuthoritativeNotificationSettingsSnapshot({
            notification_level: 'notify',
            notification_channel_ids: [],
            channel_binding_configs: [],
            channel_binding_revision: 0,
          })
          try {
            // Use the new API to get available channels without requiring a subscription
            const availableChannels = await userApis.getAvailableChannels()
            setDevAvailableChannels(availableChannels || [])
            setChannelBindingConfigs([])
          } catch {
            setDevAvailableChannels([])
            setChannelBindingConfigs([])
          }
        }
      } catch (error) {
        console.error('Failed to load developer notification settings:', error)
      } finally {
        setDevSettingsLoading(false)
      }
    }

    if (open) {
      loadDeveloperSettings()
    }
  }, [
    applyAuthoritativeNotificationSettingsSnapshot,
    isEditing,
    setChannelBindingConfigs,
    subscription,
    isRental,
    open,
  ])

  const selectableTeams = useMemo(
    () => filterSubscriptionTeamsByExecutionTarget(teams, executionTarget),
    [teams, executionTarget]
  )
  const shouldSelectManagedDefaultTeam =
    !isEditing &&
    !isRental &&
    normalizeExecutionTarget(initialData?.executionTarget).type === 'managed'

  // Load teams
  useEffect(() => {
    const loadTeams = async () => {
      setTeamsLoading(true)
      setTeamsLoaded(false)
      try {
        const response = await teamApis.getAllTeams()
        const loadedTeams = response.items || []
        setTeams(loadedTeams)

        if (shouldSelectManagedDefaultTeam && loadedTeams.length > 0) {
          try {
            const defaultTeams = await userApis.getDefaultTeams()
            const chatDefault = defaultTeams.chat
            if (chatDefault) {
              const managedTeams = filterSubscriptionTeamsByExecutionTarget(loadedTeams, {
                type: 'managed',
              })
              const matchedTeam = managedTeams.find(
                team =>
                  team.name === chatDefault.name &&
                  (team.namespace || 'default') === chatDefault.namespace
              )
              if (matchedTeam) {
                setTeamId(matchedTeam.id)
              }
            }
          } catch (error) {
            console.error('Failed to load default teams:', error)
          }
        }
      } catch (error) {
        console.error('Failed to load teams:', error)
      } finally {
        setTeamsLoaded(true)
        setTeamsLoading(false)
      }
    }
    if (open) {
      loadTeams()
    }
  }, [open, shouldSelectManagedDefaultTeam])

  // Load models
  useEffect(() => {
    const loadModels = async () => {
      setModelsLoading(true)
      try {
        const response = await modelApis.getUnifiedModels(undefined, false, 'all')
        const modelList: SubscriptionModel[] = (response.data || []).map((m: UnifiedModel) => ({
          name: m.name,
          displayName: m.displayName,
          provider: m.provider || undefined,
          modelId: m.modelId || undefined,
          capability: m.capability,
          type: m.type,
          modelGroup: m.modelGroup,
          modelSubGroup: m.modelSubGroup,
        }))
        setModels(modelList)
      } catch (error) {
        console.error('Failed to load models:', error)
        toast.error(t('common:errors.load_failed'))
      } finally {
        setModelsLoading(false)
      }
    }
    if (open) {
      loadModels()
    }
  }, [open, t])

  // Load skills
  // Load skills
  useEffect(() => {
    const loadSkills = async () => {
      setSkillsLoading(true)
      try {
        // Use scope='all' to include personal + group + public skills
        const response = await fetchUnifiedSkillsList({ scope: 'all' })
        setAvailableSkills(filterVisibleSkills(response))
      } catch (error) {
        console.error('Failed to load skills:', error)
      } finally {
        setSkillsLoading(false)
      }
    }
    if (open) {
      loadSkills()
    }
  }, [open])
  // Load devices
  useEffect(() => {
    const loadDevices = async () => {
      setDevicesLoading(true)
      try {
        const response = await deviceApis.getAllDevices()
        setAvailableDevices(response.items || [])
      } catch (error) {
        console.error('Failed to load devices:', error)
      } finally {
        setDevicesLoading(false)
      }
    }

    if (open) {
      loadDevices()
    }
  }, [open])

  // Auto-select device
  useEffect(() => {
    if (executionTarget.type === 'managed' || devicesLoading) {
      return
    }

    const matchedDevice = sortDevicesForSelection(availableDevices).find(
      device => device.device_id === executionTarget.device_id
    )
    if (matchedDevice && subscriptionDeviceType(matchedDevice)) {
      if (matchedDevice.device_type !== executionTarget.type) {
        setExecutionTarget({
          type: matchedDevice.device_type,
          device_id: matchedDevice.device_id,
        })
      }
      return
    }

    const preferredDevice = getPreferredDevice(availableDevices)
    if (!preferredDevice) {
      return
    }

    setExecutionTarget({
      type: preferredDevice.device_type,
      device_id: preferredDevice.device_id,
    })
  }, [availableDevices, devicesLoading, executionTarget])

  useEffect(() => {
    if (!teamId || !teamsLoaded || teamsLoading) return
    if (selectableTeams.some(team => team.id === teamId)) return

    setTeamId(null)
    setSelectedRepo(null)
    setSelectedBranch(null)
  }, [teamId, selectableTeams, teamsLoaded, teamsLoading])

  // Get selected team
  const selectedTeam = selectableTeams.find(t => t.id === teamId)

  // Check if selected team is code-type
  const isCodeTypeTeam =
    selectedTeam?.recommended_mode === 'code' || selectedTeam?.recommended_mode === 'both'

  // Check if selected team has model configured
  const teamHasModel = (() => {
    if (!selectedTeam?.bots || selectedTeam.bots.length === 0) {
      return false
    }
    return selectedTeam.bots.some(teamBot => {
      const agentConfig = teamBot.bot?.agent_config
      if (!agentConfig) return false
      return !!(agentConfig as Record<string, unknown>).bind_model
    })
  })()

  const compatibleProvider = getCompatibleProviderFromAgentType(selectedTeam?.agent_type)
  const selectableDevices = sortDevicesForSelection(availableDevices)
  const hasSelectableDevices = selectableDevices.length > 0

  // Determine if model selection is required
  const modelRequired = isRental ? !selectedModel : !teamHasModel && !selectedModel

  // Reset form when subscription changes
  useEffect(() => {
    if (subscription) {
      setDisplayName(subscription.display_name)
      setDescription(subscription.description || '')
      setTaskType(subscription.task_type)
      setTriggerType(subscription.trigger_type)
      setTriggerConfig(subscription.trigger_config)
      setTeamId(subscription.team_id)
      setPromptTemplate(subscription.prompt_template)
      setRetryCount(subscription.retry_count)
      setTimeoutSeconds(subscription.timeout_seconds || 600)
      setEnabled(subscription.enabled)
      setExecutionTarget(normalizeExecutionTarget(subscription.execution_target))
      setPreserveHistory(subscription.preserve_history || false)
      setHistoryMessageCount(subscription.history_message_count || 10)
      setVisibility(subscription.visibility || 'private')
      setMarketWhitelistUsers(
        (subscription.market_whitelist_user_ids || []).map(userId => ({
          id: userId,
          user_name: `ID: ${userId}`,
        }))
      )
      setKnowledgeBaseRefs(subscription.knowledge_base_refs || [])
      setSkillRefs(subscription.skill_refs || [])
      setNotificationWebhooks(subscription.notification_webhooks || [])
      const repoInfo = buildRepoInfoFromSubscription(subscription)
      setSelectedRepo(repoInfo)
      setSelectedBranch(
        repoInfo && subscription.branch_name
          ? {
              name: subscription.branch_name,
              protected: false,
              default: false,
            }
          : null
      )
      if (subscription.model_ref) {
        setSelectedModel({
          name: subscription.model_ref.name,
          displayName: subscription.model_ref.name,
        })
      } else {
        setSelectedModel(null)
      }
      // Restore expiration state from subscription
      if (subscription.expires_at) {
        setExpirationType('fixed_date')
        setExpirationDate(new Date(subscription.expires_at))
      } else {
        setExpirationType('none')
        setExpirationDate(undefined)
      }
      setDurationDays(30)
    } else {
      setDisplayName(initialData?.displayName || '')
      setDescription(initialData?.description || '')
      setTaskType(initialData?.taskType || 'collection')
      setTriggerType(initialData?.triggerType || 'cron')
      setTriggerConfig(
        initialData?.triggerConfig || defaultTriggerConfig[initialData?.triggerType || 'cron']
      )
      setTeamId(null)
      setPromptTemplate(initialData?.promptTemplate || '')
      setRetryCount(initialData?.retryCount ?? 0)
      setTimeoutSeconds(initialData?.timeoutSeconds ?? 600)
      setEnabled(initialData?.enabled ?? true)
      setExecutionTarget(normalizeExecutionTarget(initialData?.executionTarget))
      setPreserveHistory(initialData?.preserveHistory ?? false)
      setHistoryMessageCount(10)
      setVisibility(initialData?.visibility || 'private')
      setMarketWhitelistUsers([])
      setSelectedRepo(null)
      setSelectedBranch(null)
      setSelectedModel(null)
      setKnowledgeBaseRefs([])
      setSkillRefs([])
      setNotificationWebhooks([])
      // Reset expiration state
      setExpirationType('none')
      setExpirationDate(undefined)
      setDurationDays(30)
    }
  }, [subscription, open, initialData])

  useEffect(() => {
    const userIds = subscription?.market_whitelist_user_ids || []
    if (!open || userIds.length === 0) return

    let cancelled = false
    userApis
      .getUsersByIds(userIds)
      .then(response => {
        if (cancelled) return
        const usersById = new Map(response.users.map(user => [user.id, user]))
        setMarketWhitelistUsers(currentUsers =>
          currentUsers.map(user => usersById.get(user.id) || user)
        )
      })
      .catch(error => {
        console.error('Failed to resolve market whitelist users:', error)
      })

    return () => {
      cancelled = true
    }
  }, [open, subscription])

  // Update selected model display name when models load
  useEffect(() => {
    if (selectedModel && models.length > 0) {
      const foundModel = models.find(m => m.name === selectedModel.name)
      if (foundModel && foundModel.displayName !== selectedModel.displayName) {
        setSelectedModel(foundModel)
      }
    }
  }, [models, selectedModel])

  // Clear incompatible model selection when team changes
  useEffect(() => {
    if (!selectedModel || !compatibleProvider) return
    const matchedModel = models.find(model => model.name === selectedModel.name)
    const resolvedProvider = matchedModel?.provider || selectedModel.provider
    if (resolvedProvider && !compatibleProvider.includes(resolvedProvider as CompatibleProvider)) {
      setSelectedModel(null)
    }
  }, [compatibleProvider, models, selectedModel])

  // Handle team change - reset repo/branch when team changes
  const handleTeamChange = useCallback((newTeamId: number | null) => {
    setTeamId(newTeamId)
    setSelectedRepo(null)
    setSelectedBranch(null)
  }, [])

  // Handle submit
  const handleSubmit = useCallback(async () => {
    // Validation
    if (!displayName.trim()) {
      toast.error(t('validation_display_name_required'))
      return
    }

    if (executionTarget.type !== 'managed' && !executionTarget.device_id) {
      toast.error(t('validation_execution_target_device_required'))
      return
    }

    if (executionTarget.type !== 'managed' && !hasSelectableDevices) {
      toast.error(t('validation_execution_target_no_devices'))
      return
    }

    if (isRental) {
      if (!selectedModel) {
        toast.error(t('validation_model_required'))
        return
      }
    } else {
      if (!teamId) {
        toast.error(t('validation_team_required'))
        return
      }
      if (!promptTemplate.trim()) {
        toast.error(t('validation_prompt_required'))
        return
      }

      const team = selectableTeams.find(t => t.id === teamId)
      if (!team) {
        toast.error(t('validation_team_required'))
        return
      }

      const hasTeamModel = team.bots?.some(teamBot => {
        const agentConfig = teamBot.bot?.agent_config
        return agentConfig && !!(agentConfig as Record<string, unknown>).bind_model
      })

      if (!hasTeamModel && !selectedModel) {
        toast.error(t('validation_model_required'))
        return
      }
    }

    // Validate interval trigger minimum 20 minutes
    const intervalError = validateIntervalTrigger(triggerType, triggerConfig, t)
    if (intervalError) {
      toast.error(intervalError)
      return
    }

    setSubmitting(true)
    try {
      const bindingUpdatesSucceeded = await waitForPendingBindingOperations(
        pendingBindingOperationsRef.current
      )
      if (!bindingUpdatesSucceeded) {
        toast.error(t('save_failed'))
        return
      }

      const marketWhitelistUserIds = Array.from(new Set(marketWhitelistUsers.map(user => user.id)))
      const subscriptionToUpdate = subscription ?? createdSubscriptionRef.current
      if (
        shouldBlockDeveloperSettingsSave({
          notificationSettingsRequired: !isRental,
          hasPersistedSubscription: Boolean(subscriptionToUpdate),
          snapshotLoaded: developerSettingsSnapshotLoadedRef.current,
        })
      ) {
        toast.error(t('save_failed'))
        return
      }
      const currentChannelBindingConfigs = channelBindingConfigsRef.current

      if (subscriptionToUpdate) {
        const expectedChannelBindingRevision = channelBindingRevisionRef.current
        const updateData: SubscriptionUpdateRequest = {
          display_name: displayName,
          description: description || undefined,
          task_type: taskType,
          trigger_type: triggerType,
          trigger_config: triggerConfig,
          retry_count: retryCount,
          timeout_seconds: timeoutSeconds,
          enabled,
          execution_target: executionTarget,
          preserve_history: preserveHistory,
          history_message_count: preserveHistory ? historyMessageCount : undefined,
          ...(isRental
            ? {}
            : {
                team_id: teamId ?? undefined,
                prompt_template: promptTemplate,
                visibility,
                market_whitelist_user_ids: marketWhitelistUserIds,
              }),
          ...(!isRental &&
            selectedRepo && {
              git_repo: selectedRepo.git_repo,
              git_repo_id: selectedRepo.git_repo_id,
              git_domain: selectedRepo.git_domain,
              branch_name: selectedBranch?.name || 'main',
            }),
          model_ref: selectedModel ? { name: selectedModel.name, namespace: 'default' } : undefined,
          force_override_bot_model: !!selectedModel,
          // Always send these arrays on update so clearing all items persists
          // (undefined would be dropped from the request body and keep old values).
          knowledge_base_refs: knowledgeBaseRefs,
          skill_refs: skillRefs,
          notification_webhooks: notificationWebhooks,
          // Expiration settings
          ...(expirationType !== 'none' && {
            expires_at:
              expirationType === 'fixed_date' && expirationDate
                ? expirationDate.toISOString()
                : expirationType === 'duration_days'
                  ? new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString()
                  : undefined,
          }),
        }
        await subscriptionApis.updateSubscription(subscriptionToUpdate.id, updateData)

        if (!isRental) {
          const savedSettings = await subscriptionApis.updateDeveloperNotificationSettings(
            subscriptionToUpdate.id,
            {
              notification_level: notificationLevelRef.current,
              notification_channel_ids: notificationChannelsRef.current,
              channel_binding_configs: currentChannelBindingConfigs,
              expected_channel_binding_revision: expectedChannelBindingRevision,
            }
          )
          applyAuthoritativeNotificationSettingsSnapshot(savedSettings)
        }

        toast.success(isEditing ? t('update_success') : t('create_success'))
      } else {
        const createData: SubscriptionCreateRequest = {
          display_name: displayName,
          description: description || undefined,
          task_type: taskType,
          trigger_type: triggerType,
          trigger_config: triggerConfig,
          team_id: teamId!,
          prompt_template: promptTemplate,
          retry_count: retryCount,
          timeout_seconds: timeoutSeconds,
          enabled,
          execution_target: executionTarget,
          preserve_history: preserveHistory,
          history_message_count: preserveHistory ? historyMessageCount : undefined,
          visibility,
          market_whitelist_user_ids: marketWhitelistUserIds,
          ...(selectedRepo && {
            git_repo: selectedRepo.git_repo,
            git_repo_id: selectedRepo.git_repo_id,
            git_domain: selectedRepo.git_domain,
            branch_name: selectedBranch?.name || 'main',
          }),
          model_ref: selectedModel ? { name: selectedModel.name, namespace: 'default' } : undefined,
          force_override_bot_model: !!selectedModel,
          knowledge_base_refs: knowledgeBaseRefs.length > 0 ? knowledgeBaseRefs : undefined,
          skill_refs: skillRefs.length > 0 ? skillRefs : undefined,
          notification_webhooks: notificationWebhooks.length > 0 ? notificationWebhooks : undefined,
          // Expiration settings
          ...(expirationType !== 'none' && {
            expires_at:
              expirationType === 'fixed_date' && expirationDate
                ? expirationDate.toISOString()
                : expirationType === 'duration_days'
                  ? new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString()
                  : undefined,
          }),
        }
        const createdSubscription = await subscriptionApis.createSubscription(createData)
        createdSubscriptionRef.current = createdSubscription

        const createdSettings = await subscriptionApis.updateDeveloperNotificationSettings(
          createdSubscription.id,
          {
            notification_level: notificationLevelRef.current,
            notification_channel_ids: notificationChannelsRef.current,
            channel_binding_configs: currentChannelBindingConfigs,
            expected_channel_binding_revision: 0,
          }
        )
        applyAuthoritativeNotificationSettingsSnapshot(createdSettings)

        toast.success(t('create_success'))
      }
      onSuccess()
      onOpenChange(false)
    } catch (error: unknown) {
      console.error('Failed to save subscription:', error)
      const conflict = getChannelBindingConflictSnapshot(error)
      if (conflict) applyAuthoritativeNotificationSettingsSnapshot(conflict)
      toast.error(t('save_failed'))
    } finally {
      setSubmitting(false)
    }
  }, [
    displayName,
    description,
    taskType,
    triggerType,
    triggerConfig,
    teamId,
    promptTemplate,
    retryCount,
    timeoutSeconds,
    enabled,
    executionTarget,
    hasSelectableDevices,
    preserveHistory,
    historyMessageCount,
    visibility,
    marketWhitelistUsers,
    selectedRepo,
    selectedBranch,
    selectedModel,
    knowledgeBaseRefs,
    skillRefs,
    notificationWebhooks,
    isEditing,
    isRental,
    subscription,
    onSuccess,
    onOpenChange,
    t,
    selectableTeams,
    expirationType,
    expirationDate,
    durationDays,
    applyAuthoritativeNotificationSettingsSnapshot,
  ])

  const startBindingSession = useCallback(
    async (channelId: number, bindPrivate: boolean, bindGroup: boolean) => {
      const previousGroupId =
        channelBindingConfigsByChannelRef.current.get(channelId)?.group_conversation_id
      const sessionToken = Symbol(channelId)
      bindingSessionScopesRef.current.set(channelId, activeSubscriptionId ?? null)
      bindingSessionTokensRef.current.set(channelId, sessionToken)
      bindingSessionIdsRef.current.delete(channelId)
      bufferedGroupConfirmationsRef.current.delete(channelId)
      bufferedBindingUpdatesRef.current.delete(channelId)

      const operation = (async () => {
        try {
          const response = await subscriptionApis.startDeveloperBindingSession(
            activeSubscriptionId || null,
            {
              channel_id: channelId,
              bind_private: bindPrivate,
              bind_group: bindGroup,
            }
          )
          if (
            !isCurrentBindingOperation(bindingSessionTokensRef.current.get(channelId), sessionToken)
          ) {
            return
          }
          applyBindingNotificationSettingsSnapshot({
            notification_level: response.notification_level,
            notification_channel_ids: response.notification_channel_ids,
            channel_binding_configs: response.channel_binding_configs,
            channel_binding_revision: response.channel_binding_revision,
          })
          if (response.session_id) {
            bindingSessionIdsRef.current.set(channelId, response.session_id)
          }

          const bufferedGroup = response.session_id
            ? bufferedGroupConfirmationsRef.current.get(channelId)?.get(response.session_id)
            : undefined
          const groupDisposition = bindingEventDisposition(
            bufferedGroup?.session_id,
            response.session_id,
            true
          )
          if (bufferedGroup && groupDisposition === 'apply') {
            applyGroupConfirmation(bufferedGroup)
          } else if (bindGroup) {
            bufferedGroupConfirmationsRef.current.delete(channelId)
            updateChannelBinding(channelId, current =>
              current && current.group_conversation_id === previousGroupId
                ? {
                    ...current,
                    group_conversation_id: undefined,
                    group_name: undefined,
                  }
                : current
            )
          }

          const bufferedUpdate = response.session_id
            ? bufferedBindingUpdatesRef.current.get(channelId)?.get(response.session_id)
            : undefined
          let completedPrivateBinding = false
          if (
            bufferedUpdate &&
            bindingEventDisposition(bufferedUpdate.session_id, response.session_id, true) ===
              'apply'
          ) {
            applyBindingUpdate(bufferedUpdate)
            completedPrivateBinding = bufferedUpdate.completed && !bufferedUpdate.group_bound
          }

          if (!completedPrivateBinding && (!bufferedGroup || groupDisposition !== 'apply')) {
            setBindingWaitingState(prev => ({ ...prev, [channelId]: true }))
          }
        } catch (error) {
          if (bindingSessionTokensRef.current.get(channelId) === sessionToken) {
            clearBindingAttemptRefs(channelId)
          }
          throw error
        }
      })()
      return trackBindingOperation(operation)
    },
    [
      activeSubscriptionId,
      applyBindingNotificationSettingsSnapshot,
      applyBindingUpdate,
      applyGroupConfirmation,
      clearBindingAttemptRefs,
      trackBindingOperation,
      updateChannelBinding,
    ]
  )

  const cancelBindingSession = useCallback(
    async (channelId: number, clearGroupBinding = false) => {
      const sessionToken = bindingSessionTokensRef.current.get(channelId)
      const operation = (async () => {
        const response = await subscriptionApis.cancelDeveloperBindingSession(
          activeSubscriptionId || null,
          {
            channel_id: channelId,
            session_id: bindingSessionIdsRef.current.get(channelId),
            clear_group_binding: clearGroupBinding,
          }
        )
        if (
          !isCurrentBindingOperation(bindingSessionTokensRef.current.get(channelId), sessionToken)
        ) {
          return false
        }
        applyBindingNotificationSettingsSnapshot({
          notification_level: response.notification_level,
          notification_channel_ids: response.notification_channel_ids,
          channel_binding_configs: response.channel_binding_configs,
          channel_binding_revision: response.channel_binding_revision,
        })
        const stillCurrent = shouldApplyBindingCancellation(
          bindingSessionTokensRef.current.get(channelId),
          sessionToken,
          response.applied,
          clearGroupBinding,
          Boolean(activeSubscriptionId)
        )
        if (!stillCurrent) {
          clearBindingAttemptRefs(channelId)
          setBindingWaitingState(prev => ({ ...prev, [channelId]: false }))
          return false
        }

        if (clearGroupBinding) {
          updateChannelBinding(channelId, current =>
            current
              ? {
                  ...current,
                  bind_group: false,
                  group_conversation_id: undefined,
                  group_name: undefined,
                }
              : {
                  channel_id: channelId,
                  bind_private: true,
                  bind_group: false,
                }
          )
        }
        clearBindingAttemptRefs(channelId)
        setBindingWaitingState(prev => ({ ...prev, [channelId]: false }))
        return true
      })()
      const tracked = trackBindingOperation(operation)
      return tracked
    },
    [
      activeSubscriptionId,
      applyBindingNotificationSettingsSnapshot,
      clearBindingAttemptRefs,
      trackBindingOperation,
      updateChannelBinding,
    ]
  )

  // Listen for group info received event from WebSocket
  useEffect(() => {
    if (!socket) return

    const bindingScopeFor = (channelId: number) =>
      bindingScopeForChannel(bindingSessionScopesRef.current, channelId, activeSubscriptionId)

    const bindingUpdateHandler = (payload: SubscriptionBindingUpdatePayload) => {
      if (
        !isSubscriptionEventForForm(payload.subscription_id, bindingScopeFor(payload.channel_id))
      ) {
        return
      }
      const disposition = bindingEventDisposition(
        payload.session_id,
        bindingSessionIdsRef.current.get(payload.channel_id),
        bindingSessionTokensRef.current.has(payload.channel_id)
      )
      if (disposition === 'buffer') {
        const sessionId = payload.session_id
        if (sessionId) {
          const buffered =
            bufferedBindingUpdatesRef.current.get(payload.channel_id) ??
            new Map<string, SubscriptionBindingUpdatePayload>()
          buffered.set(sessionId, payload)
          bufferedBindingUpdatesRef.current.set(payload.channel_id, buffered)
        }
      } else if (disposition === 'apply') {
        applyBindingUpdate(payload)
      }
    }

    const handler = (payload: SubscriptionGroupInfoPayload) => {
      if (
        !isSubscriptionEventForForm(payload.subscription_id, bindingScopeFor(payload.channel_id))
      ) {
        return
      }
      const disposition = bindingEventDisposition(
        payload.session_id,
        bindingSessionIdsRef.current.get(payload.channel_id),
        bindingSessionTokensRef.current.has(payload.channel_id)
      )
      if (disposition === 'buffer') {
        const sessionId = payload.session_id
        if (sessionId) {
          const buffered =
            bufferedGroupConfirmationsRef.current.get(payload.channel_id) ??
            new Map<string, SubscriptionGroupInfoPayload>()
          buffered.set(sessionId, payload)
          bufferedGroupConfirmationsRef.current.set(payload.channel_id, buffered)
        }
      } else if (disposition === 'apply') {
        applyGroupConfirmation(payload)
      }
    }

    socket.on('subscription:group_binding_updated', bindingUpdateHandler)
    socket.on('subscription:group_info_received', handler)
    return () => {
      socket.off('subscription:group_binding_updated', bindingUpdateHandler)
      socket.off('subscription:group_info_received', handler)
    }
  }, [activeSubscriptionId, applyBindingUpdate, applyGroupConfirmation, socket])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader className="pb-4 border-b border-border">
          <DialogTitle className="text-xl">
            {isEditing ? t('edit_subscription') : t('create_subscription')}
          </DialogTitle>
          <DialogDescription>
            {isEditing ? t('edit_subscription_desc') : t('create_subscription_desc')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto py-6 px-1">
          {/* Section 1: Basic Info */}
          <BasicInfoSection
            displayName={displayName}
            setDisplayName={setDisplayName}
            description={description}
            setDescription={setDescription}
            enabled={enabled}
            setEnabled={setEnabled}
            visibility={visibility}
            setVisibility={setVisibility}
            marketWhitelistUsers={marketWhitelistUsers}
            setMarketWhitelistUsers={setMarketWhitelistUsers}
            isRental={isRental}
          />

          {/* Section 2: Task Settings (Send Area) */}
          {!isRental && (
            <SendAreaSection
              promptTemplate={promptTemplate}
              setPromptTemplate={setPromptTemplate}
              triggerType={triggerType}
              triggerConfig={triggerConfig}
              teamId={teamId}
              setTeamId={handleTeamChange}
              teams={selectableTeams}
              teamsLoading={teamsLoading}
              selectedModel={selectedModel}
              setSelectedModel={setSelectedModel}
              models={models}
              modelsLoading={modelsLoading}
              modelRequired={modelRequired}
              compatibleProvider={compatibleProvider ?? undefined}
              skillRefs={skillRefs}
              setSkillRefs={setSkillRefs}
              availableSkills={availableSkills}
              skillsLoading={skillsLoading}
              knowledgeBaseRefs={knowledgeBaseRefs}
              setKnowledgeBaseRefs={setKnowledgeBaseRefs}
              preserveHistory={preserveHistory}
              setPreserveHistory={setPreserveHistory}
              historyMessageCount={historyMessageCount}
              setHistoryMessageCount={setHistoryMessageCount}
              executionTarget={executionTarget}
              setExecutionTarget={setExecutionTarget}
              availableDevices={availableDevices}
              devicesLoading={devicesLoading}
              isRental={isRental}
            />
          )}

          {/* Invalid Schedule Warning - Only show when editing an invalid subscription */}
          {isEditing && subscription && subscription.trigger_config_valid === false && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
              <div className="flex items-start gap-3">
                <AlertTriangle className="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm font-medium text-amber-800">
                    {t('invalid_schedule_edit_warning_title')}
                  </p>
                  <p className="text-xs text-amber-700 mt-1">
                    {subscription.trigger_config_error || t('invalid_schedule_edit_warning_desc')}
                  </p>
                  <p className="text-xs text-amber-700 mt-1">{t('invalid_schedule_edit_action')}</p>
                </div>
              </div>
            </div>
          )}

          {/* Section 3: Subscription Options */}
          <SubscriptionOptionsSection
            triggerType={triggerType}
            setTriggerType={setTriggerType}
            triggerConfig={triggerConfig}
            setTriggerConfig={setTriggerConfig}
            isCodeTypeTeam={isCodeTypeTeam}
            selectedRepo={selectedRepo}
            setSelectedRepo={setSelectedRepo}
            selectedBranch={selectedBranch}
            setSelectedBranch={setSelectedBranch}
            retryCount={retryCount}
            setRetryCount={setRetryCount}
            timeoutSeconds={timeoutSeconds}
            setTimeoutSeconds={setTimeoutSeconds}
            expirationType={expirationType}
            setExpirationType={setExpirationType}
            expirationDate={expirationDate}
            setExpirationDate={setExpirationDate}
            durationDays={durationDays}
            setDurationDays={setDurationDays}
          />

          {/* Webhook API Usage - Only show for event trigger with webhook when editing */}
          {isEditing &&
            subscription &&
            triggerType === 'event' &&
            triggerConfig.event_type === 'webhook' &&
            subscription.webhook_url && <WebhookApiSection subscription={subscription} />}

          {/* Section 4: Notification Settings */}
          {!isRental && (
            <NotificationSection
              devNotificationLevel={devNotificationLevel}
              setDevNotificationLevel={setDevNotificationLevel}
              devNotificationChannels={devNotificationChannels}
              setDevNotificationChannels={setDevNotificationChannels}
              devAvailableChannels={devAvailableChannels}
              devSettingsLoading={devSettingsLoading}
              notificationWebhooks={notificationWebhooks}
              setNotificationWebhooks={setNotificationWebhooks}
              channelBindingConfigs={channelBindingConfigs}
              setChannelBindingConfigs={setChannelBindingConfigs}
              onStartBinding={startBindingSession}
              onCancelBinding={cancelBindingSession}
              bindingWaitingState={bindingWaitingState}
            />
          )}
        </div>

        <DialogFooter className="pt-4 border-t border-border gap-3">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
            className="min-w-[100px]"
          >
            {t('common:actions.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={handleSubmit}
            disabled={submitting}
            className="min-w-[100px]"
          >
            {submitting
              ? t('common:actions.saving')
              : isEditing
                ? t('common:actions.save')
                : t('common:actions.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
