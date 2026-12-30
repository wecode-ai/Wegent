import { useState } from 'react'
import { Check, Copy, Plus } from 'lucide-react'
import { appIcon } from './icons'
import { SelectField } from '../controls/SelectField'
import { Button } from '../markdown/Button'
import { useMarkdownServices } from '../markdown/MarkdownServices'
import type { Release } from './client'
import type { Labels } from './messages'
import { PageControls } from './PageControls'
import type { useRegistry } from './registry'

const versionOrder = new Intl.Collator('en', { numeric: true })

function groupReleases(catalog: Release[]) {
  const groups = new Map<string, Release[]>()
  for (const release of catalog) {
    const group = groups.get(release.appId)
    if (group) group.push(release)
    else groups.set(release.appId, [release])
  }
  return Array.from(groups.values(), versions =>
    versions.sort((a, b) => versionOrder.compare(b.version, a.version)),
  )
}

function addLabels(locale: string) {
  return locale.startsWith('zh')
    ? {
        add: '添加',
        waiting: '待授权',
        granted: '已授权',
        publisher: '发布者',
        mine: '我',
        invitation: '找不到应用？将项目邀请标识发给发布者，授权后即可添加。',
        copy: '复制邀请标识',
        copied: '已复制',
        failed: '复制失败，请手动复制',
        empty: '暂无可添加的应用',
      }
    : {
        add: 'Add',
        waiting: 'Access needed',
        granted: 'Authorized',
        publisher: 'Publisher',
        mine: 'Me',
        invitation:
          'Missing an app? Send the project invitation to its publisher to request access.',
        copy: 'Copy invitation',
        copied: 'Copied',
        failed: 'Copy failed. Copy the invitation manually.',
        empty: 'No apps available yet',
      }
}

type AddLabels = ReturnType<typeof addLabels>
interface Props {
  registry: ReturnType<typeof useRegistry>
  labels: Labels
  locale: string
  onSelect(release: Release): void
}

function Invitation({ value, text }: { value: string; text: AddLabels }) {
  const { copyText } = useMarkdownServices()
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  return (
    <aside className="flex flex-wrap items-center gap-2 rounded-xl bg-muted px-4 py-3 text-sm">
      <span className="min-w-0 flex-auto text-text-secondary">{text.invitation}</span>
      <Button
        variant="outline"
        size="sm"
        data-testid="workbench-invitation"
        onClick={async () => {
          try {
            await copyText(value)
            setStatus('copied')
          } catch {
            setStatus('failed')
          }
        }}
      >
        {status === 'copied' ? <Check /> : <Copy />}
        <span aria-live="polite">{status === 'copied' ? text.copied : text.copy}</span>
      </Button>
      {status === 'failed' && (
        <p role="alert" className="w-full text-text-secondary">
          {text.failed}
          <code className="mt-1 block select-all break-all">{value}</code>
        </p>
      )}
    </aside>
  )
}

function AppRow({
  versions,
  labels,
  text,
  onSelect,
  pending,
}: Pick<Props, 'labels' | 'onSelect'> & {
  versions: Release[]
  text: AddLabels
  pending: boolean
}) {
  const [selected, setSelected] = useState('')
  const release = versions.find(item => item.id === selected) ?? versions[0]
  const { appId, manifest, granted } = release
  const Icon = appIcon(manifest.icon)
  const description = [manifest.summary, manifest.description, release.summary].find(
    value => typeof value === 'string' && value.trim(),
  )
  const publisher = release.publisher || (release.owned ? text.mine : undefined)
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-4">
      <div className="flex min-w-0 flex-[1_1_16rem] items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-text-secondary">
          <Icon className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 break-words text-sm font-medium">{release.name}</h3>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-text-secondary">
              {granted ? text.granted : text.waiting}
            </span>
          </div>
          {description && (
            <p className="line-clamp-2 break-words text-sm text-text-secondary">{description}</p>
          )}
          {publisher && (
            <p className="truncate text-xs text-text-secondary">
              {text.publisher} · {publisher}
            </p>
          )}
        </div>
      </div>
      <div className="ml-auto flex min-w-0 items-center gap-3">
        {versions.length > 1 ? (
          <SelectField
            value={release.id}
            testId={'workbench-add-version-' + appId}
            accessibleLabel={release.name + ' · ' + labels.version}
            className="max-w-36 max-md:min-h-11"
            options={versions.map(item => ({ value: item.id, label: item.version }))}
            onChange={setSelected}
            disabled={pending}
          />
        ) : (
          <span className="max-w-36 truncate text-xs text-text-secondary">{release.version}</span>
        )}
        <Button
          variant="outline"
          size="sm"
          data-testid={'workbench-install-' + release.id}
          aria-label={text.add + ' ' + release.name}
          disabled={pending || !granted}
          onClick={() => onSelect(release)}
        >
          <Plus />
          {text.add}
        </Button>
      </div>
    </li>
  )
}

export function AddWorkbench({ registry, labels, locale, onSelect }: Props) {
  const { state, pages, pending, failed } = registry
  if (!state) return null
  const text = addLabels(locale)
  const groups = groupReleases(state.catalog)
  return (
    <section className="grid min-w-0 gap-4" aria-label={labels.catalog}>
      {groups.length ? (
        <ul className="divide-y divide-border">
          {groups.map(versions => (
            <AppRow
              key={versions[0].appId}
              versions={versions}
              labels={labels}
              text={text}
              onSelect={onSelect}
              pending={Boolean(pending)}
            />
          ))}
        </ul>
      ) : !pending && !failed ? (
        <p className="py-6 text-center text-sm text-text-secondary">
          {pages.catalog.previous || state.nextCatalogCursor ? labels.noApps : text.empty}
        </p>
      ) : null}
      <PageControls registry={registry} list="catalog" labels={labels} />
      {state.invitationRef && (
        <Invitation key={state.invitationRef} value={state.invitationRef} text={text} />
      )}
    </section>
  )
}
