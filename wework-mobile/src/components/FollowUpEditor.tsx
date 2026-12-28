import { conversationBody } from './conversationLayout'
import { useRef, useState } from 'react'
import { Button, Dialog, Portal, Text, TextInput } from 'react-native-paper'
import { showErrorAlert } from '@/services/errorAlerts'

export function FollowUpEditor({
  content,
  title,
  hint,
  action,
  onSave,
  onClose,
  allowEmpty,
}: {
  content: string
  title: string
  hint: string
  action: string
  onSave: (value: string) => Promise<void> | void
  onClose: () => void
  allowEmpty?: boolean
}) {
  const [value, setValue] = useState(content)
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const save = async () => {
    if (pending.current || (!value.trim() && !allowEmpty)) return
    pending.current = true
    setSaving(true)
    try {
      await onSave(value.trim() ? value : '')
      onClose()
    } catch (cause) {
      showErrorAlert(cause, { title: '修改失败' })
      pending.current = false
      setSaving(false)
    }
  }
  return (
    <Portal>
      <Dialog
        visible
        onDismiss={saving ? undefined : onClose}
        dismissable={!saving}
        testID="follow-up-editor"
      >
        <Dialog.Title>{title}</Dialog.Title>
        <Dialog.Content>
          <Text variant="bodyMedium" style={{ marginBottom: 12 }}>
            {hint}
          </Text>
          <TextInput
            testID="follow-up-edit-input"
            accessibilityLabel={title}
            mode="outlined"
            multiline
            autoFocus
            editable={!saving}
            value={value}
            onChangeText={setValue}
            style={{ ...conversationBody, minHeight: 96, maxHeight: 180 }}
          />
        </Dialog.Content>
        <Dialog.Actions>
          <Button testID="follow-up-edit-cancel" disabled={saving} onPress={onClose}>
            取消
          </Button>
          <Button
            testID="follow-up-edit-save"
            loading={saving}
            disabled={saving || (!value.trim() && !allowEmpty) || value === content}
            onPress={save}
          >
            {action}
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  )
}
