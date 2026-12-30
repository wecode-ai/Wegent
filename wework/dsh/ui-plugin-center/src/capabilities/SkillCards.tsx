import { useMemo, useState } from 'react'
import { Switch, TextField } from '@wegent/collaboration/controls'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  BookOpen,
  CalendarDays,
  Layers,
  Paintbrush,
  AudioLines,
  Terminal,
  NotebookPen,
  ChartNoAxesCombined,
  CodeXml,
  Copy,
  FileText,
  Globe,
  Info,
  PenLine,
  Play,
  Power,
  RefreshCw,
  Share2,
  SlidersHorizontal,
  Trash2,
  UsersRound,
  Workflow,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'
import { needsSetup } from './skillCompatibility'
import { CapabilityDialog } from './CapabilityDialog'
import { PAGE_SIZE, SkillPager } from './SkillPager'
import type { MarketRow } from './skillMarket'

export type SkillAction =
  | 'use'
  | 'details'
  | 'edit'
  | 'share'
  | 'copy'
  | 'toggle'
  | 'remove'
  | 'install'
  | 'config'
export type SkillCommand = (action: SkillAction, row: MarketRow) => void

const skillIcons = [
  [/代码|code|git|review|sdk|terminal/, CodeXml, 'bg-blue-500/10 text-blue-600 dark:text-blue-300'],
  [
    /数据|报表|分析|data|report|sheet/,
    ChartNoAxesCombined,
    'bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
  ],
  [
    /文档|知识|读|book|docs|pdf|search/,
    BookOpen,
    'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  ],
  [
    /设计|画|图像|image|design|canvas|figma/,
    Paintbrush,
    'bg-pink-500/10 text-pink-600 dark:text-pink-300',
  ],
  [
    /计划|时间|time|calendar|schedule/,
    CalendarDays,
    'bg-teal-500/10 text-teal-600 dark:text-teal-300',
  ],
  [/视频|音频|audio|video/, AudioLines, 'bg-rose-500/10 text-rose-600 dark:text-rose-300'],
  [/自动|流程|auto|hook|flow/, Workflow, 'bg-orange-500/10 text-orange-600 dark:text-orange-300'],
  [/云|网络|网页|web|cloud|browser/, Globe, 'bg-sky-500/10 text-sky-600 dark:text-sky-300'],
  [
    /创建|编辑|create|write|edit/,
    NotebookPen,
    'bg-indigo-500/10 text-indigo-600 dark:text-indigo-300',
  ],
  [/命令|shell|cli|deploy/, Terminal, 'bg-green-500/10 text-green-600 dark:text-green-300'],
] as const
function iconFor(row: MarketRow) {
  const name = row.title.toLowerCase()
  for (const [pattern, icon, color] of skillIcons)
    if (pattern.test(name)) return [icon, color] as const
  if (row.kind === 'shared')
    return [UsersRound, 'bg-violet-500/10 text-violet-600 dark:text-violet-300'] as const
  if (row.kind === 'wegent')
    return [Layers, 'bg-sky-500/10 text-sky-600 dark:text-sky-300'] as const
  return [FileText, 'bg-slate-500/10 text-slate-600 dark:text-slate-300'] as const
}
export function SkillIcon({ row, small = false }: { row: MarketRow; small?: boolean }) {
  const [Icon, color] = iconFor(row)
  return (
    <span
      className={
        'inline-flex shrink-0 items-center justify-center rounded-xl ' +
        color +
        (small ? ' size-8' : ' size-10')
      }
    >
      <Icon size={small ? 17 : 21} />
    </span>
  )
}
function isAuthor(row: MarketRow) {
  return row.managed && (row.kind === 'created' || row.kind === 'imported')
}
export function SkillCard({
  row,
  index,
  act,
  busy,
  ready,
}: {
  row: MarketRow
  index: number
  act: SkillCommand
  busy: boolean
  ready: boolean
}) {
  const { t } = useTranslation('capabilities')
  const { skill, remote, share, origin, compatibility } = row
  const options: ActionMenuItem[] = []
  function add(action: SkillAction, icon: typeof Info, label: string, disabled = false) {
    options.push({
      label,
      icon,
      disabled,
      testId: 'skill-' + action + '-' + index,
      danger: action === 'remove',
      onSelect: () => act(action, row),
    })
  }
  if (skill) {
    add('use', Play, t('useSkill'), !skill.enabled)
    add('details', Info, t('viewDetails'))
    if (isAuthor(row)) {
      add('edit', PenLine, t('edit'))
      add('share', Share2, t('shareSkill'))
    } else if (row.managed && (row.kind === 'wegent' || share?.allowCopy || share?.owner)) {
      add('copy', Copy, t('copy'))
    }
    if (remote) add('install', RefreshCw, t('checkUpdate'))
    if (compatibility && needsSetup(compatibility)) add('config', SlidersHorizontal, t('configure'))
    add('toggle', Power, t(skill.enabled ? 'disable' : 'enable'))
    if (row.managed) add('remove', Trash2, t(row.kind === 'created' ? 'delete' : 'uninstall'))
  }
  return (
    <article className="plugin-market-card" data-testid={'skill-row-' + index}>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={remote ? 'wegent-skill-' + remote.id : 'skill-open-' + index}
        className="plugin-market-card-main"
        onClick={() => act('details', row)}
        disabled={busy}
      >
        <SkillIcon row={row} />
        <span className="plugin-market-card-copy">
          <strong title={row.title}>{row.title}</strong>
          <p title={row.description}>{row.description}</p>
          <span className="plugin-market-card-meta">
            <span>{t(row.kind)}</span>
            {row.kind === 'shared' && row.author ? (
              <span>{row.author}</span>
            ) : (
              row.version && <span>v{row.version}</span>
            )}
            {skill?.scope === 'repo' && <span>{t('project')}</span>}
            {skill && !skill.enabled && <span>{t('disabled')}</span>}
            {row.changed && <span>{t('updateAvailable')}</span>}
            {compatibility && (
              <span
                data-testid={'wegent-compatibility-' + (remote?.id ?? origin?.id)}
                title={t(compatibility)}
                className={needsSetup(compatibility) ? 'text-amber-700 dark:text-amber-300' : ''}
              >
                {needsSetup(compatibility) ? t('setup') : row.access === 'check' ? t('check') : ''}
              </span>
            )}
            {origin?.publication && share?.restricted && share.owner && (
              <span>
                {t(origin.publication.version !== row.version ? 'unshared' : 'publishedShare')}
              </span>
            )}
          </span>
        </span>
      </ControlButton>
      <div className="plugin-market-card-action">
        {skill ? (
          <ActionMenu
            ariaLabel={t('more', { name: row.title })}
            testId={'skill-more-' + index}
            menuTestId={'skill-options-' + index}
            triggerClassName="plugin-market-card-menu"
            placement="bottom-end"
            disabled={busy}
            items={options}
          />
        ) : (
          <ControlButton
            variant="unstyled"
            type="button"
            className="plugin-market-card-install"
            disabled={!ready || busy}
            data-testid={remote ? 'wegent-install-' + remote.id : 'shared-install-' + share?.id}
            onClick={() => act('install', row)}
          >
            {t('install')}
          </ControlButton>
        )}
      </div>
    </article>
  )
}

export function SkillDetails({
  row,
  act,
  close,
  busy,
  config,
}: {
  row: MarketRow
  act: SkillCommand
  close: () => void
  busy: boolean
  config: boolean
}) {
  const { t } = useTranslation('capabilities')
  const { skill, remote, share, compatibility } = row
  return (
    <CapabilityDialog
      id="skill-details"
      title={t(config ? 'configure' : 'details')}
      busy={busy}
      onClose={close}
    >
      <div className="space-y-4 text-sm">
        <div className="flex items-center gap-3">
          <SkillIcon row={row} />
          <div className="min-w-0 break-words">
            <h3 className="heading-small">{row.title}</h3>
            <p className="text-text-secondary">
              {[
                t(row.kind),
                row.version,
                row.author,
                skill ? t(skill.enabled ? 'enabled' : 'disabled') : t('notInstalled'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </div>
        <p className="whitespace-pre-wrap break-words">{row.description}</p>
        <p>
          {t('identifier')} · {skill?.name || remote?.name || share?.snapshot.name}
        </p>
        {skill && (
          <p className="break-all text-text-secondary" data-testid="skill-path-0">
            {t(skill.scope === 'repo' ? 'project' : 'personal')} · {skill.path}
          </p>
        )}
        {row.access && compatibility && (
          <p className="rounded-lg bg-surface p-3">
            {t(row.access)} · {t(compatibility)}
            {needsSetup(compatibility) && ' ' + t('setupHint')}
          </p>
        )}
        {share && (
          <div className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-3">
            {share.snapshot.body}
          </div>
        )}
        {!skill && share && <p>{t('sharedInstallHint')}</p>}
        <footer className="flex flex-wrap justify-end gap-2">
          {isAuthor(row) && (
            <>
              <Button
                size="sm"
                variant="ghost"
                data-testid="skill-detail-edit"
                onClick={() => act('edit', row)}
              >
                {t('edit')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="skill-detail-share"
                onClick={() => act('share', row)}
              >
                {t('shareSkill')}
              </Button>
            </>
          )}
          {skill ? (
            <>
              <Button
                size="sm"
                variant="outline"
                data-testid="skill-detail-toggle"
                disabled={busy}
                onClick={() => act('toggle', row)}
              >
                {t(skill.enabled ? 'disable' : 'enable')}
              </Button>
              {skill.enabled && (
                <Button
                  size="sm"
                  data-testid="skill-detail-use"
                  disabled={busy}
                  onClick={() => act('use', row)}
                >
                  {t(compatibility && needsSetup(compatibility) ? 'useConfigured' : 'useSkill')}
                </Button>
              )}
            </>
          ) : (
            <Button
              size="sm"
              data-testid="skill-detail-install"
              disabled={busy}
              onClick={() => act('install', row)}
            >
              {t('install')}
            </Button>
          )}
        </footer>
      </div>
    </CapabilityDialog>
  )
}

export function ManageSkills({
  rows,
  busy,
  act,
  close,
}: {
  rows: MarketRow[]
  busy: boolean
  act: SkillCommand
  close: () => void
}) {
  const { t } = useTranslation('capabilities')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const indexed = useMemo(() => rows.map(row => ({ row, text: row.title.toLowerCase() })), [rows])
  const term = query.trim().toLowerCase()
  const filtered = term
    ? indexed.filter(entry => entry.text.includes(term)).map(entry => entry.row)
    : rows
  return (
    <CapabilityDialog id="skills-manage-dialog" title={t('manage')} busy={busy} onClose={close}>
      <TextField
        className="w-full"
        type="search"
        data-testid="skills-manage-search"
        placeholder={t('searchSkills')}
        aria-label={t('searchSkills')}
        value={query}
        onChange={e => {
          setPage(0)
          setQuery(e.target.value)
        }}
      />
      <div className="mt-3 max-h-[50vh] divide-y divide-border overflow-y-auto">
        {!filtered.length && <p>{t('noSearchResults')}</p>}
        {filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(
          ({ skill, title, ...rest }, index) =>
            skill && (
              <div key={skill.path} className="flex items-center gap-3 py-3">
                <SkillIcon row={{ skill, title, ...rest }} small />
                <div className="min-w-0 flex-1">
                  <p className="truncate">{title}</p>
                  <p className="truncate text-xs text-text-muted" title={skill.path}>
                    {t(rest.kind)} · {skill.path}
                  </p>
                </div>
                <Switch
                  checked={skill.enabled}
                  aria-label={t(skill.enabled ? 'disableSkill' : 'enableSkill', { name: title })}
                  data-testid={'skill-toggle-' + index}
                  disabled={busy}
                  onCheckedChange={() => act('toggle', { skill, title, ...rest })}
                />
              </div>
            )
        )}
      </div>
      <SkillPager id="skills-manage" count={filtered.length} page={page} setPage={setPage} />
    </CapabilityDialog>
  )
}
