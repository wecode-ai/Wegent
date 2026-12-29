import { useCallback, useMemo, useState, useEffect, useRef } from 'react'
import { FlatList, Pressable, Switch, View, Platform } from 'react-native'
import Ionicons from '@expo/vector-icons/Ionicons'
import { Text } from 'react-native-paper'
import {
  Action,
  Divider,
  Empty,
  Field,
  Group,
  Hint,
  LoadState,
  MenuButton,
  Page,
  Search,
  Segment,
  styles,
  useAction,
  useLoad,
  useLocalColors,
  type LocalProps,
} from './LocalSettingsUI'
import {
  communitySkills,
  downloadSkill,
  installSkill,
  listSkills,
  skillManifest,
  toggleSkill,
  type CommunitySkill,
  type Skill,
} from '@/services/phoneSkills'
import { pickSettingsFile } from '@/services/localSettingsFiles'
import { SettingsAction } from './SettingsScreen'

export function PhoneSkillsScreen({ runtime, onBack }: LocalProps) {
  const c = useLocalColors()
  const [query, search] = useState('')
  const [sort, order] = useState<'asc' | 'desc' | 'enabled'>('asc')
  const [sheet, open] = useState<'import' | 'community' | Skill>()
  const { busy, act } = useAction()
  const refresh = useRef(false)
  const load = useCallback(async () => {
    const skills = await listSkills(runtime, refresh.current)
    refresh.current = false
    return skills
      .map(item => ({ ...item, searchText: (item.name + ' ' + item.description).toLowerCase() }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [runtime])
  const data = useLoad(load)
  const sorted = useMemo(() => {
    const items = data.value ?? []
    if (sort === 'desc') return [...items].reverse()
    if (sort === 'enabled')
      return [...items.filter(v => v.enabled), ...items.filter(v => !v.enabled)]
    return items
  }, [data.value, sort])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? sorted.filter(i => i.searchText.includes(q)) : sorted
  }, [sorted, query])
  const toggle = (item: Skill, enabled: boolean) =>
    act(async () => {
      await toggleSkill(runtime, item, enabled)
      data.set(list => list?.map(s => (s.path === item.path ? { ...s, enabled } : s)))
    })
  return (
    <Page
      title="技能"
      onBack={onBack}
      scroll={false}
      actions={
        <>
          <MenuButton
            icon="swap-vertical"
            label="技能排序"
            id="skills-order"
            items={[
              { id: 'skills-asc', title: '名称升序', icon: 'arrow.up', run: () => order('asc') },
              {
                id: 'skills-desc',
                title: '名称降序',
                icon: 'arrow.down',
                run: () => order('desc'),
              },
              {
                id: 'skills-enabled',
                title: '已启用优先',
                icon: 'checkmark.circle',
                run: () => order('enabled'),
              },
            ]}
          />
          <MenuButton
            icon="add"
            label="添加技能"
            id="skills-add"
            items={[
              {
                id: 'skill-import',
                title: '导入技能',
                icon: 'square.and.arrow.down',
                run: () => open('import'),
              },
              {
                id: 'skill-community',
                title: 'ClawHub 技能社区',
                icon: 'globe',
                run: () => open('community'),
              },
            ]}
          />
        </>
      }
    >
      <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
        <Search value={query} onChange={search} placeholder="搜索技能" />
      </View>
      <FlatList
        data={filtered}
        contentContainerStyle={[styles.content, { gap: 0, paddingTop: 20, paddingBottom: 54 }]}
        keyExtractor={item => item.path}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        ListEmptyComponent={
          data.loading || data.error != null ? (
            <LoadState {...data} />
          ) : (
            <Empty title={query ? '未找到技能' : '暂无技能'} icon="cube-outline">
              {query ? '换个关键词试试。' : '点右上角的加号导入技能，或浏览 ClawHub 社区。'}
            </Empty>
          )
        }
        renderItem={({ item, index }) => (
          <View
            style={{
              backgroundColor: c.card,
              borderTopLeftRadius: index ? 0 : 23,
              borderTopRightRadius: index ? 0 : 23,
              borderBottomLeftRadius: index === filtered.length - 1 ? 23 : 0,
              borderBottomRightRadius: index === filtered.length - 1 ? 23 : 0,
            }}
          >
            {index > 0 && <Divider />}
            <View style={styles.row}>
              <Pressable
                accessibilityRole="button"
                style={styles.copy}
                testID={'skill-detail-' + item.path}
                onPress={() => open(item)}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                  <Text variant="bodyLarge" style={{ flexShrink: 1 }} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Ionicons
                    accessibilityLabel={item.scope === 'system' ? '内置' : '本机文件'}
                    name={item.scope === 'system' ? 'cube-outline' : 'document-outline'}
                    color={item.scope === 'system' ? c.green : c.link}
                    size={14}
                  />
                </View>
                <Text variant="bodySmall" style={{ color: c.muted }} numberOfLines={2}>
                  {item.description}
                </Text>
              </Pressable>
              <Switch
                testID={'skill-enabled-' + item.path}
                accessibilityLabel={item.name}
                value={item.enabled}
                disabled={busy || data.loading}
                onValueChange={value => void toggle(item, value)}
              />
              <Ionicons name="chevron-forward" color={c.onSurfaceVariant} size={16} />
            </View>
          </View>
        )}
      />
      {data.value && data.error != null && <LoadState {...data} />}
      {typeof sheet === 'object' && (
        <Page sheet title="技能详情" onBack={() => open(undefined)}>
          <Group>
            <View style={{ padding: 20, gap: 12 }}>
              <Text variant="titleLarge" selectable>
                {sheet.name}
              </Text>
              <Text variant="bodyMedium" selectable>
                {sheet.description}
              </Text>
              <Text variant="bodySmall" selectable style={{ color: c.muted }}>
                {sheet.path}
              </Text>
            </View>
          </Group>
        </Page>
      )}
      {typeof sheet === 'string' && (
        <SkillImporter
          runtime={runtime}
          community={sheet === 'community'}
          onBack={() => open(undefined)}
          onInstalled={() => {
            open(undefined)
            refresh.current = true
            data.retry()
          }}
        />
      )}
    </Page>
  )
}

function Community({ select }: { select: (s: CommunitySkill) => void }) {
  const [query, search] = useState('')
  const [submitted, submit] = useState('')
  const load = useCallback((signal: AbortSignal) => communitySkills(submitted, signal), [submitted])
  const data = useLoad(load)
  const c = useLocalColors()
  const run = () => {
    if (query.trim() === submitted) data.retry()
    else submit(query.trim())
  }
  return (
    <>
      <Search placeholder="在 ClawHub 搜索" value={query} onChange={search} onSubmit={run} />
      <SettingsAction onPress={run} testID="clawhub-search">
        搜索社区
      </SettingsAction>
      <LoadState {...data} />
      {!data.loading &&
        data.error == null &&
        (data.value?.length ? (
          <Group title={submitted ? '搜索结果' : '热门技能'}>
            {data.value.map((item, index) => (
              <View key={item.owner + '/' + item.slug}>
                {index > 0 && <Divider />}
                <Pressable
                  style={styles.row}
                  onPress={() => select(item)}
                  accessibilityRole="button"
                  testID={'clawhub-' + item.owner + '-' + item.slug}
                >
                  <View style={styles.copy}>
                    <Text variant="bodyLarge">{item.displayName}</Text>
                    <Text variant="bodySmall" style={{ color: c.link }}>
                      @{item.owner}/{item.slug}
                    </Text>
                    <Text numberOfLines={2} variant="bodySmall" style={{ color: c.muted }}>
                      {item.summary}
                    </Text>
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={c.muted} />
                </Pressable>
              </View>
            ))}
          </Group>
        ) : (
          <Hint>没有匹配的技能。</Hint>
        ))}
    </>
  )
}

function SkillImporter({
  runtime,
  onBack,
  onInstalled,
  community,
}: LocalProps & { onInstalled: () => void; community: boolean }) {
  const [mode, choose] = useState<'URL' | '粘贴' | '文件'>('URL')
  const [url, setUrl] = useState('')
  const [paste, setPaste] = useState('')
  const [file, setFile] = useState('')
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof skillManifest>>>()
  const [origin, source] = useState('')
  const { busy, act } = useAction()
  const c = useLocalColors()
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  const content = mode === 'URL' ? url : mode === '粘贴' ? paste : file
  const inspect = (entry?: CommunitySkill) =>
    act(async () => {
      try {
        const text =
          entry || mode === 'URL' ? await downloadSkill(entry ?? url, controller.signal) : content
        const manifest = await skillManifest(text)
        source(
          entry
            ? 'ClawHub / @' +
                entry.owner +
                '/' +
                entry.slug +
                (entry.version ? ' · ' + entry.version : '')
            : mode === 'URL'
              ? url
              : mode
        )
        if (!controller.signal.aborted) setPreview(manifest)
      } catch (error) {
        if (!controller.signal.aborted) throw error
      }
    })
  const confirm = () =>
    act(async () => {
      if (preview) {
        await installSkill(runtime, preview)
        onInstalled()
      }
    })
  return (
    <Page
      sheet
      busy={busy && Boolean(preview)}
      dirty={!preview && !community && Boolean(paste.trim())}
      title={preview ? '确认导入' : community ? 'ClawHub 技能社区' : '导入技能'}
      onBack={
        preview
          ? () => setPreview(undefined)
          : () => {
              controller.abort()
              onBack()
            }
      }
      actions={
        preview ? (
          <Action label="导入" id="skill-save" color={c.link} onPress={confirm} />
        ) : !community ? (
          <Action
            label="预览"
            id="skill-preview"
            color={c.link}
            disabled={busy || !content.trim()}
            onPress={() => void inspect()}
          />
        ) : null
      }
    >
      {busy && !preview && <Hint>正在读取技能…</Hint>}
      {preview ? (
        <>
          <Group title={origin}>
            <View style={{ padding: 18, gap: 6 }}>
              <Text variant="titleMedium">{preview.name}</Text>
              <Text>{preview.description}</Text>
            </View>
          </Group>
          <Hint>
            仅导入
            SKILL.md，不含配套脚本和资源。技能可指导智能体执行命令，请检查全文并确认来源可信。
          </Hint>
          <Group>
            <Text selectable style={{ padding: 18 }}>
              {preview.content}
            </Text>
          </Group>
        </>
      ) : community ? (
        <Community select={entry => void inspect(entry)} />
      ) : (
        <>
          <Segment
            id="skill-mode"
            items={['URL', '粘贴', '文件'] as const}
            value={mode}
            onChange={choose}
          />
          {mode === 'URL' ? (
            <Group title="GitHub URL">
              <Field
                id="skill-url"
                keyboardType="url"
                label="github.com/user/repo/blob/main/SKILL.md"
                value={url}
                onChangeText={setUrl}
              />
            </Group>
          ) : mode === '粘贴' ? (
            <Group title="SKILL.md">
              <Field
                id="skill-text"
                multiline
                value={paste}
                label="粘贴完整的技能内容"
                onChangeText={setPaste}
              />
            </Group>
          ) : (
            <SettingsAction
              testID="skill-file"
              onPress={() =>
                void act(async () => {
                  const text = await pickSettingsFile()
                  if (text !== undefined) setFile(text)
                })
              }
            >
              {file ? '已选择 · 重新选取' : '选择 SKILL.md 文件'}
            </SettingsAction>
          )}
        </>
      )}
    </Page>
  )
}
