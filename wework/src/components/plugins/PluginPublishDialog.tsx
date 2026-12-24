import type { PluginShareGroupSearchItem, PluginShareUserSearchItem } from '@/api/plugins'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { PluginAccessResponse, PluginAccessTarget } from '@/types/api'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Radio, RadioGroup } from '@wegent/collaboration/controls/RadioGroup'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { useDocumentEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  Globe2,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import {
  PluginPublicationRiskStep,
  type PluginPublicationRiskDeclaration,
} from './PluginPublicationRiskStep'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { PluginShareTargetSearch } from './PluginShareTargetSearch'
export type { PluginPublicationRiskDeclaration } from './PluginPublicationRiskStep'

export type PluginPublishRequest =
  | {
      intent: 'restricted'
      visibility: 'personal'
      sourcePluginId?: number | null
      expectedAccessRevision?: string
      targets: PluginAccessTarget[]
      allowCopy: boolean
    }
  | {
      intent: 'enterprise'
      visibility: 'workspace'
      targets: []
      allowCopy: false
      operationAttemptId: string
      releaseNotes: string
      testNotes: string
      riskDeclaration: PluginPublicationRiskDeclaration
    }

export interface ActivePluginPublicationSummary {
  id: number
  version: string
  status: string
  canCreateRevision: boolean
}

type ShareAccess = PluginAccessResponse & { sharedVersion?: string | null }

interface PluginPublishDialogProps {
  pluginName: string
  pluginVersion?: string
  publishing: boolean
  error?: string | null
  initialAccess?: ShareAccess | null
  loadAccess?: () => Promise<ShareAccess | null>
  activePublication?: ActivePluginPublicationSummary | null
  shareRecoveryLabel?: string | null
  onShareRecovery?: () => void
  onViewPublication?: (requestId: number) => void
  onClose: () => void
  onPublish: (request: PluginPublishRequest) => void
  searchUsers: (query: string) => Promise<PluginShareUserSearchItem[]>
  searchGroups: (query: string) => Promise<PluginShareGroupSearchItem[]>
}

type Screen = 'intent' | 'restricted' | 'enterprise'
type EnterpriseStep = 1 | 2 | 3

const EMPTY_RISK_DECLARATION: PluginPublicationRiskDeclaration = {
  externalNetworkAccess: false,
  externalDomains: [],
  executesCommands: false,
  commandExamples: [],
  readsOrWritesLocalFiles: false,
  usesCredentials: false,
  applicationPermissions: [],
  additionalNotes: '',
}

function createOperationAttemptId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `attempt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  )
}

function normalizeDomains(value: string): string[] {
  return value
    .split(/[\s,，;；]+/)
    .map(domain => domain.trim().toLowerCase())
    .filter(Boolean)
}

function normalizeList(value: string): string[] {
  return value
    .split(/[\n,，;；]+/)
    .map(item => item.trim())
    .filter(Boolean)
}

export function PluginPublishDialog({
  pluginName,
  pluginVersion = '0.1.0',
  publishing,
  error,
  initialAccess: existingAccess,
  loadAccess,
  activePublication,
  shareRecoveryLabel,
  onShareRecovery,
  onViewPublication,
  onClose,
  onPublish,
  searchUsers,
  searchGroups,
}: PluginPublishDialogProps) {
  const { t } = useTranslation('common')
  const [screen, setScreen] = useState<Screen>('intent')
  const [intent, setIntent] = useState<'restricted' | 'enterprise'>('restricted')
  const [enterpriseStep, setEnterpriseStep] = useState<EnterpriseStep>(1)
  const [initialAccess, setInitialAccess] = useState(existingAccess)
  const [loadingAccess, setLoadingAccess] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const accessAttempt = useRef(0)
  const [targets, setTargets] = useState<PluginAccessTarget[]>(initialAccess?.targets ?? [])
  const [allowCopy, setAllowCopy] = useState(initialAccess?.allowCopy ?? false)
  const [releaseNotes, setReleaseNotes] = useState('')
  const [riskDeclaration, setRiskDeclaration] =
    useState<PluginPublicationRiskDeclaration>(EMPTY_RISK_DECLARATION)
  const [domainsText, setDomainsText] = useState('')
  const [commandExamplesText, setCommandExamplesText] = useState('')
  const [applicationAuthorization, setApplicationAuthorization] = useState(false)
  const [applicationPermissionsText, setApplicationPermissionsText] = useState('')
  const [testNotes, setTestNotes] = useState('')
  const [declarationAccepted, setDeclarationAccepted] = useState(false)
  // The id stays stable while this dialog remains open so a transport retry
  // replays the same logical submit. Reopening the dialog starts a new request.
  const publicationAttemptIdRef = useRef(createOperationAttemptId())
  const restrictedIntentRef = useRef<HTMLButtonElement>(null)
  const enterpriseIntentRef = useRef<HTMLButtonElement>(null)

  useDocumentEvent('keydown', event => {
    if (event.key !== 'Escape' || publishing) return
    event.preventDefault()
    onClose()
  })

  const normalizedDomains = useMemo(() => normalizeDomains(domainsText), [domainsText])
  const normalizedCommandExamples = useMemo(
    () => normalizeList(commandExamplesText),
    [commandExamplesText]
  )
  const normalizedApplicationPermissions = useMemo(
    () => normalizeList(applicationPermissionsText),
    [applicationPermissionsText]
  )
  const riskStepInvalid =
    !testNotes.trim() ||
    (riskDeclaration.externalNetworkAccess && normalizedDomains.length === 0) ||
    (riskDeclaration.executesCommands && normalizedCommandExamples.length === 0) ||
    (applicationAuthorization && normalizedApplicationPermissions.length === 0)
  const addTarget = (target: PluginAccessTarget) => {
    setTargets(current =>
      current.some(
        item => item.entityType === target.entityType && item.entityId === target.entityId
      )
        ? current
        : [...current, target]
    )
  }

  const continueFromIntent = async () => {
    if (intent === 'restricted' && loadAccess && initialAccess === undefined) {
      const attempt = ++accessAttempt.current
      setLoadingAccess(true)
      setLoadFailed(false)
      try {
        const access = await raceWithTimeout(
          loadAccess(),
          15_000,
          () => new Error('Access lookup timed out')
        )
        if (accessAttempt.current !== attempt) return
        setInitialAccess(access)
        setTargets(access?.targets ?? [])
        setAllowCopy(access?.allowCopy ?? false)
      } catch {
        if (accessAttempt.current === attempt) setLoadFailed(true)
        return
      } finally {
        if (accessAttempt.current === attempt) setLoadingAccess(false)
      }
    }
    if (
      intent === 'enterprise' &&
      publicationRequiresProgress &&
      activePublication &&
      onViewPublication
    ) {
      onViewPublication(activePublication.id)
      return
    }
    setScreen(intent)
  }

  const displayedVersion =
    screen === 'restricted' && loadAccess && initialAccess
      ? initialAccess.sharedVersion
      : pluginVersion
  const normalizedPluginVersion = pluginVersion.trim().replace(/^v/i, '')
  const normalizedPublicationVersion = activePublication?.version.trim().replace(/^v/i, '')
  const publicationRequiresProgress = Boolean(
    activePublication &&
    !activePublication.canCreateRevision &&
    !['withdrawn', 'closed'].includes(activePublication.status) &&
    !(
      activePublication.status === 'published' &&
      normalizedPublicationVersion !== normalizedPluginVersion
    )
  )
  const activePublicationStatusLabel = activePublication
    ? t(
        'workbench.plugins_publication_status_' + activePublication.status,
        activePublication.status
      )
    : ''

  const errorContent = error ? (
    <div
      role="alert"
      className="space-y-2 rounded-xl bg-destructive/5 px-3 py-2 text-sm text-destructive wework:bg-red-500/5 wework:text-red-600"
    >
      <p>{error}</p>
      {shareRecoveryLabel && onShareRecovery ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="plugin-publish-share-recovery"
          onClick={onShareRecovery}
        >
          {shareRecoveryLabel}
        </Button>
      ) : null}
    </div>
  ) : null

  if (screen === 'enterprise') {
    const requestClose = () => {
      if (!publishing) onClose()
    }
    const stepLabels = [
      t('workbench.plugins_publication_step_version', '确认版本'),
      t('workbench.plugins_publication_step_risk', '权限与风险'),
      t('workbench.plugins_publication_step_confirm', '确认提交'),
    ]
    return (
      <div
        data-testid="plugin-publication-overlay"
        className="plugin-dialog-overlay fixed inset-0 z-modal flex justify-end"
      >
        <DialogSurface
          onClose={requestClose}
          onOutsidePress={requestClose}
          render={
            <section
              aria-labelledby="plugin-publication-title"
              data-testid="plugin-publication-drawer"
              className="flex h-full w-full max-w-[480px] flex-col border-l border-border/30 bg-background shadow-xl"
            />
          }
        >
          <header className="border-b border-border/25 px-5 pb-4 pt-5">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="plugin-publication-title" className="heading-small text-text-primary">
                  {t('workbench.plugins_publication_title', '申请企业全员发布')}
                </h2>
                <p className="mt-1 text-sm text-text-secondary">
                  {pluginName} · v{pluginVersion}
                </p>
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                data-testid="plugin-publication-close"
                aria-label={t('common.close', '关闭')}
                disabled={publishing}
                onClick={onClose}
              >
                <X />
              </Button>
            </div>
            <ol
              className="mt-5 grid grid-cols-3 gap-2"
              aria-label={t('workbench.plugins_publication_steps', '发布申请步骤')}
            >
              {stepLabels.map((label, index) => {
                const step = (index + 1) as EnterpriseStep
                const current = enterpriseStep === step
                const completed = enterpriseStep > step
                return (
                  <li key={label} className="min-w-0">
                    <div
                      className={cn(
                        'h-1 rounded-full',
                        current || completed ? 'bg-focus wework:bg-blue-500' : 'bg-border/60'
                      )}
                    />
                    <p
                      className={cn(
                        'mt-2 truncate text-xs',
                        current ? 'font-medium text-text-primary' : 'text-text-muted'
                      )}
                      aria-current={current ? 'step' : undefined}
                    >
                      {completed ? <Check className="mr-1 inline h-3.5 w-3.5" /> : null}
                      {label}
                    </p>
                  </li>
                )
              })}
            </ol>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 [contain:layout_paint]">
            {enterpriseStep === 1 ? (
              <div data-testid="plugin-publication-step-version" className="space-y-5">
                <div className="rounded-2xl bg-surface px-4 py-4">
                  <div className="flex items-center gap-3">
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-text-secondary">
                      <Building2 className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-text-primary">{pluginName}</p>
                      <p className="mt-0.5 text-xs text-text-muted">
                        {t('workbench.plugins_personal_created', '个人创建')} · v{pluginVersion}
                      </p>
                    </div>
                  </div>
                </div>
                <label className="block space-y-2">
                  <span className="text-sm font-medium text-text-primary">
                    {t('workbench.plugins_publication_release_notes', '版本说明')}
                  </span>
                  <ControlTextarea
                    value={releaseNotes}
                    data-testid="plugin-publication-release-notes"
                    rows={6}
                    maxLength={2000}
                    className="w-full resize-none rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none keyboard:focus:border-focus/70 keyboard:focus:ring-2 keyboard:focus:ring-focus/15"
                    placeholder={t(
                      'workbench.plugins_publication_release_notes_placeholder',
                      '说明本版本解决的问题、主要能力和测试结果'
                    )}
                    onChange={event => setReleaseNotes(event.target.value)}
                  />
                </label>
                <div className="flex gap-3 rounded-xl bg-focus/5 px-3 py-3 text-sm text-text-secondary wework:bg-blue-500/5">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-focus wework:text-blue-600" />
                  <p>
                    {t(
                      'workbench.plugins_publication_snapshot_hint',
                      '提交后将生成独立快照，后续编辑个人插件不会更新本次申请。'
                    )}
                  </p>
                </div>
              </div>
            ) : null}

            {enterpriseStep === 2 ? (
              <PluginPublicationRiskStep
                riskDeclaration={riskDeclaration}
                setRiskDeclaration={setRiskDeclaration}
                applicationAuthorization={applicationAuthorization}
                setApplicationAuthorization={setApplicationAuthorization}
                domainsText={domainsText}
                setDomainsText={setDomainsText}
                commandExamplesText={commandExamplesText}
                setCommandExamplesText={setCommandExamplesText}
                applicationPermissionsText={applicationPermissionsText}
                setApplicationPermissionsText={setApplicationPermissionsText}
                testNotes={testNotes}
                setTestNotes={setTestNotes}
              />
            ) : null}
            {enterpriseStep === 3 ? (
              <div data-testid="plugin-publication-step-confirm" className="space-y-5">
                <dl className="overflow-hidden rounded-xl border border-border/30 text-sm">
                  {[
                    [t('workbench.plugins_publication_confirm_plugin', '插件'), pluginName],
                    [
                      t('workbench.plugins_publication_confirm_version', '版本'),
                      'v' + pluginVersion,
                    ],
                    [
                      t('workbench.plugins_publication_confirm_scope', '发布范围'),
                      t('workbench.plugins_publication_enterprise_everyone', '企业全员'),
                    ],
                    [
                      t('workbench.plugins_publication_confirm_network', '外部网络'),
                      riskDeclaration.externalNetworkAccess
                        ? normalizedDomains.join(', ')
                        : t('common.no', '否'),
                    ],
                    [
                      t('workbench.plugins_publication_confirm_commands', '命令与脚本'),
                      riskDeclaration.executesCommands
                        ? normalizedCommandExamples.join(', ')
                        : t('common.no', '否'),
                    ],
                    [
                      t('workbench.plugins_publication_confirm_files', '本地文件'),
                      riskDeclaration.readsOrWritesLocalFiles
                        ? t('common.yes', '是')
                        : t('common.no', '否'),
                    ],
                    [
                      t('workbench.plugins_publication_confirm_credentials', '凭据使用'),
                      riskDeclaration.usesCredentials
                        ? t('common.yes', '是')
                        : t('common.no', '否'),
                    ],
                    [
                      t('workbench.plugins_publication_confirm_application', '应用授权'),
                      applicationAuthorization
                        ? normalizedApplicationPermissions.join(', ')
                        : t('common.no', '否'),
                    ],
                  ].map(([label, value]) => (
                    <div
                      key={label}
                      className="grid grid-cols-[104px_minmax(0,1fr)] gap-3 border-b border-border/25 px-4 py-3 last:border-b-0"
                    >
                      <dt className="text-text-muted">{label}</dt>
                      <dd className="break-words text-text-primary">{value}</dd>
                    </div>
                  ))}
                </dl>
                <div className="space-y-2">
                  <h3 className="text-sm font-medium text-text-primary">
                    {t('workbench.plugins_publication_release_notes', '版本说明')}
                  </h3>
                  <p className="whitespace-pre-wrap rounded-xl bg-surface px-3 py-3 text-sm leading-5 text-text-secondary">
                    {releaseNotes}
                  </p>
                </div>
                <div className="space-y-2">
                  <h3 className="text-sm font-medium text-text-primary">
                    {t('workbench.plugins_publication_test_notes', '测试说明')}
                  </h3>
                  <p className="whitespace-pre-wrap rounded-xl bg-surface px-3 py-3 text-sm leading-5 text-text-secondary">
                    {testNotes.trim()}
                  </p>
                </div>
                {riskDeclaration.additionalNotes.trim() ? (
                  <div className="space-y-2">
                    <h3 className="text-sm font-medium text-text-primary">
                      {t('workbench.plugins_publication_additional_notes', '补充说明')}
                    </h3>
                    <p className="whitespace-pre-wrap rounded-xl bg-surface px-3 py-3 text-sm leading-5 text-text-secondary">
                      {riskDeclaration.additionalNotes.trim()}
                    </p>
                  </div>
                ) : null}
                <label className="flex items-start gap-3 rounded-xl border border-border/30 px-4 py-4">
                  <Checkbox
                    checked={declarationAccepted}
                    data-testid="plugin-publication-declaration"
                    className="mt-1 h-4 w-4 accent-[rgb(var(--color-text-primary))] wework:accent-neutral-900"
                    onCheckedChange={checked => setDeclarationAccepted(checked === true)}
                  />
                  <span className="text-sm leading-5 text-text-secondary">
                    {t(
                      'workbench.plugins_publication_declaration',
                      '我确认声明与插件行为一致，并理解提交后该版本快照不可修改；管理员接受后仍需 GitLab 代码评审与跨平台检查。'
                    )}
                  </span>
                </label>
              </div>
            ) : null}
            <div className="mt-4">{errorContent}</div>
          </div>

          <footer className="flex items-center justify-between gap-3 border-t border-border/25 bg-background px-5 py-4">
            <Button
              type="button"
              variant="ghost"
              data-testid="plugin-publication-back"
              disabled={publishing}
              onClick={() => {
                if (enterpriseStep === 1) {
                  setScreen('intent')
                  return
                }
                setEnterpriseStep(current => (current - 1) as EnterpriseStep)
              }}
            >
              <ChevronLeft />
              {enterpriseStep === 1
                ? t('common.back', '返回')
                : t('common.previous_step', '上一步')}
            </Button>
            {enterpriseStep === 1 ? (
              <Button
                type="button"
                data-testid="plugin-publication-next-risk"
                disabled={!releaseNotes.trim()}
                onClick={() => setEnterpriseStep(2)}
              >
                {t('workbench.plugins_publication_next_risk', '下一步：权限与风险')}
              </Button>
            ) : enterpriseStep === 2 ? (
              <Button
                type="button"
                data-testid="plugin-publication-next-confirm"
                disabled={riskStepInvalid}
                onClick={() => setEnterpriseStep(3)}
              >
                {t('workbench.plugins_publication_review_submit', '查看并提交')}
              </Button>
            ) : (
              <Button
                type="button"
                data-testid="plugin-publication-submit"
                disabled={!declarationAccepted || publishing}
                onClick={() =>
                  onPublish({
                    intent: 'enterprise',
                    visibility: 'workspace',
                    targets: [],
                    allowCopy: false,
                    operationAttemptId: publicationAttemptIdRef.current,
                    releaseNotes,
                    testNotes: testNotes.trim(),
                    riskDeclaration: {
                      ...riskDeclaration,
                      externalDomains: riskDeclaration.externalNetworkAccess
                        ? normalizedDomains
                        : [],
                      commandExamples: riskDeclaration.executesCommands
                        ? normalizedCommandExamples
                        : [],
                      applicationPermissions: applicationAuthorization
                        ? normalizedApplicationPermissions
                        : [],
                      additionalNotes: riskDeclaration.additionalNotes.trim(),
                    },
                  })
                }
              >
                {publishing
                  ? t('workbench.plugins_publication_submitting', '正在创建快照…')
                  : t('workbench.plugins_publication_submit', '提交全员发布申请')}
              </Button>
            )}
          </footer>
        </DialogSurface>
      </div>
    )
  }

  return (
    <div className="plugin-dialog-overlay fixed inset-0 z-modal flex items-end justify-center p-0 sm:items-center sm:p-4">
      <DialogSurface
        onClose={() => {
          if (!publishing) onClose()
        }}
        render={
          <section
            aria-labelledby="plugin-share-intent-title"
            data-testid={screen === 'intent' ? 'plugin-share-intent-dialog' : 'plugin-share-dialog'}
            className="plugin-dialog-surface w-full max-w-lg rounded-b-none p-5 sm:rounded-b-[20px]"
          />
        }
      >
        <header className="flex items-start justify-between gap-4">
          <div>
            <h2 id="plugin-share-intent-title" className="heading-small text-text-primary">
              {screen === 'intent'
                ? t('workbench.plugins_share_and_publish_title', '分享与发布')
                : t('workbench.plugins_share_members_title', '指定成员或部门')}
            </h2>
            <p className="mt-1 text-sm text-text-secondary">
              {pluginName}
              {displayedVersion && ` · v${displayedVersion}`}
            </p>
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            data-testid="plugin-publish-close"
            aria-label={t('common.close', '关闭')}
            disabled={publishing}
            onClick={onClose}
          >
            <X />
          </Button>
        </header>

        {screen === 'intent' ? (
          <RadioGroup
            value={intent}
            onValueChange={next => {
              if (next === 'restricted' || next === 'enterprise') {
                accessAttempt.current++
                setLoadingAccess(false)
                setLoadFailed(false)
                setIntent(next)
              }
            }}
            className="mt-5 space-y-3"
            aria-labelledby="plugin-share-intent-title"
          >
            <Radio
              value={'restricted'}
              ref={restrictedIntentRef}
              data-testid="plugin-share-intent-restricted"
              className={cn(
                'flex w-full items-start gap-3 rounded-xl border px-4 py-4 text-left transition-colors',
                intent === 'restricted'
                  ? 'border-focus/50 bg-focus/5 wework:border-blue-500/50 wework:bg-blue-500/5'
                  : 'border-border/30 hover:bg-surface'
              )}
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface text-text-secondary">
                <Users className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-text-primary">
                  {t('workbench.plugins_share_selected_people', '指定成员或部门')}
                </span>
                <span className="mt-1 block text-xs leading-4 text-text-muted">
                  {initialAccess && initialAccess.targets.length > 0
                    ? t('workbench.plugins_share_existing_summary', {
                        defaultValue: '当前已选择 {{count}} 个成员或部门',
                        count: initialAccess.targets.length,
                      })
                    : t(
                        'workbench.plugins_share_selected_people_hint',
                        '选择成员或部门，扫描通过后立即生效，无需审核'
                      )}
                </span>
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  'mt-1 flex h-4 w-4 items-center justify-center rounded-full border',
                  intent === 'restricted'
                    ? 'border-text-primary bg-text-primary text-background wework:border-blue-500 wework:bg-blue-500 wework:text-white'
                    : 'border-border'
                )}
              >
                {intent === 'restricted' ? <Check className="h-3 w-3" /> : null}
              </span>
            </Radio>

            <Radio
              value={'enterprise'}
              ref={enterpriseIntentRef}
              data-testid="plugin-share-intent-enterprise"
              className={cn(
                'flex w-full items-start gap-3 rounded-xl border px-4 py-4 text-left transition-colors',
                intent === 'enterprise'
                  ? 'border-focus/50 bg-focus/5 wework:border-blue-500/50 wework:bg-blue-500/5'
                  : 'border-border/30 hover:bg-surface'
              )}
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface text-text-secondary">
                <Globe2 className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-text-primary">
                  {t('workbench.plugins_share_enterprise_everyone', '全员可见')}
                </span>
                <span className="mt-1 block text-xs leading-4 text-text-muted">
                  {activePublication
                    ? publicationRequiresProgress
                      ? t('workbench.plugins_publication_active_summary', {
                          defaultValue: 'v{{version}} · {{status}}',
                          version: activePublication.version,
                          status: activePublicationStatusLabel,
                        })
                      : t('workbench.plugins_publication_next_revision_summary', {
                          defaultValue:
                            'Next v{{version}} · previous request v{{previousVersion}} {{status}}',
                          version: pluginVersion,
                          previousVersion: activePublication.version,
                          status: activePublicationStatusLabel,
                        })
                    : t(
                        'workbench.plugins_share_enterprise_everyone_hint',
                        '提交企业发布申请，通过检查与审核后向全员发布'
                      )}
                </span>
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  'mt-1 flex h-4 w-4 items-center justify-center rounded-full border',
                  intent === 'enterprise'
                    ? 'border-text-primary bg-text-primary text-background wework:border-blue-500 wework:bg-blue-500 wework:text-white'
                    : 'border-border'
                )}
              >
                {intent === 'enterprise' ? <Check className="h-3 w-3" /> : null}
              </span>
            </Radio>
            {intent === 'enterprise' ? (
              <div
                data-testid="plugin-share-enterprise-flow"
                className="space-y-3 rounded-xl bg-surface px-4 py-3"
              >
                <p className="text-xs font-medium text-text-primary">
                  {t('workbench.plugins_publication_flow_title', '发布流程')}
                </p>
                <ol
                  className="flex items-center gap-1 text-xs leading-4 text-text-secondary"
                  aria-label={t('workbench.plugins_publication_flow_title', '发布流程')}
                >
                  {[
                    t('workbench.plugins_publication_stage_automatic_checks', '自动检查'),
                    t('workbench.plugins_publication_stage_administrator_review', '管理员审核'),
                    t('workbench.plugins_publication_stage_code_review', '代码审核'),
                    t('workbench.plugins_publication_stage_release', '发布'),
                  ].map((stage, index, stages) => (
                    <li key={stage} className="contents">
                      <span className="min-w-0 flex-1 text-center">{stage}</span>
                      {index < stages.length - 1 ? (
                        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      ) : null}
                    </li>
                  ))}
                </ol>
                <p className="flex items-start gap-2 text-xs leading-4 text-text-muted">
                  <ShieldCheck aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    {t(
                      'workbench.plugins_publication_not_immediate',
                      '提交后不会立即向全员开放；审核期间仍可继续使用和编辑个人插件。'
                    )}
                  </span>
                </p>
              </div>
            ) : null}
            {loadFailed && (
              <p role="alert">{t('workbench.plugins_publication_readiness_failed')}</p>
            )}
            {errorContent}
          </RadioGroup>
        ) : (
          <div className="mt-5">
            <PluginShareTargetSearch
              searchUsers={searchUsers}
              searchGroups={searchGroups}
              onSelect={addTarget}
            />

            <div className="mt-3 flex flex-wrap gap-2" data-testid="plugin-share-targets">
              {targets.map(target => (
                <span
                  key={target.entityType + '-' + target.entityId}
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-surface pl-2.5 pr-1 text-sm"
                >
                  {target.displayName}
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid={
                      'plugin-share-target-remove-' + target.entityType + '-' + target.entityId
                    }
                    aria-label={t('common.remove', '移除') + ' ' + target.displayName}
                    className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-muted"
                    onClick={() =>
                      setTargets(current =>
                        current.filter(
                          item =>
                            item.entityType !== target.entityType ||
                            item.entityId !== target.entityId
                        )
                      )
                    }
                  >
                    <X className="h-3.5 w-3.5" />
                  </ControlButton>
                </span>
              ))}
            </div>

            <label className="mt-4 flex min-h-11 items-center justify-between gap-4 rounded-xl border border-border/30 px-3 py-3 transition-colors hover:bg-surface">
              <span>
                <strong className="block text-sm font-medium">
                  {t('workbench.plugins_share_allow_copy', '允许复制为个人插件')}
                </strong>
                <small className="block text-xs text-text-muted">
                  {t('workbench.plugins_share_allow_copy_hint', '接收者可创建独立的本地副本')}
                </small>
              </span>
              <Checkbox
                checked={allowCopy}
                data-testid="plugin-share-allow-copy"
                className="h-4 w-4 accent-[rgb(var(--color-text-primary))] wework:accent-neutral-900"
                onCheckedChange={checked => setAllowCopy(checked === true)}
              />
            </label>
            {targets.length === 0 && initialAccess?.scope === 'restricted' ? (
              <p className="mt-3 text-xs text-text-muted">
                {t(
                  'workbench.plugins_share_empty_private_hint',
                  '保存后将清空现有分享范围并恢复为仅自己可用。'
                )}
              </p>
            ) : null}
            <div className="mt-4">{errorContent}</div>
          </div>
        )}

        <footer className="mt-5 flex justify-end gap-2">
          {screen === 'restricted' ? (
            <Button
              type="button"
              variant="ghost"
              data-testid="plugin-share-back"
              disabled={publishing}
              onClick={() => setScreen('intent')}
            >
              {t('common.back', '返回')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              data-testid="plugin-share-intent-cancel"
              disabled={publishing}
              onClick={onClose}
            >
              {t('common.cancel', '取消')}
            </Button>
          )}
          {screen === 'intent' ? (
            <Button
              type="button"
              data-testid="plugin-share-intent-continue"
              disabled={loadingAccess}
              onClick={() => void continueFromIntent()}
            >
              {loadingAccess
                ? t('workbench.plugins_loading_plugins')
                : intent === 'enterprise' && publicationRequiresProgress
                  ? t('workbench.plugins_publication_view_progress', '查看申请进度')
                  : intent === 'restricted'
                    ? t('workbench.plugins_share_select_people', '选择成员或部门')
                    : activePublication?.canCreateRevision
                      ? t('workbench.plugins_publication_create_revision', '提交新修订版')
                      : t('workbench.plugins_publication_continue', '继续填写发布申请')}
            </Button>
          ) : (
            <Button
              type="button"
              data-testid="plugin-share-save-scope"
              disabled={publishing}
              onClick={() =>
                onPublish({
                  intent: 'restricted',
                  ...(loadAccess && {
                    sourcePluginId: initialAccess?.pluginId ?? null,
                    expectedAccessRevision: initialAccess?.accessRevision,
                  }),
                  visibility: 'personal',
                  targets,
                  allowCopy: targets.length > 0 && allowCopy,
                })
              }
            >
              {publishing
                ? initialAccess
                  ? t('workbench.saving', '保存中…')
                  : t('workbench.plugins_share_scanning', '正在扫描…')
                : t('workbench.plugins_share_save_scope', '保存分享范围')}
            </Button>
          )}
        </footer>
      </DialogSurface>
    </div>
  )
}
