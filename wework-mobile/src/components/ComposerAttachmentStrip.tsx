import Ionicons from '@expo/vector-icons/Ionicons'
import { Image, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import type { Attachment } from '@/types/runtime'

export type ComposerAttachmentItem = Attachment & { previewUri?: string }

export function ComposerAttachmentStrip({
  attachments,
  canPreview,
  reorderingAttachmentId,
  showPhotoReorderHint,
  uploading,
  onDismissPhotoHint,
  onLongPressPhoto,
  onMoveImage,
  onOpenAttachment,
  onRemoveAttachment,
  onStopReorder,
}: {
  attachments: ComposerAttachmentItem[]
  canPreview: boolean
  reorderingAttachmentId: number | null
  showPhotoReorderHint: boolean
  uploading: boolean
  onDismissPhotoHint: () => void
  onLongPressPhoto: (attachmentId: number) => void
  onMoveImage: (attachmentId: number, delta: -1 | 1) => void
  onOpenAttachment: (attachment: ComposerAttachmentItem) => void
  onRemoveAttachment: (attachmentId: number) => void
  onStopReorder: () => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const imageTotal = attachments.filter(item => Boolean(item.previewUri)).length
  let imageOrder = 0

  return (
    <>
      {showPhotoReorderHint && imageTotal > 1 ? (
        <Pressable
          accessibilityLabel="隐藏图片排序提示"
          accessibilityRole="button"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          onPress={onDismissPhotoHint}
          style={styles.photoHintRow}
          testID="composer-photo-reorder-hint"
        >
          <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: 12 }} variant="labelSmall">
            长按图片可调整发送顺序
          </Text>
          <Ionicons color={theme.colors.onSurfaceVariant} name="close" size={13} />
        </Pressable>
      ) : null}
      <ScrollView
        contentContainerStyle={styles.attachmentStrip}
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
      >
        {attachments.map(attachment => {
          if (attachment.previewUri) {
            const order = ++imageOrder
            const activeReorder = imageTotal > 1 && reorderingAttachmentId === attachment.id
            return (
              <View key={attachment.id} style={styles.photoTileWrap}>
                <Pressable
                  accessibilityHint={imageTotal > 1 ? '长按可调整发送顺序' : undefined}
                  accessibilityRole="button"
                  accessibilityLabel={`预览 ${attachment.filename}`}
                  disabled={!canPreview && imageTotal <= 1}
                  onLongPress={imageTotal > 1 ? () => onLongPressPhoto(attachment.id) : undefined}
                  onPress={() => {
                    if (activeReorder) onStopReorder()
                    else onOpenAttachment(attachment)
                  }}
                  style={[
                    styles.photoTileButton,
                    activeReorder && {
                      borderWidth: 2,
                      borderColor: tokens.primaryFill,
                    },
                  ]}
                  testID={`composer-attachment-preview-${attachment.id}`}
                >
                  <Image source={{ uri: attachment.previewUri }} style={styles.photoTileImage} />
                  {imageTotal > 1 ? (
                    <View
                      style={[styles.photoOrderBadge, { backgroundColor: 'rgba(20,20,24,0.78)' }]}
                      testID={`composer-attachment-order-${attachment.id}`}
                    >
                      <Text style={styles.photoOrderText}>{order}</Text>
                    </View>
                  ) : null}
                </Pressable>
                {activeReorder ? (
                  <>
                    <Pressable
                      accessibilityLabel={`向前移动 ${attachment.filename}`}
                      accessibilityRole="button"
                      disabled={order <= 1}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 4 }}
                      onPress={() => onMoveImage(attachment.id, -1)}
                      style={[
                        styles.photoMoveLeft,
                        { backgroundColor: tokens.primaryFill },
                        order <= 1 && styles.disabledControl,
                      ]}
                      testID={`composer-attachment-move-left-${attachment.id}`}
                    >
                      <Ionicons color={tokens.primaryInk} name="chevron-back" size={13} />
                    </Pressable>
                    <Pressable
                      accessibilityLabel={`向后移动 ${attachment.filename}`}
                      accessibilityRole="button"
                      disabled={order >= imageTotal}
                      hitSlop={{ top: 10, bottom: 10, left: 4, right: 10 }}
                      onPress={() => onMoveImage(attachment.id, 1)}
                      style={[
                        styles.photoMoveRight,
                        { backgroundColor: tokens.primaryFill },
                        order >= imageTotal && styles.disabledControl,
                      ]}
                      testID={`composer-attachment-move-right-${attachment.id}`}
                    >
                      <Ionicons color={tokens.primaryInk} name="chevron-forward" size={13} />
                    </Pressable>
                  </>
                ) : (
                  <Pressable
                    accessibilityLabel={`移除 ${attachment.filename}`}
                    accessibilityRole="button"
                    hitSlop={11}
                    onPress={() => onRemoveAttachment(attachment.id)}
                    style={styles.photoRemoveBadge}
                    testID={`composer-attachment-remove-${attachment.id}`}
                  >
                    <Ionicons color="#ffffff" name="close" size={12} />
                  </Pressable>
                )}
              </View>
            )
          }
          return (
            <View key={attachment.id} style={styles.attachmentChip}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`预览 ${attachment.filename}`}
                disabled={!canPreview}
                onPress={() => onOpenAttachment(attachment)}
                style={styles.attachmentOpen}
                testID={`composer-attachment-preview-${attachment.id}`}
              >
                <View style={styles.fileIcon}>
                  <Ionicons
                    color={theme.colors.onSurfaceVariant}
                    name="document-outline"
                    size={17}
                  />
                </View>
                <Text numberOfLines={1} style={styles.attachmentName} variant="labelMedium">
                  {attachment.filename}
                </Text>
              </Pressable>
              <Pressable
                accessibilityLabel={`移除 ${attachment.filename}`}
                accessibilityRole="button"
                hitSlop={10}
                onPress={() => onRemoveAttachment(attachment.id)}
                testID={`composer-attachment-remove-${attachment.id}`}
              >
                <Ionicons color={theme.colors.onSurfaceVariant} name="close" size={16} />
              </Pressable>
            </View>
          )
        })}
        {uploading ? (
          <View style={styles.attachmentChip}>
            <ActivityIndicator color={theme.colors.onSurfaceVariant} size={14} />
            <Text variant="labelMedium">正在上传</Text>
          </View>
        ) : null}
      </ScrollView>
    </>
  )
}

