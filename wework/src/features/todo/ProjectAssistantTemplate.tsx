import { useCallback, useMemo, useState } from 'react'
import type { CollaborationProject, SharedWorkspaceApi } from '@wegent/collaboration'
import {
  agentMarketMessages,
  marketPermissions,
  usePanelData,
} from '@wegent/collaboration/platform'
import { ArrowLeft, ChevronDown, ChevronRight, Folder } from 'lucide-react'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import {
  SearchableSelect,
  type SearchableSelectOption,
} from '@wegent/collaboration/controls/SearchableSelect'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import { copyableProjectAgent } from './agentCopySource'
import type { AssistantCopy, CopyRequest } from './useAssistantCopy'

interface Props {
  projects: CollaborationProject[]
  api: SharedWorkspaceApi
  userId: number
  copy: AssistantCopy
  disabled: boolean
}

export function ProjectAssistantTemplate(props: Props) {
  const { t } = useTranslation('common')
  const { copy, disabled } = props
  const [browse, setBrowse] = useState(false)
  const { imported, replacement } = copy
  return (
    <div className="mb-4 grid min-w-0 gap-2">
      <SegmentedControl
        label={t('standIn.personal.create_method')}
        className="md:w-full"
        value={copy.importing ? 'import' : 'blank'}
        disabled={disabled}
        options={[
          {
            value: 'blank',
            label: t('standIn.personal.create_blank'),
            testId: 'assistant-create-blank',
          },
          {
            value: 'import',
            label: t('standIn.personal.create_import'),
            testId: 'assistant-create-import',
          },
        ]}
        onChange={mode => {
          setBrowse(false)
          copy.switchMode(mode)
        }}
      />
      {copy.importing && (
        <div className="grid min-w-0 gap-2 text-sm">
          {imported && !browse && (
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="min-w-0 flex-1 truncate text-text-secondary"
                title={imported.draft.name}
              >
                {t('standIn.personal.from_agent', { name: imported.draft.name })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="assistant-template-change"
                disabled={disabled || copy.loading || !!replacement}
                onClick={() => setBrowse(true)}
              >
                {t('standIn.personal.change_template')}
              </Button>
            </div>
          )}
          {copy.loading ? (
            <p role="status">{t('standIn.loading')}</p>
          ) : copy.failed ? (
            <div className="flex flex-wrap items-center gap-2" role="alert">
              <span className="flex-1 text-error">{t('standIn.personal.copy_failed')}</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="assistant-copy-retry"
                onClick={copy.retry}
              >
                {t('standIn.personal.retry_template')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="assistant-copy-reset"
                onClick={copy.cancel}
              >
                {t(imported ? 'standIn.cancel' : 'standIn.personal.change_template')}
              </Button>
            </div>
          ) : replacement ? (
            <div role="status">
              <p>
                {t('standIn.personal.replace_template', {
                  name: replacement.edited?.name ?? replacement.draft.name,
                })}
              </p>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="assistant-copy-back"
                  onClick={copy.cancel}
                >
                  {t('standIn.personal.keep_editing')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="agent-template-apply"
                  onClick={copy.accept}
                >
                  {t('standIn.personal.apply_template')}
                </Button>
              </div>
            </div>
          ) : (
            (!imported || browse) && <AgentPicker {...props} close={() => setBrowse(false)} />
          )}
        </div>
      )}
    </div>
  )
}

type Choice = SearchableSelectOption & ({ project: CollaborationProject } | CopyRequest)
function directory(options: Choice[]) {
  return { options, byId: new Map(options.map(option => [option.value, option])) }
}

function AgentPicker({ projects, api, userId, copy, disabled, close }: Props & { close(): void }) {
  const { t, i18n } = useTranslation('common')
  const messages = agentMarketMessages[i18n.language.startsWith('zh') ? 'zh-CN' : 'en']
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [project, setProject] = useState<CollaborationProject>()
  const loadMine = useCallback(async () => {
    if (!api.resources) throw Error('Agent directory unavailable')
    return api.resources.list({ market: true, discovery: false, existingDefinitions: true })
  }, [api])
  const mine = usePanelData(loadMine, open)
  const loadProject = useCallback(async () => {
    if (!project) return []
    return api.agents.list(project.id, { forceRefresh: true })
  }, [api, project])
  const members = usePanelData(loadProject, open && !!project)
  const list = project ? members : mine
  const unavailable = !project && mine.data?.unavailableSource
  const projectAgents = useMemo(() => {
    const options: Choice[] = []
    if (project) {
      for (const row of members.data ?? []) {
        const agent = copyableProjectAgent(row)
        if (!agent) continue
        options.push({
          value: agent.id,
          label: agent.displayName,
          group: project.name,
          source: { id: agent.id, userId, projectId: project.id },
          listed: row,
        })
      }
    }
    return directory(options)
  }, [project, members.data, userId])

  const sources = useMemo(() => {
    const options: Choice[] = []
    if (open) {
      const local = t('standIn.personal.local')
      const cloud = t('standIn.personal.cloud')
      for (const agent of mine.data?.agents ?? []) {
        const { assistantSource } = marketPermissions(agent, userId)
        if (!assistantSource) continue
        const location = assistantSource.local ? 'local' : 'cloud'
        const storage = assistantSource.local ? local : cloud
        const label = agent.name.trim() || messages.unnamed
        options.push({
          value: location + '-' + assistantSource.id,
          label,
          accessibleLabel: label + ' · ' + storage,
          group: messages.tabs.mine,
          badge: <span className="text-xs text-text-secondary">{storage}</span>,
          source: { ...assistantSource, userId },
          localTemplate: agent.localTemplate,
        })
      }
      const group = t('standIn.personal.project_template')
      for (const item of projects) {
        options.push({
          value: 'project-' + item.id,
          label: item.name,
          group,
          icon: <Folder className="size-4" aria-hidden />,
          badge: <ChevronRight className="size-4 text-text-secondary" aria-hidden />,
          testId: 'assistant-template-project-option-' + item.id,
          project: item,
        })
      }
    }
    return directory(options)
  }, [open, mine.data, projects, userId, messages, t])

  const { options, byId } = project ? projectAgents : sources

  return (
    <>
      <SearchableSelect
        testId="agent-template-select"
        accessibleLabel={t('standIn.personal.load_templates')}
        className="w-full"
        contentClassName="w-[var(--anchor-width)]"
        triggerContent={
          <>
            <span className="min-w-0 flex-1 truncate">{t('standIn.personal.load_templates')}</span>
            <ChevronDown aria-hidden className="size-4 shrink-0 text-text-secondary" />
          </>
        }
        value={null}
        open={open}
        onOpenChange={next => {
          setOpen(next)
          if (!next) setProject(undefined)
        }}
        disabled={disabled}
        options={options}
        groupLimit={6}
        showAllLabel={(_, count) => t('standIn.personal.show_all_templates', { count })}
        query={query}
        indexedSearch
        onSearchChange={setQuery}
        searchPlaceholder={t(
          project || !projects.length
            ? 'standIn.personal.search_template'
            : 'standIn.personal.find_template'
        )}
        emptyLabel={
          query.trim()
            ? t('standIn.personal.no_template_matches')
            : t('standIn.personal.no_templates')
        }
        keepOpenOnSelect={!project}
        onChange={value => {
          const choice = byId.get(value)
          if (!choice) return
          if ('project' in choice) {
            setProject(choice.project)
            return
          }
          copy.select({
            source: choice.source,
            listed: choice.listed,
            localTemplate: choice.localTemplate,
          })
          close()
        }}
        header={
          project && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              data-testid="assistant-template-project"
              onClick={() => {
                setQuery('')
                setProject(undefined)
              }}
            >
              <ArrowLeft aria-hidden className="size-4" />
              {t('standIn.personal.back_to_templates')}
            </Button>
          )
        }
        searchStatus={
          list.loading ? (
            <p role="status" className="p-2 text-text-secondary">
              {t('standIn.loading')}
            </p>
          ) : list.error || unavailable ? (
            <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="text-sm text-error">
                {unavailable
                  ? messages.unavailable[unavailable]
                  : t('standIn.personal.template_list_failed')}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="assistant-template-retry"
                onClick={() => void list.refresh()}
              >
                {messages.retry}
              </Button>
            </div>
          ) : undefined
        }
      />
      {copy.imported && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-end"
          disabled={disabled}
          data-testid="assistant-template-cancel"
          onClick={close}
        >
          {t('standIn.cancel')}
        </Button>
      )}
    </>
  )
}

export function AssistantCopyError({ copy, retry }: { copy: AssistantCopy; retry: () => void }) {
  const { t } = useTranslation('common')
  if (!copy.error || copy.loading || copy.failed || copy.replacement) return null
  return (
    <div role="alert" className="flex w-full items-center gap-2 text-sm">
      <span className="flex-1 text-error">{t(`standIn.personal.${copy.error}`)}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="assistant-copy-recheck"
        disabled={copy.checking}
        onClick={retry}
      >
        {t('standIn.personal.retry_template')}
      </Button>
    </div>
  )
}
