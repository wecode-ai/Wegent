import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { BackHandler, Keyboard, StyleSheet, TextInput, View } from 'react-native'
import { Button, Dialog, Portal, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { RuntimeTaskAddress } from '@/types/runtime'
import { ConversationMenuNative } from './ConversationMenuNative'
import type { ConversationMenuAction } from './ConversationMenuNative.types'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { ErrorNotice } from './errors/ErrorNotice'
import { NativeErrorAlert } from './errors/NativeErrorAlert'

export interface ConversationMenuActions {
  threadId: string | null
  canPin: boolean
  pinned: boolean
  onPin: () => Promise<void>
  onRename: (title: string) => Promise<void>
  onArchive: () => Promise<void>
  onSettings: () => void
}

interface Props extends ConversationMenuActions {
  address: RuntimeTaskAddress | null
  title: string
  compact?: boolean
  listItem?: boolean
  testID?: string
  renderRow?: (input: {
    disabled: boolean
    onLongPress?: () => void
    onArchive: () => void
  }) => ReactElement
  onAction?: () => void
}

export function ConversationMenu(props: Props) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const files = useMobileFilePreview()
  const pending = useRef(false)
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(props.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    if (!renaming && !error) return
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!pending.current) {
        setRenaming(false)
        setError(null)
      }
      return true
    })
    return () => listener.remove()
  }, [error, renaming])

  const run = async (action: () => unknown, afterSuccess?: () => void) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await action()
      afterSuccess?.()
    } catch (cause) {
      setError(cause)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const actions: ConversationMenuAction[] = [
    {
      id: 'conversation-pin',
      title: props.pinned ? '取消置顶' : '置顶',
      icon: props.pinned ? 'pin.slash' : 'pin',
      disabled: busy || !props.canPin,
      section: 'conversation',
    },
    {
      id: 'conversation-rename',
      title: '重命名',
      icon: 'pencil',
      disabled: busy || !props.address,
      section: 'conversation',
    },
    {
      id: 'conversation-copy-id',
      title: '复制对话串 ID',
      icon: 'doc.on.doc',
      disabled: busy || !props.address || !props.threadId,
      section: 'conversation',
    },
    {
      id: 'conversation-archive',
      title: '归档',
      icon: 'archivebox',
      disabled: busy || !props.address,
      destructive: true,
      section: 'conversation',
    },
    {
      id: 'conversation-changes',
      title: '更改',
      icon: 'arrow.triangle.branch',
      disabled: busy || !files?.target,
      section: 'workspace',
    },
    {
      id: 'conversation-files',
      title: '文件',
      icon: 'folder',
      disabled: busy || !files?.target,
      section: 'workspace',
    },
    {
      id: 'conversation-settings',
      title: '连接设置',
      icon: 'gearshape',
      disabled: busy,
      section: 'settings',
    },
  ]
  const visibleActions = props.listItem
    ? actions.filter(action => action.section === 'conversation')
    : actions
  const select = (id: string) => {
    const action = actions.find(item => item.id === id)
    if (!action || action.disabled || pending.current || renaming || error) return
    props.onAction?.()
    Keyboard.dismiss()
    // Native menus dismiss themselves when an item is selected. Dialogs and
    // navigation do not depend on an iOS open/close callback or animation timer.
    switch (id) {
      case 'conversation-pin':
        void run(props.onPin)
        break
      case 'conversation-rename':
        setTitle(props.title)
        setError(null)
        setRenaming(true)
        break
      case 'conversation-copy-id':
        void run(() => Clipboard.setStringAsync(props.threadId!))
        break
      case 'conversation-archive':
        void run(props.onArchive)
        break
      case 'conversation-changes':
        void run(() => files?.openChangesBrowser())
        break
      case 'conversation-files':
        void run(() => files?.openBrowser())
        break
      case 'conversation-settings':
        void run(props.onSettings)
        break
    }
  }
  const dismiss = () => {
    if (pending.current) return
    setRenaming(false)
    setError(null)
  }
  const width = props.compact ? 44 : 54

  return (
    <>
      <ConversationMenuNative
        actions={visibleActions}
        colorScheme={theme.dark ? 'dark' : 'light'}
        disabled={busy || renaming || Boolean(error)}
        onSelect={select}
        testID={props.testID}
        triggerTestID={props.testID ? `${props.testID}-trigger` : undefined}
        title={props.title}
        trigger={props.renderRow ? 'longPress' : 'press'}
        width={props.renderRow ? undefined : width}
      >
        {props.renderRow ? (
          trigger =>
            props.renderRow!({ ...trigger, onArchive: () => select('conversation-archive') })
        ) : (
          <View
            accessible={false}
            style={{ width, height: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Ionicons color={theme.colors.onSurface} name="ellipsis-horizontal" size={25} />
          </View>
        )}
      </ConversationMenuNative>
      {renaming ? (
        <Portal>
          <Dialog
            visible
            onDismiss={dismiss}
            dismissable={!busy}
            style={{
              borderRadius: 28,
              backgroundColor: tokens.cardSurface,
              borderWidth: 0.5,
              borderColor: tokens.cardBorder,
            }}
            testID="conversation-rename-dialog"
          >
            <Dialog.Title style={{ fontWeight: '700' }}>重命名</Dialog.Title>
            <Dialog.Content style={{ gap: 12 }}>
              <View
                style={[
                  renameInputStyles.field,
                  { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
                ]}
              >
                <TextInput
                  autoFocus
                  accessibilityLabel="会话名称"
                  editable={!busy}
                  placeholder="输入会话名称"
                  placeholderTextColor={theme.colors.onSurfaceVariant}
                  returnKeyType="done"
                  style={[renameInputStyles.input, { color: theme.colors.onSurface }]}
                  value={title}
                  onChangeText={setTitle}
                  testID="conversation-rename-input"
                />
              </View>
              {error ? (
                <ErrorNotice
                  error={error}
                  title="未能重命名会话"
                  testID="conversation-rename-error"
                />
              ) : null}
            </Dialog.Content>
            <Dialog.Actions style={{ gap: 8, paddingBottom: 16, paddingHorizontal: 20 }}>
              <Button
                mode="contained-tonal"
                buttonColor={tokens.compactTagBg}
                textColor={theme.colors.onSurface}
                style={{ borderRadius: 22 }}
                disabled={busy}
                onPress={dismiss}
                testID="conversation-rename-cancel"
              >
                取消
              </Button>
              <Button
                mode="contained"
                buttonColor={tokens.primaryFill}
                textColor={tokens.primaryInk}
                style={{ borderRadius: 22 }}
                disabled={busy || !title.trim()}
                loading={busy}
                onPress={() => {
                  if (title.trim())
                    void run(
                      () => props.onRename(title.trim()),
                      () => setRenaming(false)
                    )
                }}
                testID="conversation-rename-save"
              >
                保存
              </Button>
            </Dialog.Actions>
          </Dialog>
        </Portal>
      ) : error ? (
        <NativeErrorAlert error={error} onDismiss={dismiss} />
      ) : null}
    </>
  )
}

const renameInputStyles = StyleSheet.create({
  field: {
    minHeight: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    justifyContent: 'center',
  },
  input: {
    minHeight: 48,
    fontSize: 16,
    paddingVertical: 0,
  },
})
