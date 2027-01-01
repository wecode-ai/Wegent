import { useState, useMemo, useCallback, useReducer } from 'react'
import { Pressable, Switch, View } from 'react-native'
import Ionicons from '@expo/vector-icons/Ionicons'
import { Text } from 'react-native-paper'
import { confirmNativeAction } from '@/services/errorAlerts'
import { pickSettingsFile } from '@/services/localSettingsFiles'
import {
  phoneMcp,
  parseServers,
  type CustomMcpConfig,
  type CustomMcpEdit,
} from '@/services/phoneMcp'
import {
  createMcpDraft,
  type McpDraft,
  type McpRowGroup,
} from '../../../wework/dsh/ui-plugin-center/src/mcp/customMcpForm'
import { SettingsAction } from './SettingsScreen'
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
  Segment,
  styles,
  useAction,
  useLoad,
  useLocalColors,
  type LocalProps,
} from './LocalSettingsUI'

type Editor = { name: string; config: CustomMcpConfig; edit?: CustomMcpEdit }
export function PhoneMcpScreen({ runtime, onBack }: LocalProps) {
  const c = useLocalColors()
  const { service, run } = useMemo(() => phoneMcp(runtime), [runtime])
  const read = useCallback(() => run(() => service.list()), [service, run])
  const state = useLoad(read)
  const [screen, open] = useState<'json' | Editor>()
  const { act, busy } = useAction()
  const list = state.value
  const finish = () => {
    open(undefined)
    state.retry()
  }
  const save = (name: string, config: CustomMcpConfig) =>
    act(async () => {
      if (!screen || screen === 'json') return
      const { edit } = screen
      await run(() => (edit ? edit.save(config) : service.create(name, config)))
      finish()
    })
  const remove = (name: string) =>
    confirmNativeAction('删除服务器', '确定删除“' + name + '”及其连接配置？', {
      destructive: true,
      confirmLabel: '删除',
      onConfirm: () =>
        act(async () => {
          if (!list) return
          await run(() => service.remove(name, list.version))
          finish()
        }),
    })
  return (
    <Page
      title="MCP 集成"
      onBack={onBack}
      actions={
        <MenuButton
          id="mcp-add"
          label="添加 MCP"
          icon="add"
          items={[
            {
              id: 'mcp-manual',
              title: '添加服务器',
              icon: 'plus',
              run: () => open({ name: '', config: {} }),
            },
            { id: 'mcp-import', title: '导入 JSON', icon: 'doc.text', run: () => open('json') },
          ]}
        />
      }
    >
      <LoadState {...state} />
      {list?.items.length === 0 && (
        <Empty icon="extension-puzzle-outline" title="暂无 MCP 服务器">
          添加 MCP 服务器，为智能体提供额外工具。点右上角的加号手动添加，或导入 JSON 配置。
        </Empty>
      )}
      {!!list?.items.length && (
        <Group>
          {list.items.map((item, index) => (
            <View key={item.name}>
              {index > 0 && <Divider />}
              <View style={styles.row}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.copy}
                  disabled={busy || state.loading}
                  testID={'mcp-edit-' + item.name}
                  onPress={() =>
                    void act(async () => {
                      const edit = await run(() => service.read(item.name))
                      open({ name: item.name, config: edit.config, edit })
                    })
                  }
                >
                  <Text variant="bodyLarge">{item.name}</Text>
                  <Text variant="bodySmall" style={{ color: c.muted }}>
                    {item.transport === 'http' ? 'HTTP' : 'stdio'}
                  </Text>
                </Pressable>
                <Switch
                  style={styles.rowSwitch}
                  accessibilityLabel={item.name}
                  testID={'mcp-toggle-' + item.name}
                  value={item.enabled}
                  disabled={busy || state.loading}
                  onValueChange={value =>
                    void act(async () => {
                      await run(() => service.setEnabled(item.name, value, list.version))
                      state.retry()
                    })
                  }
                />
                <Ionicons name="chevron-forward" size={16} color={c.muted} />
              </View>
            </View>
          ))}
        </Group>
      )}
      {screen === 'json' && <JsonImport onBack={() => open(undefined)} select={open} />}
      {screen && screen !== 'json' && (
        <McpEditor
          item={screen}
          busy={busy}
          onBack={() => open(undefined)}
          save={save}
          remove={remove}
        />
      )}
    </Page>
  )
}

