import * as Clipboard from 'expo-clipboard'
import { useCallback, useEffect, useState } from 'react'
import type { GestureResponderEvent } from 'react-native'

import { editableGuidance } from '@/domain/editableGuidance'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import type { ChatMessage } from '@/types/runtime'
import type { MessageMenuAnchor } from './MessageContextMenu'

interface Selection {
  anchor: MessageMenuAnchor
  filename?: string
  message: ChatMessage
}

export function useMessageMenu(
  dataKey: string,
  messages: ChatMessage[],
  running: boolean,
  followUp?: MobileFollowUp
) {
  const [selection, setSelection] = useState<Selection>()
  const [editing, setEditing] = useState<{ target: ChatMessage; append: boolean }>()
  useEffect(() => {
    setSelection(undefined)
    setEditing(undefined)
  }, [dataKey])

  const openMessageMenu = useCallback(
    (message: ChatMessage, event: GestureResponderEvent, filename?: string) => {
      if (!(filename ?? message.content).trim() && !message.runtimeGuidance) return
      setSelection({
        message,
        filename,
        anchor: { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY },
      })
    },
    []
  )

  const selected = selection?.message
  const correction =
    selected?.runtimeGuidance &&
    followUp?.canGuide &&
    followUp.correct &&
    (running || editableGuidance(messages, selected.id))
      ? {
          label: running ? '追加纠正' : '修改并继续',
          open: () => {
            setSelection(undefined)
            setEditing({ target: selected, append: running })
          },
        }
      : undefined
  const content = selection?.filename ?? selected?.content
  const onCopy = content?.trim()
    ? () => {
        setSelection(undefined)
        void Clipboard.setStringAsync(content)
      }
    : undefined
  return {
    editing,
    setEditing,
    openMessageMenu,
    menu: {
      anchor: selection?.anchor ?? null,
      correction,
      copyFilename: selection?.filename !== undefined,
      onCopy,
      onDismiss: () => setSelection(undefined),
    },
  }
}