const styles = StyleSheet.create({
  attachmentStrip: { gap: 10, paddingHorizontal: 10, paddingTop: 10, alignItems: 'center' },
  photoHintRow: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingTop: 6,
  },
  photoTileWrap: {
    width: 66,
    height: 66,
    position: 'relative',
    paddingTop: 6,
    paddingHorizontal: 5,
  },
  photoTileButton: {
    width: 56,
    height: 56,
    borderRadius: 12,
    overflow: 'hidden',
  },
  photoTileImage: { width: 56, height: 56, borderRadius: 12 },
  photoOrderBadge: {
    position: 'absolute',
    left: 4,
    bottom: 4,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoOrderText: { color: '#ffffff', fontSize: 11, fontWeight: '700' },
  photoMoveLeft: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoMoveRight: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoRemoveBadge: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: 'rgba(24,24,28,0.86)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabledControl: { opacity: 0.45 },
  attachmentChip: {
    maxWidth: 220,
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 19,
    paddingLeft: 4,
    paddingRight: 9,
    backgroundColor: 'rgba(128,128,128,0.16)',
  },
  attachmentOpen: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minWidth: 0,
    flexShrink: 1,
  },
  fileIcon: { width: 30, alignItems: 'center', justifyContent: 'center' },
  attachmentName: { minWidth: 0, flexShrink: 1 },
})
