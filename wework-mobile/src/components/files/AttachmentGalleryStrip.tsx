import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useRef, useState } from 'react'
import { FlatList, Image, Pressable, StyleSheet, View } from 'react-native'
import { ActivityIndicator, useTheme } from 'react-native-paper'
import type { Attachment } from '@/types/runtime'
import { type AttachmentGallery, useMobileFilePreview } from './FilePreviewContext'
import { attachmentKey, useAttachmentThumbnail } from './useAttachmentThumbnail'

const step = 52

export interface GalleryControls extends AttachmentGallery {
  canLoadThumbnail: (image: Attachment) => boolean
}

export function AttachmentGalleryStrip({
  images,
  index,
  onSelect,
  canLoadThumbnail,
}: GalleryControls) {
  const list = useRef<FlatList<Attachment>>(null)
  const previous = useRef(index)
  const [width, setWidth] = useState(0)
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set())
  const { colors } = useTheme()
  useEffect(() => {
    if (!width || width >= images.length * step) return
    list.current?.scrollToIndex({
      index,
      viewPosition: 0.5,
      animated: Math.abs(previous.current - index) === 1,
    })
    previous.current = index
  }, [index, width, images.length])
  const arrow = (prev: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={prev ? '上一张' : '下一张'}
      testID={prev ? 'file-preview-image-previous' : 'file-preview-image-next'}
      onPress={() => onSelect((index + (prev ? -1 : 1) + images.length) % images.length)}
      style={({ pressed }) => [styles.arrow, pressed && styles.dimmed]}
    >
      <Ionicons
        name={prev ? 'chevron-back' : 'chevron-forward'}
        size={24}
        color={colors.onSurface}
      />
    </Pressable>
  )
  return (
    <View style={styles.bar}>
      {arrow(true)}
      <FlatList
        ref={list}
        testID="file-preview-images"
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.strip}
        contentContainerStyle={styles.items}
        data={images}
        keyExtractor={(item, i) => `${i}:${attachmentKey(item)}`}
        initialNumToRender={6}
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
        windowSize={3}
        getItemLayout={(_, i) => ({ index: i, length: step, offset: step * i })}
        onViewableItemsChanged={({ viewableItems }) => {
          const indices = new Set<number>()
          for (const item of viewableItems) if (item.index !== null) indices.add(item.index)
          setVisible(indices)
        }}
        renderItem={({ item, index: i }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`第 ${i + 1} 张，${item.filename}`}
            accessibilityState={{ selected: i === index }}
            testID={`file-preview-image-${i}`}
            onPress={() => onSelect(i)}
            style={[styles.tile, i === index ? { borderColor: colors.onSurface } : styles.dimmed]}
          >
            {visible.has(i) && canLoadThumbnail(item) && (
              <Thumbnail image={item} selected={i === index} />
            )}
          </Pressable>
        )}
      />
      {arrow(false)}
    </View>
  )
}

function Thumbnail({ image, selected }: { image: Attachment; selected: boolean }) {
  const preview = useMobileFilePreview()
  const { colors } = useTheme()
  // The full preview already owns the selected file's read and retry policy.
  const { uri, loading, onError } = useAttachmentThumbnail(
    image,
    preview,
    selected ? 'retain' : true
  )
  if (uri)
    return (
      <Image
        source={{ uri }}
        resizeMethod="resize"
        style={StyleSheet.absoluteFill}
        onError={onError}
      />
    )
  if (loading) return <ActivityIndicator size="small" />
  return <Ionicons name="image-outline" color={colors.onSurfaceVariant} size={20} />
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 10 },
  strip: { flex: 1 },
  items: { flexGrow: 1, justifyContent: 'center' },
  arrow: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  tile: {
    width: 48,
    height: 54,
    marginHorizontal: 2,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: 'transparent',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  dimmed: { opacity: 0.6 },
})
