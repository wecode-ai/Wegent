import { useEffect, useMemo, useState } from 'react'
import { AppState, FlatList, Platform, Pressable, Switch, View } from 'react-native'
import { Text } from 'react-native-paper'
import {
  EnvironmentRefreshRequired,
  environmentStore,
  parseVariables,
  shareVariables,
  validName,
  type Variable,
} from '@/services/phoneEnvironment'
import { pickSettingsFile } from '@/services/localSettingsFiles'
import { confirmNativeAction } from '@/services/errorAlerts'
import { ErrorNotice } from './errors/ErrorNotice'
import {
  Action,
  Divider,
  Empty,
  Field,
  Glass,
  Group,
  Hint,
  LoadState,
  Page,
  Search,
  styles,
  useAction,
  useLoad,
  useLocalColors,
  type LocalProps,
} from './LocalSettingsUI'

const blank: Variable = { name: '', value: '', note: '', shell: false }
export function PhoneEnvironmentScreen({ runtime, onBack }: LocalProps) {
  const store = useMemo(() => environmentStore(runtime), [runtime])
  const state = useLoad(store.read)
  const [invalid, invalidate] = useState<EnvironmentRefreshRequired>()
  const c = useLocalColors()
  const { act, busy } = useAction()
  const [query, filter] = useState('')
  const [visible, reveal] = useState('')
  const [copied, copy] = useState('')
  const [initial, edit] = useState<Variable>()
  const [incoming, preview] = useState<Variable[]>()
  useEffect(() => {
    const sub = AppState.addEventListener('change', status => {
      if (status !== 'active') {
        reveal('')
        copy('')
      }
    })
    return () => sub.remove()
  }, [])
  const list = state.value?.entries ?? []
  const commit = async (next: Variable[]) => {
    if (!state.value) return
    try {
      state.set(await store.save(state.value, next))
    } catch (error) {
      if (!(error instanceof EnvironmentRefreshRequired)) throw error
      state.set(undefined)
      invalidate(error)
    }
    edit(undefined)
    preview(undefined)
    reveal('')
    copy('')
  }
  const save = (draft: Variable) =>
    act(async () => {
      const original = initial?.name
      const next = original
        ? list.map(row => (row.name === original ? draft : row))
        : [...list, draft]
      await commit(next)
    })
  const remove = (original: string) =>
    confirmNativeAction('删除变量', '将从本机和后续 Shell 配置中移除该变量。', {
      confirmLabel: '删除',
      destructive: true,
      onConfirm: () => act(() => commit(list.filter(v => v.name !== original))),
    })
  const loadFile = () =>
    act(async () => {
      const text = await pickSettingsFile()
      if (text === undefined) return
      const entries = parseVariables(text)
      if (!entries.length) throw new Error('文件中没有可导入的变量。')
      const existing = names
      if (entries.some(row => existing.has(row.name)))
        throw new Error('文件中有同名变量，没有覆盖或导入任何内容。')
      preview(entries)
    })
  const exportFile = () =>
    confirmNativeAction('导出明文变量', 'JSON 文件包含全部变量值，请只保存到可信位置。', {
      confirmLabel: '继续',
      onConfirm: () => act(() => shareVariables(list)),
    })
  const q = query.trim().toLowerCase()
  const rows = useMemo(
    () => (q ? list.filter(v => v.name.toLowerCase().includes(q)) : list),
    [list, q]
  )
  const count = useMemo(() => list.filter(v => v.shell).length, [list])
  const names = useMemo(() => new Set(list.map(v => v.name)), [list])
  if (!state.value) {
    const error = invalid ?? state.error
    return (
      <Page title="环境变量" onBack={onBack}>
        {error instanceof EnvironmentRefreshRequired ? (
          <ErrorNotice
            testID="variable-refresh-required"
            title={error.cause ? error.message : '请先核对本机 Shell 配置'}
            error={error.cause ?? error}
            onRetry={() => {
              invalidate(undefined)
              state.retry()
            }}
          />
        ) : (
          <LoadState {...state} />
        )}
      </Page>
    )
  }
  return (
    <Page
      title="环境变量"
      scroll={false}
      onBack={onBack}
      actions={
        <Action
          icon="add"
          id="variable-add"
          label="添加变量"
          onPress={() => edit(blank)}
          disabled={busy}
        />
      }
      tabs={
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Search placeholder="按名称筛选" value={query} onChange={filter} />
          </View>
          <Glass>
            <Action
              icon="download-outline"
              id="variable-import"
              label="导入变量"
              onPress={loadFile}
              disabled={busy}
            />
            <Action
              icon="share-outline"
              id="variable-export"
              label="导出变量"
              onPress={exportFile}
              disabled={busy || !list.length}
            />
          </Glass>
        </View>
      }
    >
      <FlatList
        data={rows}
        keyExtractor={v => v.name}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        contentContainerStyle={[styles.content, { gap: 0 }]}
        ListHeaderComponent={
          <View style={{ gap: 10, paddingBottom: 24 }}>
            <View style={{ gap: 10 }}>
              <Group>
                <View style={styles.row}>
                  <Text variant="bodyLarge" style={{ flex: 1 }}>
                    本机 Shell
                  </Text>
                  <Text style={{ color: c.muted }}>已授权 {count} 项</Text>
                </View>
              </Group>
              <Hint>默认仅存入本机钥匙串。授权后会写入 Codex 配置，请勿在命令输出中打印密钥。</Hint>
            </View>
          </View>
        }
        renderItem={({ item: v, index: i }) => (
          <View
            style={{
              backgroundColor: c.card,
              borderTopLeftRadius: i ? 0 : 23,
              borderTopRightRadius: i ? 0 : 23,
              borderBottomLeftRadius: i === rows.length - 1 ? 23 : 0,
              borderBottomRightRadius: i === rows.length - 1 ? 23 : 0,
            }}
          >
            {i > 0 && <Divider />}
            <View style={[styles.row, { gap: 0, paddingRight: 6 }]}>
              <Pressable
                style={styles.copy}
                testID={'variable-edit-' + v.name}
                accessibilityRole="button"
                onPress={() => edit(v)}
              >
                <Text
                  variant="bodyLarge"
                  style={{ fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' }}
                  numberOfLines={1}
                >
                  {v.name}
                </Text>
                <Text style={{ color: c.muted }} numberOfLines={visible === v.name ? undefined : 1}>
                  {visible === v.name ? v.value : '••••••••••••'}
                </Text>
                {v.note && (
                  <Text variant="bodySmall" style={{ color: c.muted }}>
                    {v.note}
                  </Text>
                )}
                {v.shell && (
                  <Text variant="bodySmall" style={{ color: c.link }}>
                    可供本机 Shell 使用
                  </Text>
                )}
              </Pressable>
              <Action
                id={'variable-reveal-' + v.name}
                icon={visible === v.name ? 'eye-off-outline' : 'eye-outline'}
                color={c.muted}
                label={visible === v.name ? '隐藏' : '显示'}
                onPress={() => reveal(visible === v.name ? '' : v.name)}
              />
              <Action
                id={'variable-copy-' + v.name}
                icon={copied === v.name ? 'checkmark' : 'copy-outline'}
                color={c.muted}
                label={copied === v.name ? '已复制' : '复制'}
                onPress={() =>
                  void act(async () => {
                    const clipboard = await import('expo-clipboard')
                    if (!(await clipboard.setStringAsync(v.value)))
                      throw new Error('请检查剪贴板权限。')
                    copy(v.name)
                  })
                }
              />
            </View>
          </View>
        )}
        ListEmptyComponent={
          <Empty icon="key-outline" title={q ? '未找到变量' : '暂无环境变量'}>
            {q ? '换个名称试试。' : '点加号添加，或导入 .env 和 JSON 文件。'}
          </Empty>
        }
      />
      {incoming && (
        <Page
          title="确认导入"
          sheet
          busy={busy}
          scroll={false}
          onBack={() => preview(undefined)}
          actions={
            <Action
              id="variable-import-confirm"
              color={c.link}
              label="导入"
              onPress={() => void act(() => commit([...list, ...incoming]))}
            />
          }
        >
          <FlatList
            data={incoming}
            keyExtractor={item => item.name}
            contentContainerStyle={[styles.content, { gap: 0 }]}
            ListHeaderComponent={
              <View style={{ paddingBottom: 18 }}>
                <Hint>将导入 {incoming.length} 个变量。默认存入本机钥匙串，未授权给 Shell。</Hint>
              </View>
            }
            renderItem={({ item, index }) => (
              <View
                style={{
                  backgroundColor: c.card,
                  borderTopLeftRadius: index === 0 ? 20 : 0,
                  borderTopRightRadius: index === 0 ? 20 : 0,
                  borderBottomLeftRadius: index === incoming.length - 1 ? 20 : 0,
                  borderBottomRightRadius: index === incoming.length - 1 ? 20 : 0,
                }}
              >
                {index > 0 && <Divider />}
                <View style={{ gap: 4, padding: 16 }}>
                  <Text variant="bodyLarge">{item.name}</Text>
                  <Text style={{ color: c.muted }}>••••••••</Text>
                </View>
              </View>
            )}
          />
        </Page>
      )}
      {initial && (
        <VariableEditor
          initial={initial}
          names={names}
          onBack={() => edit(undefined)}
          save={save}
          busy={busy}
          remove={() => remove(initial.name)}
        />
      )}
    </Page>
  )
}

function VariableEditor({
  initial,
  names,
  onBack,
  save,
  busy,
  remove,
}: {
  initial: Variable
  names: Set<string>
  onBack: () => void
  save: (draft: Variable) => void
  busy: boolean
  remove: () => void
}) {
  const [draft, edit] = useState(initial)
  const original = initial.name
  const duplicate = original !== draft.name && names.has(draft.name)
  const c = useLocalColors()
  const [showValue, show] = useState(false)
  useEffect(() => {
    const sub = AppState.addEventListener('change', status => {
      if (status !== 'active') show(false)
    })
    return () => sub.remove()
  }, [])
  return (
    <Page
      sheet
      busy={busy}
      dirty={
        draft.name !== initial.name ||
        draft.value !== initial.value ||
        draft.note !== initial.note ||
        draft.shell !== initial.shell
      }
      title={original ? '编辑变量' : '添加变量'}
      onBack={onBack}
      actions={
        <Action
          id="variable-save"
          color={c.link}
          label={original ? '保存' : '添加'}
          disabled={!validName(draft.name) || !draft.value || duplicate}
          onPress={() => save(draft)}
        />
      }
    >
      <Group title="名称">
        <Field
          id="variable-name"
          label="名称"
          value={draft.name}
          onChangeText={name => edit({ ...draft, name })}
          autoFocus={!original}
        />
      </Group>
      {duplicate ? (
        <Hint>已有同名变量。</Hint>
      ) : draft.name && !validName(draft.name) ? (
        <Hint>请使用字母、数字和下划线，首位不能为数字。</Hint>
      ) : null}
      <Group title="值">
        <Field
          id="variable-value"
          label="值"
          secureTextEntry={!showValue}
          autoComplete="off"
          textContentType="none"
          value={draft.value}
          onChangeText={value => edit({ ...draft, value })}
          after={
            <Action
              label={showValue ? '隐藏' : '显示'}
              id="variable-show-value"
              color={c.muted}
              icon={showValue ? 'eye-off-outline' : 'eye-outline'}
              onPress={() => show(!showValue)}
            />
          }
        />
      </Group>
      <Group title="备注">
        <Field
          id="variable-note"
          label="描述此变量的用途（可选）"
          multiline
          value={draft.note}
          onChangeText={note => edit({ ...draft, note })}
        />
      </Group>
      <View style={{ gap: 10 }}>
        <Group>
          <View style={styles.row}>
            <Text variant="bodyLarge" style={{ flex: 1 }}>
              允许本机 Shell 使用
            </Text>
            <Switch
              style={styles.rowSwitch}
              testID="variable-shell"
              accessibilityLabel="允许本机 Shell 使用"
              value={draft.shell}
              onValueChange={shell => edit({ ...draft, shell })}
            />
          </View>
        </Group>
        <Hint>
          开启后，变量值会以明文保存在本机执行环境的配置中。新会话中的命令可读取它，命令输出可能发送给模型。
        </Hint>
      </View>
      {original && (
        <Group>
          <Action
            label="删除变量"
            id="variable-delete"
            onPress={remove}
            color={c.error}
            disabled={busy}
          />
        </Group>
      )}
    </Page>
  )
}