function JsonImport({ onBack, select }: { onBack: () => void; select: (item: Editor) => void }) {
  const [text, change] = useState('')
  const [entries, set] = useState<Editor[]>()
  const { act, busy } = useAction()
  const update = (value: string) => {
    set(undefined)
    change(value)
  }
  return (
    <Page
      title="导入 JSON"
      dirty={Boolean(text.trim())}
      sheet
      busy={busy}
      onBack={onBack}
      actions={
        <Action
          id="mcp-parse"
          label="解析"
          disabled={!text.trim()}
          onPress={() => void act(async () => set(parseServers(text)))}
        />
      }
    >
      <Group title="服务器配置">
        <Field
          id="mcp-json"
          label='{"mcpServers":{"example":{"url":"https://…"}}}'
          multiline
          value={text}
          onChangeText={update}
        />
      </Group>
      <SettingsAction
        secondary
        testID="mcp-file"
        onPress={() =>
          void act(async () => {
            const content = await pickSettingsFile()
            if (content !== undefined) update(content)
          })
        }
      >
        选择 JSON 文件
      </SettingsAction>
      {entries && (
        <Group title="选择服务器，核对后保存">
          {entries.map(item => (
            <Action
              key={item.name}
              label={item.name}
              id={'mcp-select-' + item.name}
              onPress={() => select(item)}
            />
          ))}
        </Group>
      )}
    </Page>
  )
}

function McpEditor({
  onBack,
  item,
  busy,
  save,
  remove,
}: {
  onBack: () => void
  item: Editor
  busy: boolean
  save: (name: string, config: CustomMcpConfig) => void
  remove: (name: string) => void
}) {
  const c = useLocalColors()
  const [name, setName] = useState(item.name)
  const [description, note] = useState(item.config.description ?? '')
  const [mode, choose] = useState<'HTTP' | 'stdio'>(item.config.command ? 'stdio' : 'HTTP')
  const [auth, authorize] = useState<'无' | 'Bearer'>(
    item.config.bearer_token_env_var ? 'Bearer' : '无'
  )
  const [drafts] = useState(() => ({
    HTTP: createMcpDraft('http', item.config, { emptyRows: false }),
    stdio: createMcpDraft('stdio', item.config, { emptyRows: false }),
  }))
  const [url, setUrl] = useState(item.config.url ?? '')
  const [cwd, setCwd] = useState(item.config.cwd ?? '')
  const [command, setCommand] = useState(item.config.command ?? '')
  const [token, setToken] = useState(item.config.bearer_token_env_var ?? '')
  const [, redraw] = useReducer(n => n + 1, 0)
  const draft = drafts[mode]
  const http = mode === 'HTTP'
  const valid = name.trim() && draft.valid && (!http || auth === '无' || token.trim())
  const rows = (group: McpRowGroup, title: string) => (
    <Rows key={group} group={group} title={title} draft={draft} redraw={redraw} />
  )
  return (
    <Page
      dirty={
        name !== item.name ||
        description !== (item.config.description ?? '') ||
        drafts.HTTP.changed ||
        drafts.stdio.changed ||
        mode !== (item.config.command ? 'stdio' : 'HTTP')
      }
      title={item.edit ? '编辑服务器' : '添加服务器'}
      sheet
      busy={busy}
      onBack={onBack}
      actions={
        <Action
          id="mcp-save"
          label="保存"
          color={c.link}
          disabled={!valid || busy}
          onPress={() =>
            save(name.trim(), { ...draft.config(), description: description.trim() || undefined })
          }
        />
      }
    >
      <Group>
        <Field
          id="mcp-name"
          label="服务器名称"
          editable={!item.edit}
          value={name}
          onChangeText={setName}
        />
        <Divider />
        <View style={styles.row}>
          <Text variant="bodyLarge">传输</Text>
          <View style={{ flex: 1, marginLeft: 22 }}>
            <Segment
              id="mcp-mode"
              value={mode}
              items={['HTTP', 'stdio'] as const}
              onChange={choose}
            />
          </View>
        </View>
      </Group>
      {http ? (
        <>
          <Group title="服务器 URL">
            <Field
              id="mcp-url"
              label="https://…"
              value={url}
              keyboardType="url"
              onChangeText={v => {
                setUrl(v)
                draft.set('url', v)
              }}
            />
          </Group>
          {rows('http_headers', '自定义请求头')}
          <Group>
            <View style={styles.row}>
              <Text variant="bodyLarge">认证方式</Text>
              <View style={{ flex: 1, marginLeft: 22 }}>
                <Segment
                  id="mcp-auth"
                  items={['无', 'Bearer'] as const}
                  value={auth}
                  onChange={v => {
                    authorize(v)
                    draft.set('bearer_token_env_var', v === '无' ? '' : token)
                  }}
                />
              </View>
            </View>
            {auth === 'Bearer' && (
              <>
                <Divider />
                <Field
                  id="mcp-token"
                  label="令牌环境变量名"
                  value={token}
                  onChangeText={v => {
                    setToken(v)
                    draft.set('bearer_token_env_var', v)
                  }}
                />
              </>
            )}
          </Group>
          {rows('env_http_headers', '从进程环境读取的请求头')}
          <Hint>
            Bearer 和变量请求头读取 MCP 进程环境，与 Shell 变量分开。也可以在自定义请求头中添加
            Authorization。
          </Hint>
        </>
      ) : (
        <>
          <Group title="启动命令">
            <Field
              id="mcp-command"
              label="命令或可执行文件路径"
              value={command}
              onChangeText={v => {
                setCommand(v)
                draft.set('command', v)
              }}
            />
            <Divider />
            <Field
              id="mcp-cwd"
              label="工作目录（可选）"
              value={cwd}
              onChangeText={v => {
                setCwd(v)
                draft.set('cwd', v)
              }}
            />
          </Group>
          {rows('args', '命令参数')}
          {rows('env', '环境变量')}
          {rows('env_vars', '继承的进程变量')}
          <Hint>该命令会在手机的 Linux 环境里运行，请仅添加可信服务器。</Hint>
        </>
      )}
      <Group title="备注">
        <Field label="可选描述" id="mcp-note" value={description} onChangeText={note} />
      </Group>
      {draft.issue && (
        <Text style={{ color: c.error }}>
          {draft.issue.code === 'invalid_url'
            ? '请输入有效的 HTTP 或 HTTPS 地址。'
            : '请检查重复或格式错误的请求头和变量名。'}
        </Text>
      )}
      {item.edit && (
        <Group>
          <Action
            label="删除服务器"
            id="mcp-delete"
            color={c.error}
            disabled={busy}
            onPress={() => remove(item.name)}
          />
        </Group>
      )}
    </Page>
  )
}

