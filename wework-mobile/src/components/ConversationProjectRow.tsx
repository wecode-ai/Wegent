import Ionicons from '@expo/vector-icons/Ionicons'
import { memo } from 'react'
import { Pressable, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import type { ConversationProjectGroup } from '@/domain/conversationList'
import type { RuntimeDeviceWorkspace, RuntimeProjectRef } from '@/types/runtime'
import type { conversationListStyles } from './conversationListStyles'
import { AnimatedFolderIcon } from './FolderToggleIcons'
import { ProjectMenu, type ProjectMenuActions } from './ProjectMenu'

interface Props {
  group: ConversationProjectGroup
  expanded: boolean
  showSeparator: boolean
  canCreateWorkspace: boolean
  reduceMotion: boolean
  styles: ReturnType<typeof conversationListStyles>
  actions?: ProjectMenuActions
  onToggle: (key: string, expanded: boolean) => void
  onNewConversation: (workspace?: RuntimeDeviceWorkspace, project?: RuntimeProjectRef) => void
}

export const ConversationProjectRow = memo(function ConversationProjectRow({
  group,
  expanded,
  showSeparator,
  canCreateWorkspace,
  reduceMotion,
  styles,
  actions,
  onToggle,
  onNewConversation,
}: Props) {
  const theme = useTheme()
  return (
    <View style={styles.projectCardRow}>
      {showSeparator ? <View style={styles.cardSeparator} /> : null}
      <View style={styles.projectRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => onToggle(group.key, expanded)}
          style={({ pressed }) => [styles.projectMain, pressed && styles.rowPressed]}
          testID={`project-${group.name}`}
        >
          <View style={styles.projectIconSlot}>
            <AnimatedFolderIcon
              color={theme.colors.onSurfaceVariant}
              expanded={expanded}
              reduceMotion={reduceMotion}
            />
          </View>
          <View style={styles.projectLabel}>
            <Text numberOfLines={1} style={styles.projectName} variant="titleMedium">
              {group.name}
            </Text>
            {group.projectWork?.project.pinned ? (
              <Ionicons name="pin-outline" size={15} color={theme.colors.onSurfaceVariant} />
            ) : null}
            {group.detail ? (
              <Text numberOfLines={1} style={styles.projectDetail}>
                {group.detail}
              </Text>
            ) : null}
          </View>
        </Pressable>
        {group.projectWork && actions ? (
          <ProjectMenu hasTasks={group.hasTasks} project={group.projectWork} actions={actions} />
        ) : null}
        <Pressable
          accessibilityLabel={`在 ${group.name} 中新建聊天`}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canCreateWorkspace }}
          disabled={!canCreateWorkspace}
          hitSlop={4}
          onPress={() =>
            group.projectWork
              ? onNewConversation(group.workspace, group.projectWork.project)
              : onNewConversation(group.workspace)
          }
          style={styles.projectComposeGlass}
          testID={`workspace-new-${group.workspace?.deviceId ?? 'none'}-${group.workspace?.workspacePath ?? group.name}`}
        >
          <Ionicons
            color={canCreateWorkspace ? theme.colors.onSurfaceVariant : theme.colors.outline}
            name="create-outline"
            size={20}
          />
        </Pressable>
      </View>
    </View>
  )
})