function Rows({
  title,
  group,
  draft,
  redraw,
}: {
  title: string
  group: McpRowGroup
  draft: McpDraft
  redraw: () => void
}) {
  const c = useLocalColors()
  const rows = draft.rows(group)
  const multiple = group !== 'args' && group !== 'env_vars'
  const header = group.includes('headers')
  return (
    <Group title={title}>
      {rows.map(row => (
        <View key={row.id}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <View style={{ flex: 1 }}>
              <Field
                id={'mcp-' + row.id}
                label={header ? '请求头名称' : group === 'args' ? '参数' : '变量名'}
                value={row.key}
                onChangeText={v => {
                  draft.editRow(row, 'key', v)
                  redraw()
                }}
              />
              {multiple && (
                <Field
                  secureTextEntry={group !== 'env_http_headers'}
                  id={'mcp-' + row.id + '-value'}
                  label={group === 'env_http_headers' ? '变量名' : '值'}
                  value={row.value}
                  onChangeText={v => {
                    draft.editRow(row, 'value', v)
                    redraw()
                  }}
                />
              )}
            </View>
            <Action
              icon="remove-circle-outline"
              label="移除"
              color={c.error}
              id={'mcp-remove-' + row.id}
              onPress={() => {
                draft.remove(row)
                redraw()
              }}
            />
          </View>
          <Divider />
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        testID={'mcp-add-' + group}
        style={styles.row}
        onPress={() => {
          draft.add(group)
          redraw()
        }}
      >
        <Ionicons name="add-circle-outline" size={23} color={c.link} />
        <Text variant="bodyLarge" style={{ color: c.link }}>
          添加
        </Text>
      </Pressable>
    </Group>
  )
}
